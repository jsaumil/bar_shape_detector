// Sheet orientation check with an LLM (LangChain + OpenRouter): some PDFs have the drawing placed sideways or upside
// down on the page. A small render of the page is shown to the model, which says how far to
// turn it clockwise so the text reads upright; the page's /Rotate is then changed, and every
// later step (drawings, words, renders) sees the upright page
import { HumanMessage } from "@langchain/core/messages"
import { ChatOpenAI } from "@langchain/openai"
import * as mupdf from "mupdf"
import path from "node:path"
import sharp from "sharp"

export type Turn = 0 | 90 | 180 | 270

// Any vision model on OpenRouter (https://openrouter.ai/models), e.g. "anthropic/claude-sonnet-4.5"
const DEFAULT_MODEL = "google/gemini-2.5-flash"
// Longest side of the image sent (px)
const MAX_SIDE = 1568

const PROMPT = `This is a structural engineering drawing sheet (rebar / beam details).
Look at the text (titles, labels, dimension numbers, title block) and decide how many degrees
the image must be rotated CLOCKWISE so that most text reads normally, left to right.
Answer 0 if it is already upright. Vertical dimension text on a normal sheet reads bottom to
top: that is normal, judge by the majority of horizontal titles and notes.
Reply with only a JSON object: {"rotate_clockwise": 0 | 90 | 180 | 270, "reason": "<short reason>"}`

let llm: ChatOpenAI | null = null

// The key lives in backend/.env (next to finder/). Bun reads .env only from the folder it was
// started in, so read this one too in case the server or finder was started from elsewhere
async function loadEnv() {
  if (process.env.OPENROUTER_API_KEY) return
  const file = Bun.file(path.resolve(import.meta.dir, "../.env"))
  if (!(await file.exists())) return
  for (const line of (await file.text()).split("\n")) {
    const m = line.match(/^\s*([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/)
    if (m && !process.env[m[1]!]) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, "")
  }
}

// How far (degrees clockwise) the page must turn to read upright
export async function detectTurn(page: mupdf.Page): Promise<Turn> {
  await loadEnv()
  if (!process.env.OPENROUTER_API_KEY) {
    throw new Error("Orientation check requires OPENROUTER_API_KEY")
  }
  // OpenRouter speaks the OpenAI chat API, so LangChain's OpenAI client works with its base URL
  const MODEL = process.env.OPENROUTER_MODEL || DEFAULT_MODEL
  llm ??= new ChatOpenAI({
    model: MODEL,
    apiKey: process.env.OPENROUTER_API_KEY,
    temperature: 0,
    maxTokens: 300,
    timeout: 60_000,
    maxRetries: 2,
    configuration: { baseURL: process.env.OPENROUTER_BASE_URL ?? "https://openrouter.ai/api/v1" },
  })
  const [x0, y0, x1, y1] = page.getBounds()
  const zoom = Math.min(4, MAX_SIDE / Math.max(x1 - x0, y1 - y0))
  const pix = page.toPixmap(mupdf.Matrix.scale(zoom, zoom), mupdf.ColorSpace.DeviceGray, false)
  const jpeg = await sharp(Buffer.from(pix.asPNG())).jpeg({ quality: 80 }).toBuffer()
  try {
    const reply = await llm.invoke([new HumanMessage({
      content: [
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg.toString("base64")}` } },
        { type: "text", text: PROMPT },
      ],
    })])
    // Models differ in how strictly they keep to JSON only: take the first {...} in the reply
    const json = reply.text.match(/\{[\s\S]*\}/)?.[0]
    const { rotate_clockwise: turn, reason } = json ? JSON.parse(json) : {}
    const t = Number(turn)
    if (![0, 90, 180, 270].includes(t)) {
      throw new Error(`unclear answer (${reply.text.slice(0, 100)})`)
    }
    console.log(`  orientation: rotate ${t} (${reason ?? ""}) [${MODEL}]`)
    return t as Turn
  } catch (e) {
    throw new Error(`Orientation check failed: ${e instanceof Error ? e.message : e}`)
  }
}

// Turn the page clockwise by changing its /Rotate; returns the reloaded page
export function rotatePage(doc: mupdf.Document, pageNo: number, turn: Turn): mupdf.Page {
  const page = doc.loadPage(pageNo - 1)
  if (turn === 0) return page
  const obj = (page as mupdf.PDFPage).getObject()
  const current = obj.getInheritable("Rotate")
  const now = current.isNumber() ? current.asNumber() : 0
  obj.put("Rotate", (((now + turn) % 360) + 360) % 360)
  return doc.loadPage(pageNo - 1)
}

// Characters (of the page's real text) on lines that read left to right
function uprightChars(page: mupdf.Page): number {
  let n = 0
  let flat = false
  page.toStructuredText().walk({
    beginLine(_bbox, _wmode, dir) { flat = dir[0] > 0.9 },
    onChar(c) { if (flat && /\S/.test(c)) n++ },
  })
  return n
}

// Fewer real characters than this: too little text to judge the turn by
const MIN_TEXT_CHARS = 40
// The best turn must have this many times the upright text of any other turn
const TEXT_MARGIN = 1.5

// The turn (from the page's current one) at which most real text reads left to right, worked
// out without any model; null when the page has too little text or no turn clearly wins.
// The page is left as it was
export function textTurn(doc: mupdf.Document, pageNo: number): Turn | null {
  const scores: [Turn, number][] = []
  for (const t of [0, 90, 90, 90] as Turn[]) {
    const page = rotatePage(doc, pageNo, t)
    scores.push([(((scores.at(-1)?.[0] ?? 0) + t) % 360) as Turn, uprightChars(page)])
  }
  rotatePage(doc, pageNo, 90)
  scores.sort((a, b) => b[1] - a[1])
  const [[best, top], [, next]] = scores as [[Turn, number], [Turn, number]]
  return top >= MIN_TEXT_CHARS && top >= TEXT_MARGIN * next ? best : null
}
