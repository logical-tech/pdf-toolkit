// What would ruin a document if it broke: every test writes a real PDF, exports it like the app does and reads the result back.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inflateSync } from "node:zlib";
import { test } from "node:test";
import { PDFDocument, PDFHexString, PDFName, PDFRawStream, StandardFonts, degrees } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist";
import { DEFAULT_OPTIONS, NO_STAMPS, expandStamps, loadSource, movePages, readFields, withPages, type Item, type PageRef, type Source, type Work } from "./document.ts";
import { exportPdf } from "./export.ts";
import { redactionsFor } from "./redact.ts";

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
/** The colour the saved page shows at a point, measured from its top-left corner as displayed. */
async function colours(bytes: Uint8Array, page: number, points: [number, number][]) {
  const pdf = await open(bytes);
  const p = await pdf.getPage(page);
  const viewport = p.getViewport({ scale: 1 });
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [Math.round(viewport.width), Math.round(viewport.height)];
  await p.render({ canvas, viewport }).promise;
  const ctx = canvas.getContext("2d")!;
  const out = points.map(([x, y]) => {
    const [r, g, b] = ctx.getImageData(Math.round(x), Math.round(y), 1, 1).data;
    return r > 200 && g > 200 && b > 200 ? "white" : r > 150 && g < 90 && b < 90 ? "red" : r < 60 && g < 60 && b < 60 ? "black" : `${r},${g},${b}`;
  });
  await pdf.loadingTask.destroy();
  return out;
}
const redPng = () => {
  const c = document.createElement("canvas");
  [c.width, c.height] = [40, 20];
  const ctx = c.getContext("2d")!;
  ctx.fillStyle = "#e01010";
  ctx.fillRect(0, 0, 40, 20);
  return c.toDataURL("image/png");
};
const redact = (page: string, x = 40, y = 45, w = 400, h = 25): Item => ({ id: `r-${page}`, page, kind: "rect", style: "redact", x, y, w, h });

test("saving keeps the pages, their text and their size, and adds what was written on them", async () => {
  const src = await source("a", texts("Prima", "Seconda"));
  const pages = refs(src);
  const item: Item = { id: "t", page: pages[1].id, kind: "text", x: 100, y: 300, text: "Aggiunta\nsu due righe", size: 12, color: "#000000" };
  const out = await exportPdf([src], work(pages, { items: [item] }), { ...DEFAULT_OPTIONS });
  assert.deepEqual(await pageTexts(out), ["Prima", "SecondaAggiuntasu due righe"]);
  const page = await (await open(out)).getPage(2);
  assert.deepEqual(page.view, [0, 0, ...A4]);
  const [, first, second] = (await page.getTextContent()).items.flatMap((it) => ("str" in it && it.str ? [it.transform] : []));
  assert.ok(Math.abs(first[4] - 100) < 0.5 && Math.abs(842 - 300 - first[5] - 12) < 4, `baseline at ${first}`);
  assert.ok(Math.abs(first[5] - second[5] - 14.4) < 0.1, "line height");
});

test("a signature lands where it was placed, on straight, rotated and cropped pages", async () => {
  const src = await source("a", (doc) => {
    doc.addPage(A4);
    doc.addPage(A4).setRotation(degrees(90));
    doc.addPage(A4);
  });
  const pages = refs(src);
  pages[2].rotation = 270;
  pages[2].crop = { top: 30, right: 20, bottom: 10, left: 50 };
  const img = redPng();
  const items = pages.map((p): Item => ({ id: p.id, page: p.id, kind: "image", x: 200, y: 100, w: 80, h: 40, src: img }));
  const out = await exportPdf([src], work(pages, { items }));
  const probe = (dx: number, dy: number): [number, number][] => [[240, 120], [204, 104], [276, 136], [195, 120], [285, 120], [240, 95], [240, 145]].map(([x, y]) => [x - dx, y - dy]);
  const expected = ["red", "red", "red", "white", "white", "white", "white"];
  assert.deepEqual(await colours(out, 1, probe(0, 0)), expected);
  assert.deepEqual(await colours(out, 2, probe(0, 0)), expected);
  assert.deepEqual(await colours(out, 3, probe(50, 30)), expected);
  const { width, height } = (await (await open(out)).getPage(3)).getViewport({ scale: 1 });
  assert.deepEqual([width, height], [842 - 70, 595 - 40]);
});

