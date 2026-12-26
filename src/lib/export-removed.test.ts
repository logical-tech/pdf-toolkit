// What the user removed must not be anywhere in the saved file.
import assert from "node:assert/strict";
import { inflateSync } from "node:zlib";
import { test } from "node:test";
import { PDFDocument, PDFHexString, PDFName, PDFRawStream, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist";
import { NO_STAMPS, loadSource, type Item, type PageRef, type Source, type Work } from "./document.ts";
import { exportPdf } from "./export.ts";

type Draw = (doc: PDFDocument) => Promise<void> | void;
const A4: [number, number] = [595, 842];

async function source(name: string, draw: Draw, password?: string): Promise<Source> {
  const doc = await PDFDocument.create();
  await draw(doc);
  if (password) doc.encrypt({ userPassword: password, ownerPassword: "owner" });
  return (await loadSource(name, await doc.save(), async () => password ?? null))!;
}
/** One page per text, with the text at the top. */
const texts = (...pages: string[]): Draw => async (doc) => {
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) doc.addPage(A4).drawText(text, { x: 50, y: 780, size: 14, font });
};
const refs = (src: Source): PageRef[] => src.pages.map((_, index) => ({ id: `${src.name}-${index}`, source: src.id, index, rotation: 0 }));
const work = (pages: PageRef[], more: Partial<Work> = {}): Work => ({ pages, items: [], edits: {}, stamps: NO_STAMPS, bookmarks: null, attachments: [], ocr: {}, ...more });

const open = (bytes: Uint8Array, password?: string) => getDocument({ data: bytes.slice(), password, verbosity: 0 }).promise;
async function pageTexts(bytes: Uint8Array, password?: string) {
  const pdf = await open(bytes, password);
  const out: string[] = [];
  for (let i = 1; i <= pdf.numPages; i++) out.push((await (await pdf.getPage(i)).getTextContent()).items.map((it) => ("str" in it ? it.str : "")).join(""));
  await pdf.loadingTask.destroy();
  return out;
}
/** Everything a curious reader could dig out of the file: names, strings and every stream unpacked, reachable or not. */
async function everything(bytes: Uint8Array) {
  const doc = await PDFDocument.load(bytes);
  const out: string[] = [];
  for (const [, o] of doc.context.enumerateIndirectObjects()) {
    out.push(o.toString());
    for (const s of o.toString().matchAll(/<([0-9A-Fa-f]{4,})>/g)) out.push(Buffer.from(s[1], "hex").toString("latin1"), PDFHexString.of(s[1]).decodeText());
    if (o instanceof PDFRawStream) {
      let data = Buffer.from(o.contents);
      if (o.dict.get(PDFName.of("Filter")) === PDFName.of("FlateDecode")) data = inflateSync(data);
      const raw = data.toString("latin1");
      out.push(raw, ...[...raw.matchAll(/<([0-9A-Fa-f]+)>/g)].map((m) => Buffer.from(m[1], "hex").toString("latin1")));
    }
  }
  return out.join("\n");
}
const redact = (page: string, x = 40, y = 45, w = 400, h = 25): Item => ({ id: `r-${page}`, page, kind: "rect", style: "redact", x, y, w, h });

test("pages left out or blacked out do not travel along through links and page structure", async () => {
  const linked: Draw = async (doc) => {
    await texts("Indice", "SEGRETO due", "Fine")(doc);
    const [first, second] = doc.getPages();
    first.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Link", Rect: [50, 700, 200, 720], Dest: [second.ref, "Fit"] })));
    const tag = doc.context.register(doc.context.obj({ Type: "StructElem", S: "P", Pg: second.ref, ActualText: PDFHexString.fromText("SEGRETO due") }));
    doc.catalog.set(PDFName.of("StructTreeRoot"), doc.context.register(doc.context.obj({ Type: "StructTreeRoot", K: [tag] })));
  };
  const [a, b] = [await source("a", linked), await source("b", linked)];
  for (const [name, sources, src] of [["the open file", [a], a], ["an added file", [await source("c", texts("Base")), b], b]] as const) {
    const pages = refs(src);
    const left = await exportPdf([...sources], work([pages[0], pages[2]]));
    assert.deepEqual(await pageTexts(left), ["Indice", "Fine"]);
    assert.doesNotMatch(await everything(left), /SEGRETO/, `page left out of ${name}`);
    const blacked = await exportPdf([...sources], work(pages, { items: [redact(pages[1].id)] }));
    assert.deepEqual(await pageTexts(blacked), ["Indice", "", "Fine"]);
    assert.doesNotMatch(await everything(blacked), /SEGRETO/, `page blacked out in ${name}`);
  }
});

test("cleaning the file removes the hidden data", async () => {
  const src = await source("a", async (doc) => {
    await texts("Testo")(doc);
    doc.setAuthor("NASCOSTO autore");
    doc.addJavaScript("x", "app.alert('NASCOSTO')");
    await doc.attach(new TextEncoder().encode("NASCOSTO"), "NASCOSTO.txt");
  });
  assert.match(await everything(src.bytes), /NASCOSTO/);
  const out = await exportPdf([src], work(refs(src)), { sanitize: true });
  assert.doesNotMatch(await everything(out), /NASCOSTO/);
  assert.deepEqual(await pageTexts(out), ["Testo"]);
});
