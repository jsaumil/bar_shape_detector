import * as mupdf from "mupdf"
// OCR of single-line images with the `tesseract` program (same engine as the Python scripts)
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"

export const OCR_WORKERS = 4

// Reads a whole list of images in one tesseract run
async function ocrChunk(images: Buffer[], whitelist: string): Promise<string[]> {
  const dir = await mkdtemp(path.join(tmpdir(), "ocr-"))
  try {
    const names = await Promise.all(images.map(async (img, i) => {
      const name = path.join(dir, `${i}.png`)
      await Bun.write(name, img)
      return name
    }))
    const listing = path.join(dir, "list.txt")
    await Bun.write(listing, names.join("\n") + "\n")
    const proc = Bun.spawn(
      ["tesseract", listing, "stdout", "--psm", "7", "-c", `tessedit_char_whitelist=${whitelist}`],
      { stdout: "pipe", stderr: "ignore", env: { ...process.env, OMP_THREAD_LIMIT: "1" } },
    )
    const out = await new Response(proc.stdout).text()
    await proc.exited
    const texts = out.split("\f").map((t) => t.trim()).slice(0, images.length)
    return [...texts, ...Array<string>(images.length - texts.length).fill("")]
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// OCR many images, a few tesseract processes at once (too many can exhaust memory)
export async function ocrImages(images: Buffer[], whitelist: string): Promise<string[]> {
  if (!images.length) return []
  const size = Math.ceil(images.length / OCR_WORKERS)
  const chunks: Buffer[][] = []
  for (let i = 0; i < images.length; i += size) chunks.push(images.slice(i, i + size))
  const results = await Promise.all(chunks.map((chunk) => ocrChunk(chunk, whitelist)))
  return results.flat()
}

// Read positioned words from the already oriented page when it has no readable beam titles.
export async function ocrPageWords(page: mupdf.Page): Promise<{ text: string; rect: { x0: number; y0: number; x1: number; y1: number } }[]> {
  const zoom = 3
  const [x0, y0] = page.getBounds()
  const dir = await mkdtemp(path.join(tmpdir(), "ocr-page-"))
  try {
    const image = path.join(dir, "page.png")
    await Bun.write(image, page.toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceGray, false).asPNG())
    const proc = Bun.spawn(["tesseract", image, "stdout", "--psm", "11", "tsv"],
      { stdout: "pipe", stderr: "pipe", env: { ...process.env, OMP_THREAD_LIMIT: "1" } })
    const [out, error, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (code !== 0) throw new Error(`Page OCR failed: ${error.trim()}`)
    const words = out.split("\n").slice(1).flatMap((line) => {
      const c = line.split("\t")
      if (c.length < 12 || c[0] !== "5" || !c[11]?.trim()) return []
      const [left, top, width, height] = c.slice(6, 10).map(Number)
      if (![left, top, width, height].every(Number.isFinite)) return []
      return [{ text: c[11]!.trim(), rect: { x0: x0 + left! / zoom, y0: y0 + top! / zoom, x1: x0 + (left! + width!) / zoom, y1: y0 + (top! + height!) / zoom } }]
    })
    await readLostNames(page, words)
    return words
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

// A beam size read without its name ("(240x600)" where the sheet says "B32(240x600)"): bold
// title letters are often lost at page zoom. Read the line again, closer, from a little left
// of the size, and keep it when a name now comes before the size
const LONE_SIZE = /^\(\d{2,4}[xX]\d{2,4}\)$/
const NAME_REACH = 1.5 // the name may start this many size-widths left of the size
const LINE_ZOOM = 8
async function readLostNames(page: mupdf.Page, words: { text: string; rect: { x0: number; y0: number; x1: number; y1: number } }[]) {
  const lone = words.filter((w) => {
    if (!LONE_SIZE.test(w.text)) return false
    const h = w.rect.y1 - w.rect.y0
    return !words.some((v) => v !== w && Math.abs((v.rect.y0 + v.rect.y1) / 2 - (w.rect.y0 + w.rect.y1) / 2) < 0.5 * h
      && v.rect.x1 <= w.rect.x0 + 0.5 && w.rect.x0 - v.rect.x1 < 1.5 * h && /[A-Za-z]/.test(v.text))
  })
  if (!lone.length) return
  const boxes = lone.map((w) => {
    const h = w.rect.y1 - w.rect.y0
    return [w.rect.x0 - NAME_REACH * (w.rect.x1 - w.rect.x0), w.rect.y0 - 0.5 * h, w.rect.x1 + 0.5 * h, w.rect.y1 + 0.5 * h]
  })
  const images = boxes.map((r) => {
    const m = mupdf.Matrix.concat(mupdf.Matrix.translate(-r[0]!, -r[1]!), mupdf.Matrix.scale(LINE_ZOOM, LINE_ZOOM))
    const pix = new mupdf.Pixmap(mupdf.ColorSpace.DeviceGray, [0, 0, Math.ceil((r[2]! - r[0]!) * LINE_ZOOM), Math.ceil((r[3]! - r[1]!) * LINE_ZOOM)], false)
    pix.clear(255)
    const dev = new mupdf.DrawDevice(m, pix)
    page.run(dev, mupdf.Matrix.identity)
    dev.close()
    return Buffer.from(pix.asPNG())
  })
  const texts = await ocrImages(images, "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789()xX-,")
  lone.forEach((w, i) => {
    // The last word of the line that ends with the size, with a name in front
    const m = texts[i]!.replace(/\s+/g, " ").match(/([A-Za-z][A-Za-z0-9,-]*)\s?\((\d{2,4})[xX](\d{2,4})\)$/)
    if (!m || `(${m[2]}x${m[3]})`.toLowerCase() !== w.text.toLowerCase()) return
    w.text = `${m[1]}${w.text}`
    w.rect.x0 -= (m[1]!.length / Math.max(1, w.text.length - m[1]!.length)) * (w.rect.x1 - w.rect.x0)
  })
}