test("what is on a page turns with it", async () => {
  const src = await source("a", (doc) => void doc.addPage(A4));
  const [page] = refs(src);
  const before = work([page], {
    items: [
      { id: "f", page: page.id, kind: "image", x: 100, y: 50, w: 60, h: 60, src: redPng() },
      { ...redact(page.id, 300, 400, 100, 20), kind: "rect", style: "cover" } as Item,
    ],
    ocr: { [page.id]: [{ text: "x", x: 1, y: 1, w: 5, h: 5 }] },
  });
  const after = withPages(before, [src], [{ ...page, rotation: 90 }]);
  assert.deepEqual(after.items.map((i) => ("w" in i ? [i.x, i.y, i.w, i.h] : [])), [[842 - 110, 100, 60, 60], [842 - 420, 300, 20, 100]]);
  assert.deepEqual(after.ocr, {});
  assert.deepEqual(await colours(await exportPdf([src], after), 1, [[842 - 80, 130], [842 - 80, 170]]), ["red", "white"]);
  assert.equal(withPages(before, [src], [page]).items[0], before.items[0]);
});

const formDraw: Draw = async (doc) => {
  const page = doc.addPage(A4);
  const form = doc.getForm();
  const text = form.createTextField("nome");
  text.setText("vecchio");
  text.addToPage(page, { x: 50, y: 700, width: 200, height: 20 });
  form.createTextField("intatto").setText("resta");
  form.getTextField("intatto").addToPage(page, { x: 50, y: 660, width: 200, height: 20 });
  for (const [i, name] of ["si", "no"].entries()) form.createCheckBox(name).addToPage(page, { x: 50 + i * 40, y: 620, width: 15, height: 15 });
  form.getCheckBox("no").check();
  const radio = form.createRadioGroup("scelta");
  radio.addOptionToPage("uno", page, { x: 50, y: 580, width: 15, height: 15 });
  radio.addOptionToPage("due", page, { x: 90, y: 580, width: 15, height: 15 });
  const list = form.createDropdown("lista");
  list.setOptions(["rosso", "verde"]);
  list.addToPage(page, { x: 50, y: 540, width: 100, height: 20 });
};
const edits = { nome: "Città è più", si: true, no: false, scelta: "due", lista: "verde" };

test("form values are saved in their fields and read back the same", async () => {
  const src = await source("modulo", formDraw);
  const before = Object.fromEntries((await readFields(src)).map((f) => [f.name, f]));
  assert.deepEqual([before.nome.type, before.si.type, before.scelta.type, before.lista.type], ["text", "checkbox", "radio", "choice"]);
  assert.deepEqual([before.nome.initial, before.no.initial], ["vecchio", true]);
  const dueValue = (await readFields(src)).filter((f) => f.name === "scelta")[1].exportValue;
  const out = await exportPdf([src], work(refs(src), { edits: { ...edits, scelta: dueValue } }));
  const saved = (await loadSource("x", out, async () => null))!;
  const after = Object.fromEntries((await readFields(saved)).map((f) => [f.name, f.initial]));
  assert.deepEqual(after, { nome: "Città è più", intatto: "resta", si: true, no: false, scelta: dueValue, lista: "verde" });
});

const sample = async (bytes?: Uint8Array) => (await loadSource("modulo", bytes ?? new Uint8Array(readFileSync(new URL("../../modulo-test-campi.pdf", import.meta.url))), async () => null))!;
const valuesOf = async (src: Source) => Object.fromEntries((await readFields(src)).map((f) => [f.name, f.initial]));

