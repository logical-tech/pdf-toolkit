import { pageProxy, viewportOf, type FieldValue, type Item, type OcrWords, type Source, type Work } from "@/lib/document";
import { t } from "./i18n.ts";

export type RedactBox = Extract<Item, { kind: "rect" }>;
export type Pattern = "cf" | "piva" | "iban" | "email" | "phone";

// Written whole, in groups of three and four digits, or in pairs. Pairs only with real prefixes, as dates and codes look alike;
// eleven digits in a row are a Partita IVA.
const area = (code: string) => String.raw`(?:\(0${code}\)[ ./-]?|0${code}[ ./-])`;
const [short, long] = ["[26]", String.raw`[1-9]\d{1,2}`];
const phones = [
  String.raw`3\d{2}[ ./-]?(?:\d{3}[ ./-]?\d{3,4}|\d{4}[ ./-]?\d{3})`,
  String.raw`3\d{2}[ /-](?:\d{2} \d{2} \d{3}|\d{3} \d{2} \d{2})`,
  String.raw`3[2-9]\d\.(?:\d{2}\.\d{2}\.\d{3}|\d{3}\.\d{2}\.\d{2})`,
  String.raw`800[ -]?\d{3}[ -]?\d{3}(?! \d{3}\b)`,
  String.raw`0[1-9]\d{7,8}`,
  String.raw`0(?:${short}|${long})\d{3,4}[ ./-]\d{3,4}`,
  String.raw`${area(`(?:${short}|${long})`)}(?:\d{3,4}[ ./-]?\d{3,4}|\d{3} \d{2} \d{2,3})`,
  String.raw`${area(short)}\d{2} \d{2} \d{2} \d{2}`,
  String.raw`${area(long)}\d{2} \d{2} \d{2,3}`,
];
// What comes before a number that is not a phone: the start of an Italian IBAN, an amount, or the name of a code.
const notPhone = /(?:\bIT\d{2} ?[A-Z](?: ?[A-Z0-9]){0,21} ?|€ ?|\b(?:ordine|ord|fattura|fatt|p\. ?iva|partita iva|iva|codice|cod|protocollo|prot|rif)\b(?:[ .:]*(?:cliente|fornitore))?[ .:]*(?:n|nr|num|numero)?[ .:°]*)$/i;

