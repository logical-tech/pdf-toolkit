import { pageProxy, viewportOf, type Item, type OcrWords, type Source, type Work } from "@/lib/document";
import { t } from "./i18n.ts";

export type RedactBox = Extract<Item, { kind: "rect" }>;
export type Pattern = "cf" | "piva" | "iban" | "email" | "phone";

// shortcut: shapes only, no checksums (a CF with a wrong control letter still matches); fine for "find to review".
export const PATTERNS: Record<Pattern, { label: string; re: RegExp }> = {
  cf: { label: t("Codice fiscale"), re: /\b[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-EHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]\b/gi },
  piva: { label: t("Partita IVA"), re: /\b(?:IT ?)?\d{11}\b/g },
  iban: { label: t("IBAN"), re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g },
  email: { label: t("Email"), re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  phone: { label: t("Telefono"), re: /(?:\+39[ .]?)?\b(?:3\d{2}|0\d{1,3})[ ./-]?\d{3,4}[ ./-]?\d{3,4}\b/g },
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Character ranges to black out in `text`: every occurrence of `query` (any case) and of the chosen patterns.
export function findRanges(text: string, query: string, patterns: Pattern[]): [number, number][] {
  const res = [...patterns.map((p) => PATTERNS[p].re), ...(query.trim() ? [new RegExp(escape(query.trim()), "gi")] : [])];
  const out: [number, number][] = [];
  for (const re of res) for (const m of text.matchAll(new RegExp(re.source, re.flags))) out.push([m.index, m.index + m[0].length]);
  return out;
}

// The words OCR read on a page as one text, and the boxes that cover a stretch of it: one for each line it runs over.
export function joinWords(words: OcrWords) {
  const boxes = (from: number, to: number) => {
    const out: { x: number; y: number; w: number; h: number }[] = [];
    let at = 0;
    for (const w of words) {
      const [a, b] = [Math.max(from - at, 0), Math.min(to - at, w.text.length)];
      at += w.text.length + 1;
      if (b <= a) continue;
      const [x, right] = [w.x + (w.w * a) / w.text.length, w.x + (w.w * b) / w.text.length];
      const last = out.at(-1);
      if (last && x > last.x && Math.abs(w.y + w.h / 2 - last.y - last.h / 2) < last.h / 2) {
        const [top, bottom] = [Math.min(last.y, w.y), Math.max(last.y + last.h, w.y + w.h)];
        Object.assign(last, { y: top, w: right - last.x, h: bottom - top });
      } else out.push({ x, y: w.y, w: right - x, h: w.h });
    }
    return out;
  };
  return { text: words.map((w) => w.text).join(" "), boxes };
}

/** Whether a black box already covers the area of `box`. */
export const isRedacted = (items: Item[], box: RedactBox) =>
  items.some((i) => i.kind === "rect" && i.style === "redact" && i.page === box.page && i.x < box.x + 0.5 && i.y < box.y + 0.5 && i.x + i.w > box.x + box.w - 0.5 && i.y + i.h > box.y + box.h - 0.5);

// Black boxes over every match, in the text layer and in the words read by OCR.
// shortcut: where a match starts inside a text run is measured with the run's CSS font family, not the embedded font; reviewed by eye.
export async function redactionsFor(sources: Source[], work: Work, query: string, patterns: Pattern[]): Promise<RedactBox[]> {
  const made: RedactBox[] = [];
  const ctx = document.createElement("canvas").getContext("2d")!;
  const box = (page: string, x: number, y: number, w: number, h: number): RedactBox => ({ id: crypto.randomUUID(), page, kind: "rect", style: "redact", x: x - 1, y: y - 1, w: w + 2, h: h + 2 });
  for (const ref of work.pages) {
    const page = pageProxy(sources, ref);
    const vp = viewportOf(page, ref, 1);
    const content = await page.getTextContent();
    for (const it of content.items) {
      if (!("str" in it) || !it.str) continue;
      ctx.font = `100px ${content.styles[it.fontName]?.fontFamily ?? "sans-serif"}`;
      const full = ctx.measureText(it.str).width || 1;
      const at = (n: number) => (it.width * ctx.measureText(it.str.slice(0, n)).width) / full;
      const [a, b, c, d, e, f] = it.transform as number[];
      const along = Math.hypot(a, b) || 1;
      for (const [from, to] of findRanges(it.str, query, patterns)) {
        const [w0, w1] = [at(from), at(to)];
        // Corners in user space along the baseline, from a little below it to the top of the glyphs.
        const corners = [w0, w1].flatMap((w) => [-0.25, 0.95].map((k) => vp.convertToViewportPoint(e + (a / along) * w + c * k, f + (b / along) * w + d * k)));
        const xs = corners.map((p) => p[0]);
        const ys = corners.map((p) => p[1]);
        made.push(box(ref.id, Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
      }
    }
    const read = joinWords(work.ocr[ref.id] ?? []);
    for (const [from, to] of findRanges(read.text, query, patterns)) for (const b of read.boxes(from, to)) made.push(box(ref.id, b.x, b.y, b.w, b.h));
  }
  return made;
}