test("lists with several choices and boxes that take free text keep what was chosen", async () => {
  const src = await sample();
  const fields = Object.fromEntries((await readFields(src)).map((f) => [f.name, f]));
  assert.deepEqual([fields.settore.editable, fields.provincia.editable, fields.servizi.multiSelect], [true, false, true]);
  assert.deepEqual(fields.servizi.initial, ["Consulenza", "Formazione"]);
  const out = await exportPdf([src], work(refs(src), { edits: { settore: "Città è più", servizi: ["Installazione", "Manutenzione"], provincia: "Roma" } }));
  const after = await valuesOf(await sample(out));
  assert.deepEqual([after.settore, after.servizi, after.provincia, after.numero_pratica], ["Città è più", ["Installazione", "Manutenzione"], "Roma", "PR-2026-00042"]);
  const emptied = await valuesOf(await sample(await exportPdf([src], work(refs(src), { edits: { settore: "", servizi: [] } }))));
  assert.deepEqual([emptied.settore, emptied.servizi], ["", []]);
  const flat = await exportPdf([src], work(refs(src), { edits: { settore: "Artigianato", servizi: ["Installazione", "Manutenzione"] } }), { flatten: true });
  assert.match((await pageTexts(flat))[0], /Artigianato/);
});

test("a field keeps only its last value, however many times the file is saved", async () => {
  let src = await sample();
  for (const [settore, email] of [["SEGRETO-uno", "SEGRETO-a"], ["SEGRETO-due", "SEGRETO-b"], ["Pubblico", "nuovo@esempio.it"]]) src = await sample(await exportPdf([src], work(refs(src), { edits: { settore, email } })));
  const found = await everything(src.bytes);
  assert.doesNotMatch(found, /SEGRETO|mario\.rossi/);
  assert.match(found, /Pubblico/);
});

test("a changed field leaves no copy of its old value, not even in its default or on its parent", async () => {
  const utf = PDFHexString.fromText;
  const src = await source("modulo", (doc) => {
    const page = doc.addPage(A4);
    const form = doc.getForm();
    for (const [i, name] of ["svuotato", "cambiato", "padre.a", "padre.b", "padre.c"].entries()) {
      form.createTextField(name).addToPage(page, { x: 50, y: 700 - i * 30, width: 200, height: 20 });
      const { dict } = form.getTextField(name).acroField;
      if (i < 2) for (const key of ["V", "DV", "RV"]) dict.set(PDFName.of(key), utf(`SEGRETO-${name}-${key}`));
      if (i < 2) form.getTextField(name).acroField.getWidgets()[0].dict.set(PDFName.of("DV"), utf("SEGRETO-figlio"));
      if (name === "padre.c") dict.set(PDFName.of("V"), utf("proprio"));
    }
    const parent = form.getTextField("padre.a").acroField.getParent()!.dict;
    for (const key of ["V", "DV", "RV"]) parent.set(PDFName.of(key), utf(key === "V" ? "ereditato" : `SEGRETO-padre-${key}`));
  });
  assert.equal((await valuesOf(src))["padre.a"], "ereditato");
  const out = await exportPdf([src], work(refs(src), { edits: { svuotato: "", cambiato: "nuovo", "padre.a": "" } }));
  assert.deepEqual(await valuesOf(await sample(out)), { svuotato: "", cambiato: "nuovo", "padre.a": "", "padre.b": "ereditato", "padre.c": "proprio" });
  assert.doesNotMatch(await everything(out), /SEGRETO/);
});