// shortcut: shapes only, no checksums (a CF with a wrong control letter still matches); fine for "find to review".
export const PATTERNS: Record<Pattern, { label: string; re: RegExp }> = {
  cf: { label: t("Codice fiscale"), re: /\b[A-Z]{6}[0-9LMNPQRSTUV]{2}[A-EHLMPRST][0-9LMNPQRSTUV]{2}[A-Z][0-9LMNPQRSTUV]{3}[A-Z]\b/gi },
  piva: { label: t("Partita IVA"), re: /\b(?:IT ?)?\d{11}\b/g },
  iban: { label: t("IBAN"), re: /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]){11,30}\b/g },
  email: { label: t("Email"), re: /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g },
  phone: { label: t("Telefono"), re: new RegExp(`(?:(?:\\+|\\b00)39[ .]?|\\b|(?=\\())(?:${phones.join("|")})\\b(?![.,]\\d)`, "g") },
};

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Character ranges to black out in `text`: every occurrence of `query` (any case) and of the chosen patterns, once where they overlap.
// `lines` is the same text with a line break wherever a pattern has to stop.
export function findRanges(text: string, query: string, patterns: Pattern[], lines = text): [number, number][] {
  const all = [...patterns.flatMap((p) => [...lines.matchAll(PATTERNS[p].re)].filter((m) => p !== "phone" || !notPhone.test(lines.slice(Math.max(0, m.index - 60), m.index)))), ...(query.trim() ? text.matchAll(new RegExp(escape(query.trim()), "gi")) : [])];
  const out: [number, number][] = [];
  for (const [from, to] of all.map((m) => [m.index, m.index + m[0].length]).sort((a, b) => a[0] - b[0])) {
    const last = out.at(-1);
    if (last && from < last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

type Area = { x: number; y: number; w: number; h: number };
const sameLine = (a: Area, b: Area) => b.x > a.x && Math.abs(b.y + b.h / 2 - a.y - a.h / 2) < Math.max(a.h, b.h) / 2;

// The words OCR read on a page as one text, and the boxes that cover a stretch of it: one for each line it runs over.
// `lines` breaks where a line ends or a gap is as wide as between two columns.
export function joinWords(words: OcrWords) {
  const boxes = (from: number, to: number) => {
    const out: Area[] = [];
    let at = 0;
    for (const w of words) {
      const [a, b] = [Math.max(from - at, 0), Math.min(to - at, w.text.length)];
      at += w.text.length + 1;
      if (b <= a) continue;
      const [x, right] = [w.x + (w.w * a) / w.text.length, w.x + (w.w * b) / w.text.length];
      const last = out.at(-1);
      if (last && sameLine(last, { ...w, x })) {
        const [top, bottom] = [Math.min(last.y, w.y), Math.max(last.y + last.h, w.y + w.h)];
        Object.assign(last, { y: top, w: right - last.x, h: bottom - top });
      } else out.push({ x, y: w.y, w: right - x, h: w.h });
    }
    return out;
  };
  const near = (a: Area, b: Area) => sameLine(a, b) && b.x - a.x - a.w < 1.5 * Math.max(a.h, b.h);
  return { text: words.map((w) => w.text).join(" "), lines: words.map((w, i) => (i ? (near(words[i - 1], w) ? " " : "\n") : "") + w.text).join(""), boxes };
}

/** Whether a black box already covers the area of `box`. */
export const isRedacted = (items: Item[], box: RedactBox) =>
  items.some((i) => i.kind === "rect" && i.style === "redact" && i.page === box.page && i.x < box.x + 0.5 && i.y < box.y + 0.5 && i.x + i.w > box.x + box.w - 0.5 && i.y + i.h > box.y + box.h - 0.5);

// What a form field shows, one text for each entry: a typed value, the choice of a menu, every row of a list. An entry can be saved
// under another name than the one on the page.
function fieldEntries(a: any, edit: FieldValue | undefined): string[][] {
  const values = [edit ?? a.fieldValue].flat().filter((v) => typeof v === "string" && v) as string[];
  if (a.fieldType === "Tx") return values.map((v) => [v]);
  if (a.fieldType !== "Ch") return [];
  const options: [string, string][] = (a.options ?? []).map((o: any) => [o.displayValue, o.exportValue]);
  const typed = values.filter((v) => !options.some((o) => o.includes(v))).map((v) => [v]);
  return [...options.filter((o) => !a.combo || o.some((v) => values.includes(v))), ...typed];
}

export type Redactions = { boxes: RedactBox[]; found: number; /** Some words come from OCR, which can misread. */ read: boolean; /** Pages with nothing to search. */ unread: number };

// Black boxes over every match, in the text layer, in the form fields and in the words read by OCR.
// shortcut: where a match starts inside a text run is measured with the run's CSS font family, not the embedded font; reviewed by eye.
export async function redactionsFor(sources: Source[], work: Work, query: string, patterns: Pattern[]): Promise<Redactions> {
  const made: RedactBox[] = [];
  let [found, read, unread] = [0, false, 0];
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
        found++;
        const [w0, w1] = [at(from), at(to)];
        // Corners in user space along the baseline, from a little below it to the top of the glyphs.
        const corners = [w0, w1].flatMap((w) => [-0.25, 0.95].map((k) => vp.convertToViewportPoint(e + (a / along) * w + c * k, f + (b / along) * w + d * k)));
        const xs = corners.map((p) => p[0]);
        const ys = corners.map((p) => p[1]);
        made.push(box(ref.id, Math.min(...xs), Math.min(...ys), Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys)));
      }
    }
    // Hidden fields too: they become text of the page like the others.
    for (const a of (await page.getAnnotations({ intent: "any" })) as any[]) {
      if (a.subtype !== "Widget") continue;
      const edit = ref.source === sources[0].id ? work.edits[a.fieldName] : undefined;
      const count = (entry: string) => {
        const lines = entry.replace(/\r\n?/g, "\n");
        return findRanges(lines.replace(/\n/g, " "), query, patterns, lines).length;
      };
      const hits = fieldEntries(a, edit).reduce((n, names) => n + Math.max(...names.map(count)), 0);
      if (!hits) continue;
      found += hits;
      const [[x1, y1], [x2, y2]] = [vp.convertToViewportPoint(a.rect[0], a.rect[1]), vp.convertToViewportPoint(a.rect[2], a.rect[3])];
      made.push(box(ref.id, Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1)));
    }
    const words = work.ocr[ref.id];
    if (words) read = true;
    else if (!content.items.some((it) => "str" in it && it.str.trim())) unread++;
    const { text, lines, boxes } = joinWords(words ?? []);
    for (const [from, to] of findRanges(text, query, patterns, lines)) {
      found++;
      for (const b of boxes(from, to)) made.push(box(ref.id, b.x, b.y, b.w, b.h));
    }
  }
  return { boxes: made, found, read, unread };
}
