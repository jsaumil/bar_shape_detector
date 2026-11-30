import { BadRequestException, Injectable, InternalServerErrorException, Logger, NotFoundException } from '@nestjs/common';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { byBeam, type FinderShape, type ShapeRow, writeReports } from './report';

// backend/finder/rebar_finder.ts (same path from src/rebar and dist/rebar)
const FINDER = path.resolve(__dirname, '../../finder/rebar_finder.ts');
const JOBS_DIR = process.env.JOBS_DIR ?? path.resolve(process.cwd(), 'jobs');
const UUID = /^[0-9a-f-]{36}$/;
const FILE = /^[\w.#-]+\.(png|csv|json|xlsx)$/;

// Finder output lines worth showing in the server log (the rest stays in the job's log)
const MAIN_LINE = /^\s*(page \d+:|orientation:|rotated |scale|beams:|scale check:|WARNING|warning: vertical|error|Error|wrote|no )/;

// Public address of the site (the frontend, which forwards /api), used for the image links in the CSV
const PUBLIC_URL = process.env.PUBLIC_URL ?? 'http://localhost:8000';

// A checked length this close to ours (as a share) means our scale is right: nothing changes.
// Further off, the scale is wrong by that ratio and the page is extracted again
const LENGTH_TOLERANCE = 0.02;

export interface LengthCheck {
  page: number | string;
  tag: string;
  lengthMm: number | string;
}

export interface AnalyzeOptions {
  mmPerPt?: string;
  scale?: string;
  verticalRatio?: string;
  pages?: string;
}

@Injectable()
export class RebarService {
  private readonly logger = new Logger('Rebar');

  async analyze(pdf: Buffer, opts: AnalyzeOptions, fileName = 'upload.pdf') {
    const id = randomUUID();
    const job = id.slice(0, 8);
    const started = Date.now();
    const given = Object.entries(opts).filter(([, v]) => v).map(([k, v]) => `${k}=${v}`).join(' ');
    this.logger.log(`[${job}] new job: "${fileName}" (${(pdf.length / 1024 / 1024).toFixed(2)} MB)${given ? `, options: ${given}` : ''}`);
    const dir = path.join(JOBS_DIR, id);
    await mkdir(dir, { recursive: true });
    const pdfPath = path.join(dir, 'input.pdf');
    await writeFile(pdfPath, pdf);

    const args: string[] = [];
    const num = /^\d+(\.\d+)?$/;
    if (opts.mmPerPt && num.test(opts.mmPerPt)) args.push('--mm-per-pt', opts.mmPerPt);
    if (opts.scale && num.test(opts.scale)) args.push('--scale', opts.scale);
    if (opts.verticalRatio && num.test(opts.verticalRatio)) args.push('--vertical-ratio', opts.verticalRatio);
    if (opts.pages && /^\d+(,\d+)*$/.test(opts.pages)) args.push('--pages', opts.pages);
    // An LLM (OpenRouter) checks each page's orientation and turns sideways / upside-down sheets upright
    // The finder reads the key from backend/.env.
    args.push('--auto-rotate');
    // The finder options and per-page length factors, kept for re-runs after a length check
    await writeFile(path.join(dir, 'job.json'), JSON.stringify({ args, factors: {} }));
    return this.extract(id, args, {}, started);
  }

  // The user's real length of one bar (the first beam's). Close to ours: the scale is confirmed
  // for the whole PDF, nothing changes. Otherwise the scale is wrong by the ratio: extract the
  // whole PDF again with every length on every page corrected
  async checkLength(id: string, check: LengthCheck) {
    const job = id.slice(0, 8);
    const dir = this.jobDir(id);
    const page = Number(check.page);
    const real = Number(check.lengthMm);
    if (!(real > 0)) throw new BadRequestException('Give the real length in mm');
    const result = JSON.parse(await readFile(path.join(dir, 'shapes.json'), 'utf8'));
    const shape = (result.shapes as FinderShape[]).find((s) => s.page === page && s.tag === check.tag);
    if (!shape) throw new NotFoundException(`No shape ${check.tag} on page ${page}`);
    const ours = shape.length_to_corners_mm;
    const ratio = real / ours;
    const off = `${((ratio - 1) * 100).toFixed(2)}%`;
    const name = `${shape.beam ? shape.beam + ' ' : ''}${shape.tag} ${shape.shape}`;
    if (Math.abs(ratio - 1) <= LENGTH_TOLERANCE) {
      this.logger.log(`[${job}] length check page ${page} ${name}: ${real} vs ${ours} mm (${off}), scale kept`);
      return {
        changed: false,
        ratio,
        message: `${name}: your ${real} mm vs our ${ours} mm (${off}) is within ${LENGTH_TOLERANCE * 100}%: scale confirmed for the whole PDF, nothing changed.`,
      };
    }
    const saved = JSON.parse(await readFile(path.join(dir, 'job.json'), 'utf8'));
    // Keep each page as it was turned the first time: no second orientation check
    const turns = (result.pages as { page: number; rotated?: number }[]).map((p) => `${p.page}:${p.rotated ?? 0}`);
    if (saved.args.includes('--auto-rotate') && turns.length) {
      saved.args = [...saved.args.filter((a: string) => a !== '--auto-rotate'), '--rotate', turns.join(',')];
    }
    const factors: Record<string, number> = saved.factors ?? {};
    // Key 0 = all pages
    factors[0] = (factors[0] ?? 1) * ratio;
    await writeFile(path.join(dir, 'job.json'), JSON.stringify({ ...saved, factors }));
    this.logger.log(`[${job}] length check page ${page} ${name}: ${real} vs ${ours} mm (${off}), `
      + `re-extracting the whole PDF with length factor ${factors[0].toFixed(4)}`);
    // Old shape images carry the old lengths in their names
    await rm(path.join(dir, 'shapes'), { recursive: true, force: true });
    const data = await this.extract(id, saved.args, factors, Date.now());
    return {
      changed: true,
      ratio,
      message: `${name}: your ${real} mm vs our ${ours} mm (${off}): scale corrected `
        + `x${ratio.toFixed(4)} for the whole PDF and shapes extracted again.`,
      result: data,
    };
  }

  // Run the finder on the job's PDF and build the API answer and the reports
  private async extract(id: string, opts: string[], factors: Record<string, number>, started: number) {
    const job = id.slice(0, 8);
    const dir = path.join(JOBS_DIR, id);
    const args = [FINDER, path.join(dir, 'input.pdf'), '--out', dir, ...opts];
    const perPage = Object.entries(factors).map(([p, f]) => `${p}:${f}`).join(',');
    if (perPage) args.push('--length-factor', perPage);

    if (opts.includes('--auto-rotate')) {
      this.logger.log(`[${job}] orientation check: by the PDF's text, else ${process.env.OPENROUTER_MODEL || 'google/gemini-2.5-flash'} via OpenRouter, else OCR`);
    }
    const { out: log, code } = await this.run(args, job);
    const jsonPath = path.join(dir, 'shapes.json');
    if (!existsSync(jsonPath)) {
      this.logger.error(`[${job}] finder failed (exit ${code}) after ${secs(started)}:\n${log.slice(-2000)}`);
      throw new InternalServerErrorException(`Finder failed:\n${log.slice(-2000)}`);
    }

    const result = JSON.parse(await readFile(jsonPath, 'utf8'));
    // One length per bar: the sum of its legs (corner to corner)
    const shapes: ShapeRow[] = result.shapes.map((s: FinderShape) => ({
      page: s.page,
      tag: s.tag,
      beam: s.beam ?? null,
      beam_size: s.beam_size ?? null,
      also_in: s.also_in ?? [],
      shape: s.shape,
      type: s.type,
      length_mm: s.length_to_corners_mm,
      segments_mm: s.segments_mm,
      image: s.image,
    }));
    const url = (f: string) => `/api/jobs/${id}/${f}`;
    await writeReports(dir, shapes, (f) => PUBLIC_URL + url(f));

    const inBeams = shapes.filter((s) => s.beam).length;
    const beams = new Set(shapes.filter((s) => s.beam).map((s) => `${s.page}:${s.beam}`)).size;
    for (const p of result.pages as { page: number; mm_per_pt: number; depth_status?: string; rotated?: number }[]) {
      const n = shapes.filter((s) => s.page === p.page).length;
      this.logger.log(`[${job}] page ${p.page}: ${n} shapes, scale ${p.mm_per_pt} mm/pt, depth check ${p.depth_status ?? '-'}, `
        + `turned ${p.rotated ?? 0} deg`);
    }
    this.logger.log(`[${job}] done in ${secs(started)}: ${result.pages.length} page(s), ${shapes.length} shapes, `
      + `${inBeams} in ${beams} beams, ${shapes.length - inBeams} without a beam; reports in ${dir}`);
    return {
      jobId: id,
      log,
      csvUrl: url('shapes.csv'),
      xlsxUrl: url('shapes.xlsx'),
      pages: result.pages.map((p: { page: number }) => ({
        ...p,
        overlayUrl: url(`page${p.page}_shapes.png`),
      })),
      shapes: [...shapes].sort(byBeam).map((s) => ({ ...s, imageUrl: s.image ? url(s.image) : null })),
    };
  }

  private jobDir(id: string): string {
    const dir = path.join(JOBS_DIR, id);
    if (!UUID.test(id) || !existsSync(path.join(dir, 'job.json'))) throw new NotFoundException('No such job');
    return dir;
  }

  // Absolute path of a result file, after checking the names (no path traversal)
  filePath(id: string, ...parts: string[]): string {
    const name = parts[parts.length - 1];
    if (!UUID.test(id) || !FILE.test(name)) {
      this.logger.warn(`bad file request: ${id}/${parts.join('/')}`);
      throw new BadRequestException('Bad file name');
    }
    const p = path.join(JOBS_DIR, id, ...parts);
    if (!existsSync(p)) {
      this.logger.warn(`[${id.slice(0, 8)}] file not found: ${parts.join('/')}`);
      throw new NotFoundException();
    }
    if (name.endsWith('.xlsx') || name.endsWith('.csv')) this.logger.log(`[${id.slice(0, 8)}] download ${name}`);
    return p;
  }

  // Run the finder, logging its main lines as they come
  private run(args: string[], job: string): Promise<{ out: string; code: number | null }> {
    const started = Date.now();
    this.logger.log(`[${job}] finder started`);
    return new Promise((resolve) => {
      const child = spawn(process.execPath.includes('bun') ? process.execPath : 'bun', args);
      let out = '';
      let partial = '';
      const take = (d: Buffer) => {
        out += d;
        const lines = (partial + d).split('\n');
        partial = lines.pop() ?? '';
        for (const line of lines) {
          if (!MAIN_LINE.test(line)) continue;
          const text = `[${job}] ${line.trim()}`;
          if (/WARNING|warning/.test(line)) this.logger.warn(text);
          else if (/error/i.test(line)) this.logger.error(text);
          else this.logger.log(text);
        }
      };
      child.stdout.on('data', take);
      child.stderr.on('data', take);
      child.on('close', (code) => {
        this.logger.log(`[${job}] finder finished (exit ${code}) in ${secs(started)}`);
        resolve({ out, code });
      });
      child.on('error', (e) => {
        this.logger.error(`[${job}] could not start the finder: ${e.message}`);
        resolve({ out: out + String(e), code: null });
      });
    });
  }
}

const secs = (since: number) => `${((Date.now() - since) / 1000).toFixed(1)} s`;