test("Redact Data finds what the fields show, covers them and takes it out of the file", async () => {
  const src = await source("modulo", async (doc) => {
    const font = await doc.embedFont(StandardFonts.Helvetica);
    const page = doc.addPage(A4);
    page.drawText("Mario ZORBAK", { x: 50, y: 780, size: 14, font });
    const form = doc.getForm();
    const at = (y: number, height = 20) => ({ x: 50, y, width: 200, height });
    form.createTextField("nome").setText("Mario Zorbak");
    form.getTextField("nome").addToPage(page, at(700));
    const notes = form.createTextField("note");
    notes.enableMultiline();
    notes.setText("Mario\nZorbak, poi zorbak");
    notes.addToPage(page, at(600, 60));
    const menu = form.createDropdown("menu");
    menu.setOptions(["Zorbak spa", "Altro"]);
    menu.addToPage(page, at(560));
    const list = form.createOptionList("elenco");
    list.setOptions(["Uno", "Zorbak srl"]);
    list.addToPage(page, at(480, 60));
    form.createTextField("telefono").addToPage(page, at(440));
    form.createTextField("pulito").setText("Resta");
    form.getTextField("pulito").addToPage(page, at(400));
    doc.addPage(A4).setRotation(degrees(90));
    form.getTextField("nome").addToPage(doc.getPage(1), at(700));
  });
  const pages = refs(src);
  const search = (edits: Work["edits"], query: string, ...patterns: Parameters<typeof redactionsFor>[3]) => redactionsFor([src], work(pages, { edits }), query, patterns);
  assert.equal((await search({}, "zorbak")).found, 6, "page, name on two pages, notes twice, list");
  assert.equal((await search({}, "mario zorbak")).found, 4, "over the line break of the notes");
  assert.equal((await search({ nome: "Altro" }, "zorbak")).found, 4, "a changed field is searched as it is now");
  assert.equal((await search({}, "", "phone")).found, 0);
  const edits = { menu: "Zorbak spa", telefono: "333 123 4567" };
  const { boxes, found } = await search(edits, "zorbak", "phone");
  assert.equal(found, 8);
  const [, name] = boxes;
  assert.deepEqual([name.x, name.y, name.w, name.h].map(Math.round), [49, 842 - 721, 203, 23]);
  const out = await exportPdf([src], work(pages, { edits, items: boxes }));
  assert.doesNotMatch(await everything(out), /zorbak|333 123/i);
  // The middle of each field on the first page, then the one left alone, and the field on the turned page.
  assert.deepEqual(await colours(out, 1, [[240, 132], [240, 212], [240, 272], [240, 332], [240, 392], [240, 432]]), ["black", "black", "black", "black", "black", "white"]);
  assert.deepEqual(await colours(out, 2, [[710, 240]]), ["black"]);
});

test("text over several lines fits its field, at a size one can read, also when it grows", async () => {
  let src = await sample();
  const { rect } = (await readFields(src)).find((f) => f.name === "note")!;
  for (const text of ["Consegnare entro venerdì\nSuonare al citofono\nGrazie", `Consegnare ${"molto presto ".repeat(12)}\nGrazie`]) {
    const pages = work(refs(src), { edits: { note: text } });
    const flat = await open(await exportPdf([src], pages, { flatten: true }));
    const items = (await (await flat.getPage(1)).getTextContent()).items.flatMap((it) => ("str" in it && it.str.trim() ? [it] : []));
    const inside = items.filter(({ transform: [, , , , x, y] }) => x >= rect[0] && x < rect[2] && y > rect[1] && y < rect[3]);
    assert.equal(inside.map((it) => it.str).join(" ").replace(/\s+/g, " "), text.replace(/\s+/g, " "));
    for (const it of inside) assert.ok(it.height >= 6 && it.height <= 12 && it.transform[4] + it.width <= rect[2] && it.transform[5] + it.height <= rect[3] + 1, `${it.str} ${it.height}`);
    src = await sample(await exportPdf([src], pages));
  }
});

test("what was filled in goes away with its page, deleted or blacked out", async () => {
  const [form, extra] = [await sample(), await source("b", texts("Resta"))];
  const pages = [...refs(form), ...refs(extra)];
  const edits = { settore: "SEGRETO-libero", nome: "SEGRETO-nome", servizi: ["Manutenzione"] };
  const cut = await exportPdf([form, extra], work(pages.slice(refs(form).length), { edits }));
  assert.doesNotMatch(await everything(cut), /SEGRETO|Manutenzione|mario\.rossi/);
  const items = refs(form).map((p) => redact(p.id, 0, 0, 595, 842));
  const black = await exportPdf([form, extra], work(pages, { edits, items }));
  assert.doesNotMatch(await everything(black), /SEGRETO|Manutenzione|mario\.rossi/);
  assert.deepEqual((await pageTexts(black)).at(-1), "Resta");
});

test("flattening turns the filled fields into page content", async () => {
  const src = await source("modulo", formDraw);
  const out = await exportPdf([src], work(refs(src), { edits: { nome: "Mario" } }), { flatten: true });
  assert.equal((await readFields((await loadSource("x", out, async () => null))!)).length, 0);
  assert.match((await pageTexts(out))[0], /Mario.*resta/);
});

test("a form in an added PDF keeps its values when pages are laid out again", async () => {
  const [a, form] = [await source("a", texts("Prima")), await source("modulo", formDraw)];
  const out = await exportPdf([a, form], work([...refs(a), ...refs(form)]), { layout: "2up" });
  assert.match((await pageTexts(out))[0], /Prima.*vecchio.*resta/);
});

test("find and redact covers every match, in the page text and in recognised words, on turned pages too", async () => {
  const src = await source("a", texts("Mario Rossi", "Mario Rossi", ""));
  const pages = refs(src);
  pages[1].rotation = 90;
  const { boxes: found, ...counts } = await redactionsFor([src], work(pages, { ocr: { [pages[2].id]: [{ text: "ROSSI", x: 10, y: 20, w: 50, h: 12 }] } }), "rossi", []);
  assert.deepEqual(found.map((i) => i.page), pages.map((p) => p.id));
  assert.deepEqual(counts, { found: 3, read: true, unread: 0 });
  assert.deepEqual(await redactionsFor([src], work(pages), "bianchi", []), { boxes: [], found: 0, read: false, unread: 1 });
  const [straight, turned, scanned] = found.map((i) => ("w" in i ? [i.x, i.y, i.w, i.h] : []));
  // "Mario " is about 41 points wide at size 14, "Rossi" about 36; the baseline is 62 points from the top.
  assert.ok(straight[0] > 85 && straight[0] < 93 && straight[0] + straight[2] >= 124 && straight[1] < 52 && straight[1] + straight[3] > 64, `${straight}`);
  assert.deepEqual(turned.map(Math.round), [842 - straight[1] - straight[3], straight[0], straight[3], straight[2]].map(Math.round));
  assert.deepEqual(scanned, [9, 19, 52, 14]);
});

test("redacted text is gone from the file, and the other pages keep theirs", async () => {
  const src = await source("a", async (doc) => {
    await texts("SEGRETO uno", "Pubblico")(doc);
    const [page] = doc.getPages();
    const field = doc.getForm().createTextField("codice");
    field.setText("SEGRETO nel campo");
    field.addToPage(page, { x: 50, y: 700, width: 200, height: 20 });
    page.node.addAnnot(doc.context.register(doc.context.obj({ Type: "Annot", Subtype: "Text", Rect: [50, 600, 70, 620], Contents: PDFHexString.fromText("SEGRETO nel commento") })));
  });
  const pages = refs(src);
  const ocr = { [pages[0].id]: [{ text: "SEGRETO", x: 50, y: 50, w: 60, h: 14 }] };
  const out = await exportPdf([src], work(pages, { items: [redact(pages[0].id)], ocr }));
  assert.deepEqual(await pageTexts(out), ["", "Pubblico"]);
  assert.doesNotMatch(await everything(out), /SEGRETO/);
  assert.match(await everything(out), /Pubblico/, "the search above does read page text");
  assert.deepEqual(await colours(out, 1, [[45, 50], [435, 65], [45, 90]]), ["black", "black", "white"]);
});

test("merging, reordering, duplicating and rotating pages", async () => {
  const [a, b] = [await source("a", texts("A1", "A2", "A3")), await source("b", texts("B1", "B2"))];
  const [a1, a2, a3] = refs(a);
  const [b1, b2] = refs(b);
  const copy = { ...a1, id: "copia", rotation: 90 };
  const stamp: Item = { id: "s", page: "copia", kind: "text", x: 100, y: 300, text: "+copia", size: 12, color: "#000000" };
  const out = await exportPdf([a, b], work([b2, a3, a1, copy, b1, a2], { items: [stamp] }));
  assert.deepEqual(await pageTexts(out), ["B2", "A3", "A1", "A1+copia", "B1", "A2"]);
  const pdf = await open(out);
  assert.deepEqual([(await pdf.getPage(3)).rotate, (await pdf.getPage(4)).rotate], [0, 90]);
  // What was read from the originals is untouched: a second save starts from the same pages.
  assert.deepEqual(await pageTexts(await exportPdf([a, b], work([a1, b1]))), ["A1", "B1"]);
});

test("dragged pages land where they are dropped", () => {
  const pages = [..."abcde"].map((id): PageRef => ({ id, source: "s", index: 0, rotation: 0 }));
  const move = (ids: string, dropAt: number) => movePages(pages, (p) => ids.includes(p.id), dropAt).map((p) => p.id).join("");
  assert.deepEqual([move("b", 4), move("d", 1), move("ac", 5), move("bd", 3), move("a", 0)], ["acdbe", "adbce", "bdeac", "acbde", "abcde"]);
});

test("a password protects the saved file, and a protected file can be edited and saved again", async () => {
  const src = await source("a", texts("Riservato"));
  const locked = await exportPdf([src], work(refs(src)), { password: "però", restrict: { print: false, copy: false, modify: false } });
  await assert.rejects(open(locked), { name: "PasswordException" });
  await assert.rejects(open(locked, "sbagliata"), { name: "PasswordException" });
  assert.deepEqual(await pageTexts(locked, "però"), ["Riservato"]);
  const asked: number[] = [];
  const again = (await loadSource("a", locked, async () => ["sbagliata", "però"][asked.push(1) - 1]))!;
  assert.equal(asked.length, 2);
  assert.deepEqual(await pageTexts(await exportPdf([again], work(refs(again)), { password: again.password }), "però"), ["Riservato"]);
  assert.equal(await loadSource("a", locked, async () => null), null);
});

test("restrictions without a password still apply", async () => {
  const src = await source("a", texts("x"));
  const out = await exportPdf([src], work(refs(src)), { restrict: { print: true, copy: false, modify: false } });
  const perms = await (await open(out)).getPermissions();
  assert.deepEqual([4, 8, 16].map((f) => perms!.has(f)), [true, false, false]);
});

test("text recognised in a scan is searchable and does not show", async () => {
  const src = await source("scan", (doc) => void doc.addPage(A4));
  const [page] = refs(src);
  const out = await exportPdf([src], work([page], { ocr: { [page.id]: [{ text: "Totale 100 €→", x: 50, y: 50, w: 100, h: 14 }] } }));
  assert.deepEqual(await pageTexts(out), ["Totale 100 €?"]);
  assert.deepEqual(await colours(out, 1, [[52, 58], [60, 58], [100, 58]]), ["white", "white", "white"]);
});

test("bookmarks, comments, attachments and new fields are in the saved file", async () => {
  const src = await source("a", texts("Uno", "Due"));
  const [p1, p2] = refs(src);
  const items: Item[] = [
    { id: "n", page: p2.id, kind: "note", x: 100, y: 100, text: "Da rivedere" },
    { id: "f", page: p1.id, kind: "field", field: "text", name: "campo1", x: 50, y: 200, w: 160, h: 22 },
    { id: "g", page: p1.id, kind: "field", field: "text", name: "campo1", x: 50, y: 240, w: 160, h: 22 },
  ];
  const bytes = new TextEncoder().encode("allegato");
  const out = await exportPdf([src], work([p2, p1], { items, bookmarks: [{ id: "b", title: "Città", page: p1.id }], attachments: [{ name: "nota.txt", bytes }] }));
  const pdf = await open(out);
  const [mark] = (await pdf.getOutline())!;
  assert.equal(mark.title, "Città");
  assert.equal(await pdf.getPageIndex((mark.dest as never[])[0]), 1);
  const notes = (await (await pdf.getPage(1)).getAnnotations()).filter((a) => a.subtype === "Text");
  assert.deepEqual(notes.map((a) => a.contentsObj.str), ["Da rivedere"]);
  assert.deepEqual((await readFields((await loadSource("x", out, async () => null))!)).map((f) => f.name), ["campo1", "campo1_2"]);
  const files = [...((await pdf.getAttachments()) as unknown as Map<string, { filename: string }>).values()];
  assert.deepEqual(files.map((f) => f.filename), ["nota.txt"]);
});

test("several pages per sheet keep every page and its order", async () => {
  const src = await source("a", texts("1", "2", "3", "4", "5"));
  const out = await exportPdf([src], work(refs(src)), { layout: "4up" });
  assert.deepEqual(await pageTexts(out), ["1234", "5"]);
  assert.deepEqual((await pageTexts(await exportPdf([src], work(refs(src)), { layout: "2up" }))), ["12", "34", "5"]);
});

test("compressing makes images smaller and leaves them visible", async () => {
  const src = await source("scan", async (doc) => {
    const c = document.createElement("canvas");
    [c.width, c.height] = [3000, 3000];
    const ctx = c.getContext("2d")!;
    ctx.fillStyle = "#e01010";
    ctx.fillRect(0, 0, 3000, 3000);
    for (let i = 0; i < 3000; i++) (ctx.fillStyle = i % 2 ? "#e01010" : "#d82020"), ctx.fillRect((i * 997) % 3000, (i * 463) % 3000, 40, 40);
    const jpg = await new Promise<Blob | null>((r) => c.toBlob(r, "image/jpeg", 0.95));
    doc.addPage(A4).drawImage(await doc.embedJpg(await jpg!.arrayBuffer()), { x: 100, y: 100, width: 300, height: 300 });
  });
  const out = await exportPdf([src], work(refs(src)), { compress: "strong" });
  assert.ok(out.length < src.bytes.length / 2, `${src.bytes.length} -> ${out.length}`);
  assert.deepEqual(await colours(out, 1, [[250, 600], [50, 600]]), ["red", "white"]);
});

test("scans in JPEG 2000 and JBIG2 stay visible, also when a redacted page becomes an image", async () => {
  // A red JPEG 2000 of 16x16 and a JBIG2 made of the page header alone, whose pixels are black by default.
  const jpx = Buffer.from("/0//UQAvAAAAAAAQAAAAEAAAAAAAAAAAAAAAEAAAABAAAAAAAAAAAAADBwEBBwEBBwEB/1IADAAAAAEBBQQEAAD/XAAjIncedup26na8bwBvAG7iZ0xnTGdkUANQA1BFV9JX0ldh/2QAEQABS2FrYWR1LXY1LjIuMf+QAAoAAAAAAC4AAf+Tx+oGCW4kx/AGBzE6z7AIAceAgICAgICAgICAgICAgID/2Q==", "base64");
  const jbig2 = Buffer.from("0000000030000100000013" + "00000010000000100000000000000000040000", "hex");
  const src = await source("scan", (doc) => {
    const page = doc.addPage(A4);
    const add = (name: string, bytes: Uint8Array, dict: Record<string, string | number>) =>
      page.node.setXObject(PDFName.of(name), doc.context.register(PDFRawStream.of(doc.context.obj({ Type: "XObject", Subtype: "Image", Width: 16, Height: 16, ...dict }), bytes)));
    add("Jpx", jpx, { Filter: "JPXDecode", ColorSpace: "DeviceRGB", BitsPerComponent: 8 });
    add("Jbig", jbig2, { Filter: "JBIG2Decode", ColorSpace: "DeviceGray", BitsPerComponent: 1 });
    page.node.set(PDFName.of("Contents"), doc.context.register(doc.context.flateStream("q 100 0 0 100 50 600 cm /Jpx Do Q q 100 0 0 100 250 600 cm /Jbig Do Q")));
  });
  const pages = refs(src);
  const redact: Item = { id: "r", page: pages[0].id, kind: "rect", style: "redact", x: 50, y: 700, w: 100, h: 50, color: "#000000" } as Item;
  assert.deepEqual(await colours(await exportPdf([src], work(pages, { items: [redact] })), 1, [[100, 192], [300, 192], [500, 192]]), ["red", "black", "white"]);
});

test("page numbers, header and watermark count the pages being saved", async () => {
  const src = await source("a", texts("A", "B"));
  const pages = refs(src).reverse();
  const stamps = { ...NO_STAMPS, pageNumbers: { position: "bottom-center" as const, format: "{n}/{total}", size: 10 }, header: { text: "{file}", align: "left" as const, size: 9 } };
  const out = await exportPdf([src], work(pages, { items: expandStamps(stamps, pages, [src], "doc.pdf") }));
  assert.deepEqual(await pageTexts(out), ["Bdoc.pdf1/2", "Adoc.pdf2/2"]);
});
