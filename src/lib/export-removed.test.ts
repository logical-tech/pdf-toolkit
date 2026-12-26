// What the user removed must not be anywhere in the saved file.
import assert from "node:assert/strict";
import { deflateSync, inflateSync } from "node:zlib";
import { test } from "node:test";
import { PDFDocument, PDFHexString, PDFName, PDFRawStream, PDFRef, PDFString, StandardFonts } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist";
import { NO_STAMPS, loadSource, type Item, type PageRef, type Source, type Work } from "./document.ts";
import { exportPdf } from "./export.ts";
import { parseRanges } from "./tools.ts";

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

const N = PDFName.of;
const hex = (s: string) => PDFHexString.fromText(s);
const add = (doc: PDFDocument, o: object): PDFRef => doc.context.register(doc.context.obj(o as never));
const data = (doc: PDFDocument, text: string, dict: object = {}): PDFRef => doc.context.register(PDFRawStream.of(doc.context.obj(dict as never) as never, new TextEncoder().encode(text)));
const box = [60, 700, 260, 720];

/** Three pages, each carrying its own word in every place a PDF can hold one; the pages share one Resources, as LibreOffice and FPDF write them. */
const crowded: Draw = async (doc) => {
  const words = ["TENUTO1", "SEGRETO", "TENUTO3"];
  await texts(...words)(doc);
  const pages = doc.getPages();
  const form = doc.getForm();
  const [outline, article] = [doc.context.nextRef(), doc.context.nextRef()];
  const xobjects: Record<string, PDFRef> = {};
  const layers: Record<string, PDFRef> = {};
  const [tags, items, dests]: [PDFRef[], PDFRef[], unknown[]] = [[], [], []];
  pages.forEach((page, i) => {
    const w = words[i];
    xobjects[`Im${i}`] = data(doc, `${w}-image`, { Type: "XObject", Subtype: "Image", Width: 1, Height: `${w}-image`.length, BitsPerComponent: 8, ColorSpace: "DeviceGray" });
    xobjects[`Fm${i}`] = data(doc, `(${w}-graphic) Tj`, { Type: "XObject", Subtype: "Form", BBox: [0, 0, 9, 9] });
    layers[`L${i}`] = add(doc, { Type: "OCG", Name: hex(`${w}-layer`) });
    page.node.set(N("Contents"), doc.context.obj([...page.node.normalizedEntries().Contents!.asArray(), data(doc, `/OC /L${i} BDC q /Im${i} Do Q /Fm${i} Do EMC`)]));

    // One field at the top level whose widget does not name its page, one inside a group shared by all the pages.
    for (const name of [`plain${i}`, `group.${w}`]) {
      const field = form.createTextField(name);
      field.setText(`${w}-value`);
      field.addToPage(page, { x: 60, y: 300, width: 100, height: 20 });
      if (name.startsWith("plain")) field.acroField.getWidgets()[0].dict.delete(N("P"));
    }
    const link = add(doc, { Type: "Annot", Subtype: "Link", Rect: box, Contents: hex(`${w}-link`), A: { S: "URI", URI: PDFString.of(`https://example.com/${w}-link`) } });
    const note = doc.context.nextRef();
    const popup = add(doc, { Type: "Annot", Subtype: "Popup", Rect: box, Parent: note });
    doc.context.assign(note, doc.context.obj({ Type: "Annot", Subtype: "Text", Rect: box, T: hex(`${w}-who`), Contents: hex(`${w}-note`), Popup: popup }));
    const reply = add(doc, { Type: "Annot", Subtype: "Text", Rect: box, Contents: hex(`${w}-reply`), IRT: note });
    const file = add(doc, { Type: "Annot", Subtype: "FileAttachment", Rect: box, FS: { Type: "Filespec", F: PDFString.of(`${w}.txt`), EF: { F: data(doc, `${w}-file`) } } });
    for (const a of [link, note, popup, reply, file]) page.node.addAnnot(a);

    const art = i === 1 ? doc.context.nextRef() : article;
    const bead = add(doc, { Type: "Bead", T: art, P: page.ref, R: box });
    if (i !== 2) doc.context.assign(art, doc.context.obj({ Type: "Thread", F: bead, I: { Title: hex(`${w}-article`) } }));
    if (i !== 2) doc.catalog.set(N("Threads"), doc.context.obj(i ? [article, art] : [art]));
    page.node.set(N("B"), doc.context.obj([bead]));
    page.node.set(N("Thumb"), data(doc, `${w}-thumb`));
    page.node.set(N("Metadata"), data(doc, `${w}-xmp`));
    page.node.set(N("PieceInfo"), doc.context.obj({ App: { Private: data(doc, `${w}-private`) } }));
    page.node.set(N("AF"), doc.context.obj([add(doc, { Type: "Filespec", EF: { F: data(doc, `${w}-associated`) } })]));

    const af = add(doc, { Type: "Filespec", EF: { F: data(doc, `${w}-formula`) } });
    tags.push(add(doc, { Type: "StructElem", S: "Link", Pg: page.ref, Alt: hex(`${w}-alt`), ActualText: hex(`${w}-actual`), AF: [af], K: [0, { Type: "OBJR", Obj: link }, { Type: "OBJR", Obj: xobjects[`Fm${i}`] }] }));
    items.push(add(doc, { Title: hex(`${w}-bookmark`), Parent: outline, Dest: i === 1 ? PDFString.of(`${w}-dest`) : [page.ref, "Fit"] }));
    dests.push(PDFString.of(`${w}-dest`), [page.ref, "Fit"]);
  });
  // The last page's bookmark sits under the middle one's.
  const item = (i: number) => doc.context.lookup(items[i]) as unknown as { set(k: PDFName, v: unknown): void };
  item(0).set(N("Next"), items[1]), item(1).set(N("Prev"), items[0]);
  item(1).set(N("First"), items[2]), item(1).set(N("Last"), items[2]), item(1).set(N("Count"), doc.context.obj(1)), item(2).set(N("Parent"), items[1]);
  doc.context.assign(outline, doc.context.obj({ Type: "Outlines", First: items[0], Last: items[1], Count: 3 }));
  doc.catalog.set(N("Outlines"), outline);
  const shared = add(doc, { Font: pages[1].node.Resources()!.get(N("Font")), XObject: xobjects, Properties: layers });
  pages.forEach((page) => {
    for (const [k, v] of page.node.Resources()!.lookup(N("Font"))!.entries()) (doc.context.lookup(shared) as never as { lookup(k: PDFName): { set(k: PDFName, v: unknown): void } }).lookup(N("Font")).set(k, v);
    page.node.set(N("Resources"), shared);
  });
  doc.catalog.set(N("OCProperties"), doc.context.obj({ OCGs: Object.values(layers), D: { Order: Object.values(layers), ON: Object.values(layers) } }));
  doc.catalog.set(N("StructTreeRoot"), add(doc, { Type: "StructTreeRoot", K: [add(doc, { Type: "StructElem", S: "Document", K: tags })] }));
  await doc.attach(new TextEncoder().encode("TENUTO-attached"), "fattura.xml");
  doc.catalog.set(N("Names"), doc.context.obj({ ...Object.fromEntries((doc.catalog.lookup(N("Names")) as never as { entries(): [PDFName, never][] } | undefined)?.entries().map(([k, v]) => [k.decodeText(), v]) ?? []), Dests: { Names: dests } } as never));
};

const secrets = (all: string) => [...new Set(all.match(/SEGRETO[-\w]*/g) ?? [])].sort();
const kinds = ["image", "graphic", "layer", "value", "link", "note", "reply", "file", "thumb", "xmp", "private", "associated"];

test("no word of a removed page is left anywhere, and the other pages keep theirs", async () => {
  const [a, b, blank] = [await source("a", crowded), await source("b", crowded), await source("c", texts("Base"))];
  const before = await everything(a.bytes);
  for (const kind of [...kinds, "article", "alt", "actual", "formula", "bookmark", "dest"]) assert.match(before, new RegExp(`SEGRETO-${kind}`), `the sample has ${kind}`);
  for (const [name, sources, src] of [["open file", [a], a], ["added file", [blank, b], b]] as const) {
    const all = refs(src);
    const [first, , last] = all;
    const lead = src === b ? refs(blank) : [];
    const jobs: [string, Work, { layout?: "2up" }?][] = [
      ["delete", work([...lead, first, last])],
      ["extract", work([last])],
      ...parseRanges("1, 3", 3)!.map((g): [string, Work] => [`split ${g}`, work(g.map((n) => all[n - 1]))]),
      ["black out", work([...lead, ...all], { items: [redact(all[1].id)] })],
      ["two per sheet", work([...lead, first, last]), { layout: "2up" }],
    ];
    for (const [job, w, opts] of jobs) {
      const out = await exportPdf([...sources], w, opts);
      const found = await everything(out);
      assert.deepEqual(secrets(found), [], `${job}, ${name}`);
      assert.equal((await open(out)).numPages, opts ? Math.ceil(w.pages.length / 2) : w.pages.length);
      // Laying out and blacking out bake the pages in: only plain page removal must keep the rest as it was.
      if (job !== "delete") continue;
      for (const page of ["TENUTO1", "TENUTO3"]) for (const kind of kinds) if (kind !== "private") assert.match(found, new RegExp(`${page}-${kind}`), `${page} ${kind}, ${name}`);
    }
  }
});

test("a page of an added file leaves nothing behind in what the file's pages share", async () => {
  const shared: Draw = async (doc) => {
    await texts("Uno", "Due")(doc);
    const xobject = { A: data(doc, "TENUTO", { Subtype: "Image" }), B: data(doc, "SEGRETO", { Subtype: "Image" }) };
    const resources = add(doc, { XObject: xobject });
    doc.getPages().forEach((page, i) => {
      page.node.set(N("Resources"), resources);
      page.node.set(N("Contents"), data(doc, i ? "/B Do" : "/A Do"));
    });
  };
  const [base, added] = [await source("c", texts("Base")), await source("b", shared)];
  const found = await everything(await exportPdf([base, added], work([...refs(base), refs(added)[0]])));
  assert.match(found, /TENUTO/);
  assert.deepEqual(secrets(found), []);
});

test("a damaged file whose annotations point at the page tree still saves", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due")(doc);
    for (const page of doc.getPages()) page.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Widget", Rect: box, Parent: doc.catalog.get(N("Pages")) }));
  });
  const [first, second] = refs(src);
  assert.deepEqual(await pageTexts(await exportPdf([src], work([first]))), ["Uno"]);
  assert.equal((await open(await exportPdf([src], work([second]), { layout: "2up" }))).numPages, 1);
});

test("the form fields of the pages that stay keep working", async () => {
  const src = await source("a", crowded);
  const [first, , last] = refs(src);
  const out = await exportPdf([src], work([first, last], { edits: { plain1: "SEGRETO-typed", "group.TENUTO3": "nuovo" } }));
  assert.deepEqual(secrets(await everything(out)), []);
  const form = (await PDFDocument.load(out)).getForm();
  assert.deepEqual(form.getFields().map((f) => f.getName()).sort(), ["group.TENUTO1", "group.TENUTO3", "plain0", "plain2"]);
  assert.equal(form.getTextField("group.TENUTO3").getText(), "nuovo");
});

type Outline = { title: string; dest: unknown; items: Outline[] }[];
/** Titles with the page they open, children in brackets. */
async function outline(bytes: Uint8Array) {
  const pdf = await open(bytes);
  const walk = async (list: Outline): Promise<string[]> => {
    const out: string[] = [];
    for (const n of list) {
      const dest = (typeof n.dest === "string" ? await pdf.getDestination(n.dest) : n.dest) as never[] | null;
      out.push(`${n.title}>${dest ? (await pdf.getPageIndex(dest[0])) + 1 : "-"}${n.items.length ? `[${await walk(n.items)}]` : ""}`);
    }
    return out;
  };
  const found = await walk(((await pdf.getOutline()) ?? []) as Outline);
  await pdf.loadingTask.destroy();
  return found;
}

test("bookmarks of removed pages go, their children stay, and blacked out pages lose the title only", async () => {
  const src = await source("a", crowded);
  const all = refs(src);
  const [first, middle, last] = all;
  assert.deepEqual(await outline(src.bytes), ["TENUTO1-bookmark>1", "SEGRETO-bookmark>2[TENUTO3-bookmark>3]"]);
  assert.deepEqual(await outline(await exportPdf([src], work([first, last]))), ["TENUTO1-bookmark>1", "TENUTO3-bookmark>2"]);
  assert.deepEqual(await outline(await exportPdf([src], work([middle]))), ["SEGRETO-bookmark>1"]);
  assert.deepEqual(await outline(await exportPdf([src], work(all))), await outline(src.bytes));
  const items = [redact(middle.id)];
  assert.deepEqual(await outline(await exportPdf([src], work(all, { items }))), ["TENUTO1-bookmark>1", "Pagina 2>2[TENUTO3-bookmark>3]"]);
  // The panel hands over every bookmark once one is edited: the file's own title still goes, the one typed by the user stays.
  const list = (title: string) => [{ id: "1", title: "TENUTO1-bookmark", page: first.id }, { id: "2", title, page: middle.id }];
  assert.deepEqual(await outline(await exportPdf([src], work(all, { items, bookmarks: list("SEGRETO-bookmark") }))), ["TENUTO1-bookmark>1", "Pagina 2>2"]);
  assert.deepEqual(await outline(await exportPdf([src], work(all, { items, bookmarks: list("Scritto da me") }))), ["TENUTO1-bookmark>1", "Scritto da me>2"]);
});

test("a comment or stamp under a black box does not come out on top of it", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno")(doc);
    const page = doc.getPages()[0];
    const look = data(doc, "1 0 0 rg 0 0 200 20 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 200, 20] });
    for (const [i, Subtype] of ["FreeText", "Stamp"].entries()) page.node.addAnnot(add(doc, { Type: "Annot", Subtype, F: 4, Rect: [60, 700 - i * 100, 260, 720 - i * 100], AP: { N: look } }));
  });
  for (const rotation of [0, 90, 180, 270]) for (const crop of [undefined, { top: 30, right: 20, bottom: 10, left: 40 }]) {
    const [page] = refs(src).map((p) => ({ ...p, rotation, crop }));
    const vp = src.pages[0].getViewport({ scale: 1, rotation });
    const [ax, ay] = vp.convertToViewportPoint(55, 695) as [number, number];
    const [bx, by] = vp.convertToViewportPoint(265, 725) as [number, number];
    const out = await exportPdf([src], work([page], { items: [redact(page.id, Math.min(ax, bx), Math.min(ay, by), Math.abs(bx - ax), Math.abs(by - ay))] }));
    const pdf = await open(out);
    const shown = await pdf.getPage(1);
    const viewport = shown.getViewport({ scale: 1 });
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [viewport.width, viewport.height];
    await shown.render({ canvas, viewport, intent: "print" }).promise;
    const px = canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data;
    const count = (hit: (r: number, g: number) => boolean) => px.reduce((n, _, i) => n + (i % 4 === 0 && hit(px[i], px[i + 1]) ? 1 : 0), 0);
    await pdf.loadingTask.destroy();
    const name = `turned ${rotation}${crop ? ", cropped" : ""}`;
    assert.ok(Math.abs(count((r, g) => r > 200 && g < 60) - 4000) < 300, `${name}: only the uncovered stamp shows`);
    assert.ok(Math.abs(count((r) => r < 40) - 6300) < 400, `${name}: the box is black`);
  }
});

test("what the user writes on top of a black box stays readable", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno")(doc);
    doc.getPages()[0].node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box }));
  });
  const [page] = refs(src);
  const label: Item = { id: "t", page: page.id, kind: "text", x: 60, y: 50, text: "OMISSIS", size: 14, color: "#ffffff" };
  const white = async (items: Item[]) => {
    const pdf = await open(await exportPdf([src], work([page], { items })));
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [...A4];
    const shown = await pdf.getPage(1);
    await shown.render({ canvas, viewport: shown.getViewport({ scale: 1 }), intent: "print" }).promise;
    const px = canvas.getContext("2d")!.getImageData(45, 50, 380, 15).data;
    await pdf.loadingTask.destroy();
    return px.reduce((n, v, i) => n + (i % 4 === 0 && v > 150 ? 1 : 0), 0);
  };
  assert.equal(await white([redact(page.id)]), 0);
  assert.ok((await white([redact(page.id), label])) > 50);
});

test("cleaning the file also removes scripts, attached files and names inside pages and fields", async () => {
  const src = await source("a", async (doc) => {
    await texts("Testo")(doc);
    const page = doc.getPages()[0];
    const js = (w: string, next?: object) => ({ S: "JavaScript", JS: PDFString.of(`SEGRETO-${w}`), ...(next && { Next: next }) });
    const url = { S: "URI", URI: PDFString.of("https://example.com/ok") };
    const note = add(doc, { Type: "Annot", Subtype: "Text", Rect: box, T: hex("SEGRETO-who"), Contents: hex("Nota che resta") });
    page.node.addAnnot(note);
    page.node.addAnnot(add(doc, { Type: "Annot", Subtype: "FileAttachment", Rect: box, FS: { Type: "Filespec", F: PDFString.of("SEGRETO-name"), EF: { F: data(doc, "SEGRETO-file") } } }));
    page.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, AA: { E: js("hover") }, A: { ...url, Next: [js("next"), js("next2", js("next3"))] } }));
    page.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, A: js("click", js("after")) }));
    page.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Screen", Rect: box, A: { S: "Rendition", OP: 0, JS: PDFString.of("SEGRETO-rendition") } }));
    const field = doc.getForm().createTextField("campo");
    field.setText("valore");
    field.addToPage(page, { x: 60, y: 300, width: 100, height: 20 });
    field.acroField.dict.set(N("AA"), doc.context.obj({ K: js("keystroke"), C: js("calculate") } as never));
  });
  const out = await exportPdf([src], work(refs(src)), { sanitize: true });
  const found = await everything(out);
  assert.deepEqual(secrets(found), []);
  for (const kept of ["Nota che resta", "https://example.com/ok"]) assert.ok(found.includes(kept), kept);
  assert.equal((await PDFDocument.load(out)).getForm().getTextField("campo").getText(), "valore");
  assert.equal(secrets(await everything(await exportPdf([src], work(refs(src))))).length, 12, "nothing is removed unless asked");
});

/** Every page as shown, annotations included, so that a picture or a glyph that went missing cannot be overlooked. */
async function looks(bytes: Uint8Array) {
  const pdf = await open(bytes);
  const out: { width: number; height: number; px: Uint8ClampedArray }[] = [];
  for (let i = 1; i <= pdf.numPages; i++) {
    const page = await pdf.getPage(i);
    const viewport = page.getViewport({ scale: 1 });
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [Math.ceil(viewport.width), Math.ceil(viewport.height)];
    await page.render({ canvas, viewport, intent: "print" }).promise;
    out.push({ width: canvas.width, height: canvas.height, px: canvas.getContext("2d")!.getImageData(0, 0, canvas.width, canvas.height).data });
  }
  await pdf.loadingTask.destroy();
  return out;
}
const inked = ({ px }: { px: Uint8ClampedArray }) => px.reduce((n, v, i) => n + (i % 4 === 0 && (v < 128 || px[i + 1] < 128) ? 1 : 0), 0);
const same = (a: { px: Uint8ClampedArray }, b: { px: Uint8ClampedArray }) => Buffer.compare(Buffer.from(a.px), Buffer.from(b.px)) === 0;

test("symbols made of pictures stay on every page that is kept", async () => {
  const src = await source("a", async (doc) => {
    const image = data(doc, "\0".repeat(16), { Type: "XObject", Subtype: "Image", Width: 4, Height: 4, BitsPerComponent: 8, ColorSpace: "DeviceGray" });
    const glyphs = { flag: data(doc, "1000 0 d0 1000 0 0 1000 0 0 cm /Im0 Do") };
    const font = add(doc, { Type: "Font", Subtype: "Type3", FontBBox: [0, 0, 1000, 1000], FontMatrix: [0.001, 0, 0, 0.001, 0, 0], FirstChar: 65, LastChar: 65, Widths: [1000], CharProcs: glyphs, Encoding: { Type: "Encoding", Differences: [65, "flag"] }, Resources: { XObject: { Im0: image } } });
    // A transparency mask without resources of its own borrows the page's.
    const mask = data(doc, "/Im1 Do", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1], Group: { S: "Transparency", CS: "DeviceGray" } });
    for (let i = 0; i < 6; i++) {
      const page = doc.addPage([100, 100]);
      page.node.set(N("Resources"), doc.context.obj({ Font: { F0: font }, XObject: { Im1: image }, ExtGState: { G0: { SMask: { S: "Luminosity", G: mask } } } } as never));
      page.node.set(N("Contents"), data(doc, `BT /F0 ${20 + i * 5} Tf 10 10 Td (A) Tj ET /G0 gs`));
    }
  });
  const all = refs(src);
  const before = await looks(src.bytes);
  const out = await exportPdf([src], work(all.slice(1)));
  const after = await looks(out);
  assert.equal(after.length, 5);
  after.forEach((page, i) => {
    assert.ok(inked(page) > 300, `page ${i + 2} shows its symbol`);
    assert.ok(same(page, before[i + 1]), `page ${i + 2} is unchanged`);
  });
  const page = (await PDFDocument.load(out)).getPages()[0].node;
  assert.ok(page.Resources()!.lookup(N("XObject"))!.toString().includes("/Im1"), "the mask keeps its picture");
});

test("buttons, actions and scripts of a kept page do not hold on to a removed page", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due", "Tre")(doc);
    const [first, second, third] = doc.getPages();
    const form = doc.getForm();
    const field = (name: string, page: typeof first) => {
      const f = form.createTextField(name);
      f.setText(`${name}-value`);
      f.addToPage(page, { x: 60, y: 300, width: 100, height: 20 });
      return f.acroField;
    };
    const kept = field("TENUTO.campo", first);
    const lost = field("SEGRETO.campo", second);
    const group = lost.dict.get(N("Parent"))!;
    const widget = lost.getWidgets()[0].dict;
    const widgetRef = doc.context.enumerateIndirectObjects().find(([, o]) => o === widget)![0];
    const names = [PDFString.of("SEGRETO.campo"), PDFString.of("TENUTO.campo")];
    const layer = add(doc, { Type: "OCG", Name: hex("SEGRETO-layer") });
    second.node.set(N("Resources"), doc.context.obj({ Font: {}, XObject: {}, ExtGState: {}, Properties: { L: layer } } as never));
    second.node.set(N("Contents"), data(doc, "/OC /L BDC EMC"));
    const keptLayer = add(doc, { Type: "OCG", Name: hex("TENUTO-layer") });
    first.node.Resources()!.set(N("Properties"), doc.context.obj({ L: keptLayer } as never));
    first.node.set(N("Contents"), doc.context.obj([...first.node.normalizedEntries().Contents!.asArray(), data(doc, "/OC /L BDC EMC")]));
    const ocgs = [layer, keptLayer];
    doc.catalog.set(N("OCProperties"), doc.context.obj({ OCGs: ocgs, D: { Order: [[hex("SEGRETO-layers"), layer], [hex("TENUTO-layers"), keptLayer]], RBGroups: [ocgs] } } as never));
    const thread = doc.context.nextRef();
    const bead = add(doc, { Type: "Bead", T: thread, P: second.ref, R: box });
    doc.context.assign(thread, doc.context.obj({ Type: "Thread", F: bead, I: { Title: hex("SEGRETO-article") } } as never));
    second.node.set(N("B"), doc.context.obj([bead]));
    doc.catalog.set(N("Threads"), doc.context.obj([thread]));
    const screen = add(doc, { Type: "Annot", Subtype: "Screen", Rect: box, P: second.ref, Contents: hex("SEGRETO-screen") });
    const stray = add(doc, { Type: "Annot", Subtype: "Text", Rect: box, Contents: hex("SEGRETO-stray") });
    second.node.addAnnot(screen), second.node.addAnnot(stray);

    const fields = [group, widgetRef, kept.ref, ...names];
    const actions = [
      { S: "ResetForm", Fields: fields }, { S: "SubmitForm", F: PDFString.of("https://example.com/ok"), Fields: add(doc, fields) }, { S: "Hide", T: widgetRef }, { S: "Hide", T: [group, ...names] },
      { S: "Hide", T: names[0] }, { S: "SetOCGState", State: ["OFF", layer, keptLayer] }, { S: "Thread", D: thread, B: bead }, { S: "Rendition", OP: 1, AN: screen }, { S: "Movie", Annotation: screen },
      { S: "RichMediaExecute", TA: screen, CMD: { C: PDFString.of("x") } }, { S: "GoTo3DView", TA: screen }, { S: "Trans", Next: [{ S: "ResetForm", Fields: [group] }, { S: "Hide", T: group }] },
    ];
    for (const A of actions) first.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, A }));
    first.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, AA: { E: add(doc, actions[2]) } }));
    first.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Text", Rect: box, Contents: hex("risposta"), IRT: stray }));
    first.node.set(N("AA"), doc.context.obj({ O: actions[0] } as never));
    kept.dict.set(N("AA"), doc.context.obj({ C: { S: "JavaScript", JS: PDFString.of("somma()"), Next: actions[0] } } as never));
    kept.dict.set(N("Lock"), doc.context.obj({ Type: "SigFieldLock", Action: "Include", Fields: names } as never));
    doc.catalog.set(N("AA"), doc.context.obj({ WS: actions[0] } as never));
    doc.catalog.set(N("OpenAction"), doc.context.obj(actions[11] as never));
    doc.catalog.set(N("Names"), doc.context.obj({ JavaScript: { Names: [PDFString.of("avvio"), { S: "JavaScript", JS: PDFString.of("avvio()"), Next: actions[2] }] } } as never));
    doc.getForm().acroForm.dict.set(N("CO"), doc.context.obj([lost.ref, kept.ref]));
    third.node.set(N("PresSteps"), doc.context.obj({ Type: "NavNode", NA: actions[0] } as never));
  });
  assert.deepEqual(secrets(await everything(src.bytes)), ["SEGRETO", "SEGRETO-article", "SEGRETO-layer", "SEGRETO-layers", "SEGRETO-screen", "SEGRETO-stray"]);
  const [first, , third] = refs(src);
  const base = await source("c", texts("Base"));
  for (const [name, sources, lead] of [["open file", [src], []], ["added file", [base, src], refs(base)]] as const) {
    const out = await exportPdf([...sources], work([...lead, first, third]));
    const found = await everything(out);
    assert.deepEqual(secrets(found), [], name);
    for (const word of ["TENUTO-layer", "somma()", "https://example.com/ok"]) assert.ok(found.includes(word), `${word}, ${name}`);
    const doc = await PDFDocument.load(out);
    const [annot] = doc.getPages()[lead.length].node.Annots()!.asArray().map((a) => doc.context.lookup(a) as never as { lookup(k: PDFName): { lookup(k: PDFName): { size(): number; toString(): string } } | undefined }).filter((a) => a.lookup(N("A")));
    const list = annot.lookup(N("A"))!.lookup(N("Fields"));
    assert.equal(list.size(), 2, `the button keeps its own field, ${name}`);
    assert.doesNotMatch(list.toString(), /null/);
    if (lead.length) continue;
    assert.equal(doc.getForm().getTextField("TENUTO.campo").getText(), "TENUTO.campo-value");
    assert.deepEqual(doc.getForm().getFields().map((f) => f.getName()), ["TENUTO.campo"]);
  }
});

test("private copies, thumbnails, labels and links to a removed page go with it", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due", "Tre")(doc);
    const [first, second, third] = doc.getPages();
    const priv = { Illustrator: { Private: data(doc, "SEGRETO-private") } };
    doc.catalog.set(N("PieceInfo"), doc.context.obj(priv as never));
    first.node.set(N("PieceInfo"), doc.context.obj(priv as never));
    const xmp = '<x:xmpmeta><dc:title>TENUTO-titolo</dc:title><xmp:Thumbnails><rdf:Alt><rdf:li><xmpGImg:image>SEGRETO-thumb</xmpGImg:image></rdf:li></rdf:Alt></xmp:Thumbnails></x:xmpmeta>';
    doc.catalog.set(N("Metadata"), data(doc, xmp, { Type: "Metadata", Subtype: "XML" }));
    doc.catalog.set(N("PageLabels"), doc.context.obj({ Nums: [0, { S: "D" }, 1, { P: hex("SEGRETO-label") }] } as never));
    doc.catalog.set(N("Dests"), doc.context.obj({ "SEGRETO-old": [second.ref, "Fit"], "TENUTO-old": [third.ref, "Fit"] } as never));
    doc.catalog.set(N("Names"), doc.context.obj({ Dests: { Names: [PDFString.of("SEGRETO-dest"), [second.ref, "Fit"], PDFString.of("TENUTO-dest"), [third.ref, "Fit"]] } } as never));
    const link = (o: object) => first.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, ...o }));
    for (const w of ["SEGRETO", "TENUTO"]) {
      link({ Dest: PDFString.of(`${w}-dest`) }), link({ Dest: `${w}-old` }), link({ A: { S: "GoTo", D: PDFString.of(`${w}-dest`) } });
      link({ A: add(doc, { S: "GoTo", D: hex(`${w}-dest`) }) }), link({ A: { S: "URI", URI: PDFString.of("https://example.com"), Next: [{ S: "GoTo", D: PDFString.of(`${w}-dest`) }] } });
    }
    link({ Dest: [second.ref, "Fit"] });
    doc.catalog.set(N("OpenAction"), doc.context.obj([second.ref, "Fit"]));
    // Page parts of a print job, and pictures the middle page inherits from a branch of the page tree of its own.
    const [root, parts] = [doc.context.nextRef(), doc.context.nextRef()];
    const kids = [first, second, third].map((p, i) => add(doc, { Type: "DPart", Parent: parts, Start: p.ref, DPM: { Who: hex(i === 1 ? "SEGRETO-part" : "TENUTO-part") } }));
    [first, second, third].forEach((p, i) => p.node.set(N("DPart"), kids[i]));
    doc.context.assign(parts, doc.context.obj({ Type: "DPart", Parent: root, DParts: [kids] } as never));
    doc.context.assign(root, doc.context.obj({ Type: "DPartRoot", DPartRootNode: parts } as never));
    doc.catalog.set(N("DPartRoot"), root);
    const pages = doc.catalog.get(N("Pages"))!;
    const branch = add(doc, { Type: "Pages", Parent: pages, Count: 1, Kids: [second.ref], Resources: { XObject: { Im: data(doc, "SEGRETO-inherited", { Subtype: "Image" }) } } });
    second.node.set(N("Parent"), branch), second.node.delete(N("Resources"));
    doc.catalog.Pages().set(N("Kids"), doc.context.obj([first.ref, branch, third.ref]));
    const tag = add(doc, { Type: "StructElem", S: "P", Pg: second.ref, K: 0, Phoneme: hex("SEGRETO-phoneme") });
    const own = add(doc, { Type: "StructElem", S: "Link", Alt: hex("TENUTO-alt"), K: { Type: "OBJR", Obj: first.node.Annots()!.get(5) } });
    doc.catalog.set(N("StructTreeRoot"), add(doc, { Type: "StructTreeRoot", K: [tag, own] }));
  });
  const [first, middle, third] = refs(src);
  const base = await source("c", texts("Base"));
  const jobs: [string, Source[], Work][] = [
    ["delete", [src], work([first, third])],
    ["added", [base, src], work([...refs(base), first, third])],
    ["black out", [src], work([first, middle, third], { items: [redact(middle.id)] })],
  ];
  for (const [job, sources, w] of jobs) {
    const out = await exportPdf(sources, w);
    const found = await everything(out);
    // Blacking out leaves the page in its place, so the numbering still holds and stays.
    assert.deepEqual(secrets(found), job === "black out" ? ["SEGRETO-label"] : [], job);
    if (job === "added") continue;
    for (const word of ["TENUTO-titolo", "TENUTO-part", "TENUTO-alt"]) assert.ok(found.includes(word), `${word}, ${job}`);
    const pdf = await open(out);
    const opened: number[] = [];
    for (const { dest } of (await (await pdf.getPage(1)).getAnnotations()) as { dest?: string | never[] }[]) {
      const to = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
      if (to) opened.push(await pdf.getPageIndex(to[0] as never));
    }
    await pdf.loadingTask.destroy();
    assert.deepEqual(opened, Array(4).fill(w.pages.length - 1), `the links that lead to a kept page still do, ${job}`);
  }
  // A page left out of the added file says nothing about the tags of the open one, whose pages all stay.
  const two = await source("d", texts("Uno", "Due"));
  assert.match(await everything(await exportPdf([src, two], work([...refs(src), refs(two)[0]]))), /SEGRETO-phoneme/);
  const untouched = await everything(await exportPdf([src], work(refs(src))));
  assert.ok(secrets(untouched).length > 7, "nothing goes when no page does");
});

test("pages without content can be laid out", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno")(doc);
    doc.addPage(A4);
  });
  for (const [layout, sheets] of [["2up", 1], ["4up", 1], ["a4", 2]] as const) {
    const out = await exportPdf([src], work(refs(src)), { layout });
    assert.equal((await pageTexts(out)).length, sheets);
    assert.equal((await pageTexts(out)).join(""), "Uno", layout);
  }
});

test("the black box covers the same area whatever the page's unit is", async () => {
  for (const unit of [0.5, 1, 2]) {
    const src = await source("a", async (doc) => {
      const page = doc.addPage([400 / unit, 400 / unit]);
      page.node.set(N("UserUnit"), doc.context.obj(unit));
      page.drawText("Uno", { x: 10, y: 10 });
    });
    const [page] = refs(src);
    const [shown] = await looks(await exportPdf([src], work([page], { items: [redact(page.id, 100, 100, 200, 60)] })));
    const at = (x: number, y: number) => shown.px[(y * shown.width + x) * 4];
    assert.deepEqual([shown.width, shown.height], [400, 400]);
    for (const [x, y] of [[104, 104], [296, 104], [104, 156], [296, 156]]) assert.ok(at(x, y) < 40, `unit ${unit}: black at ${x},${y}`);
    for (const [x, y] of [[96, 130], [304, 130], [200, 96], [200, 164]]) assert.ok(at(x, y) > 200, `unit ${unit}: clear at ${x},${y}`);
  }
});

test("cleaning the file empties photos, signatures and attached files, and leaves pictures alone", async () => {
  const canvas = document.createElement("canvas");
  [canvas.width, canvas.height] = [64, 48];
  const ctx = canvas.getContext("2d")!;
  for (let i = 0; i < 64; i++) (ctx.fillStyle = `rgb(${i * 4}, ${255 - i * 3}, ${(i * 37) % 256})`), ctx.fillRect(i, 0, 1, 48);
  const plain = new Uint8Array(await (await new Promise<Blob>((r) => canvas.toBlob((b) => r(b!), "image/jpeg", 0.9))).arrayBuffer());
  const segment = (marker: number, text: string) => Buffer.concat([Buffer.from([0xff, marker, (text.length + 2) >> 8, (text.length + 2) & 255]), Buffer.from(text, "latin1")]);
  const profile = segment(0xe2, "ICC_PROFILE\0\x01\x01TENUTO-icc");
  const adobe = segment(0xee, "Adobe\0\x64\0\0\0\0\x01");
  const photo = Buffer.concat([
    plain.subarray(0, 2), segment(0xe1, "Exif\0\0SEGRETO-exif"), segment(0xe1, "http://ns.adobe.com/xap/1.0/\0SEGRETO-xmp"), segment(0xed, "Photoshop 3.0\0SEGRETO-iptc"), segment(0xfe, "SEGRETO-comment"),
    segment(0xe2, "MPF\0SEGRETO-mpf"), profile, adobe, plain.subarray(2), plain.subarray(0, 2), segment(0xe1, "Exif\0\0SEGRETO-preview"), plain.subarray(2),
  ]);
  const src = await source("a", async (doc) => {
    const page = doc.addPage([400, 400]);
    const picture = (bytes: Uint8Array, more: object = {}) => doc.context.register(PDFRawStream.of(doc.context.obj({ Type: "XObject", Subtype: "Image", Width: 64, Height: 48, BitsPerComponent: 8, ColorSpace: "DeviceRGB", Filter: "DCTDecode", ...more } as never) as never, bytes));
    const packed = picture(deflateSync(photo), { Filter: ["FlateDecode", "DCTDecode"] });
    const grey = data(doc, "\0".repeat(16), { Type: "XObject", Subtype: "Image", Width: 4, Height: 4, BitsPerComponent: 8, ColorSpace: "DeviceGray" });
    page.node.set(N("Thumb"), picture(Buffer.concat([Buffer.from("\n"), photo]))); // with a stray byte first
    const state = { Type: "ExtGState", ca: 0.5 };
    // Names in these lists are arbitrary, and may be the ones of hidden data.
    const resources = { XObject: { AA: picture(photo), EF: packed, SV: grey }, ExtGState: { JS: state }, ColorSpace: { AF: ["Indexed", "DeviceRGB", 0, PDFHexString.of("ff0000")] } };
    page.node.set(N("Resources"), doc.context.obj(resources as never));
    page.node.set(N("Contents"), data(doc, "q 100 0 0 100 0 0 cm /AA Do Q q 100 0 0 100 100 0 cm /EF Do Q q /JS gs 100 0 0 100 200 0 cm /SV Do Q /AF cs 0 sc 0 200 50 50 re f"));
    const sig = add(doc, { Type: "Sig", Filter: "Adobe.PPKLite", Name: hex("SEGRETO-name"), Reason: hex("SEGRETO-reason"), Location: hex("SEGRETO-place"), Contents: PDFHexString.of(Buffer.from("SEGRETO-certificate").toString("hex")), ByteRange: [0, 1, 2, 3] });
    const look = data(doc, "0 0 1 rg 0 0 50 50 re f", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 50, 50] });
    const field = add(doc, { Type: "Annot", Subtype: "Widget", FT: "Sig", F: 4, T: hex("Firma"), V: sig, Rect: [300, 300, 350, 350], AP: { N: look }, SV: { Reasons: [hex("SEGRETO-seed")] } });
    page.node.addAnnot(field);
    doc.catalog.set(N("AcroForm"), doc.context.obj({ Fields: [field], SigFlags: 3 } as never));
    doc.catalog.set(N("Perms"), doc.context.obj({ DocMDP: sig } as never));
    doc.catalog.set(N("Collection"), doc.context.obj({ Type: "Collection", D: PDFString.of("SEGRETO-portfolio") } as never));
    doc.catalog.set(N("DSS"), doc.context.obj({ Certs: [data(doc, "SEGRETO-dss")] } as never));
    const popup = doc.context.nextRef();
    const file = add(doc, { Type: "Annot", Subtype: "FileAttachment", Rect: [350, 0, 370, 20], Contents: hex("SEGRETO-note"), Popup: popup, AP: { N: data(doc, "", { Type: "XObject", Subtype: "Form", BBox: [0, 0, 1, 1] }) }, FS: { Type: "Filespec", F: PDFString.of("SEGRETO-file"), EF: { F: data(doc, "SEGRETO-data") } } });
    doc.context.assign(popup, doc.context.obj({ Type: "Annot", Subtype: "Popup", Rect: box, Parent: file, Contents: hex("SEGRETO-popup") } as never));
    page.node.addAnnot(file), page.node.addAnnot(popup);
    const tag = add(doc, { Type: "StructElem", S: "Annot", Pg: page.ref, Alt: hex("SEGRETO-alt"), K: [{ Type: "OBJR", Obj: file }] });
    const other = add(doc, { Type: "StructElem", S: "P", Alt: hex("TENUTO-alt") });
    const parents = { Nums: [0, file] }; // a stray way to the note that is not the page's list
    doc.catalog.set(N("StructTreeRoot"), add(doc, { Type: "StructTreeRoot", K: [add(doc, { Type: "StructElem", S: "Document", K: [tag, other] })], ParentTree: parents }));
  });
  assert.ok(secrets(await everything(src.bytes)).length > 12);
  const out = await exportPdf([src], work(refs(src)), { sanitize: true });
  const found = await everything(out);
  assert.deepEqual(secrets(found), []);
  for (const kept of ["TENUTO-icc", "Adobe\0", "TENUTO-alt"]) assert.ok(found.includes(kept), kept);
  const [before, after] = [(await looks(src.bytes))[0], (await looks(out))[0]];
  assert.ok(inked(after) > 15000);
  assert.ok(same(before, after), "the page looks exactly the same");
  // Same picture data to the byte: only the segments around it are gone.
  const doc = await PDFDocument.load(out);
  const photos = doc.context.enumerateIndirectObjects().flatMap(([, o]) => (o instanceof PDFRawStream && String(o.dict.get(N("Filter"))).includes("DCT") ? [Buffer.from(o.contents)] : []));
  assert.equal(photos.length, 3);
  for (const p of photos) assert.deepEqual(p, Buffer.concat([plain.subarray(0, 2), profile, adobe, plain.subarray(2)]));
});

test("values of an unexpected kind do not stop a save", async () => {
  const actions: [string, object | null][] = [
    ["a name", { S: "GoTo", D: PDFString.of("TENUTO-dest") }], ["a name of a removed page", { S: "GoTo", D: PDFString.of("SEGRETO-dest") }], ["an unknown name", { S: "GoTo", D: "SEGRETO-other" }],
    ["another file", { S: "GoToR", F: PDFString.of("altro.pdf"), D: PDFString.of("capitolo") }], ["no destination", { S: "GoTo" }], ["null", { S: "GoTo", D: null }], ["a number", { S: "GoTo", D: 3 }], ["nothing", null],
  ];
  for (const [name, action] of actions) {
    const src = await source("a", async (doc) => {
      await crowded(doc);
      doc.catalog.set(N("OpenAction"), doc.context.obj(action as never));
      doc.getPages()[0].node.Annots()!.push(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, A: action ?? {} }));
      const item = add(doc, { Title: hex("Altro"), A: action ?? {}, Count: "due", Parent: doc.catalog.get(N("Outlines"))! });
      (doc.context.lookup(doc.catalog.get(N("Outlines"))!) as never as { set(k: PDFName, v: unknown): void }).set(N("First"), item);
    });
    const all = refs(src);
    for (const [job, w] of [["delete", work([all[0], all[2]])], ["extract", work([all[2]])], ["black out", work(all, { items: [redact(all[1].id)] })]] as const) {
      const found = await everything(await exportPdf([src], w));
      assert.deepEqual(secrets(found), [], `${job}, ${name}`);
      if (name === "another file" && job !== "extract") assert.ok(found.includes("capitolo"), "links to other files stay");
      if (name === "a name" && job !== "extract") assert.ok(found.includes("TENUTO"));
    }
  }
});

test("damaged trees and very deep ones do not stop a save", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due")(doc);
    const [first, second] = doc.getPages();
    const names = doc.context.nextRef();
    doc.context.assign(names, doc.context.obj({ Names: [PDFString.of("SEGRETO-dest"), [second.ref, "Fit"]], Kids: [names] } as never));
    doc.catalog.set(N("Names"), doc.context.obj({ Dests: names }));
    const order = doc.context.nextRef();
    doc.context.assign(order, doc.context.obj([order]));
    doc.catalog.set(N("OCProperties"), doc.context.obj({ OCGs: [], D: { Order: order, ON: order } } as never));
    let tag = add(doc, { Type: "StructElem", S: "P", Pg: second.ref, K: 0, Alt: hex("SEGRETO-deep") });
    for (let i = 0; i < 20000; i++) tag = add(doc, { Type: "StructElem", S: "Div", K: tag, ...(i === 19999 && { T: hex("SEGRETO-title") }) });
    doc.catalog.set(N("StructTreeRoot"), add(doc, { Type: "StructTreeRoot", K: [tag, add(doc, { Type: "StructElem", S: "P", Pg: first.ref, K: 0, Alt: hex("TENUTO-alt") })] }));
  });
  const found = await everything(await exportPdf([src], work([refs(src)[0]])));
  assert.deepEqual(secrets(found), []);
  assert.match(found, /TENUTO-alt/);
});

test("a button left without its fields does not end up acting upon all of them", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due")(doc);
    const [first, second] = doc.getPages();
    const form = doc.getForm();
    const [mine, lost] = [["mio", first], ["tolto", second]].map(([name, page]) => {
      const f = form.createTextField(name as string);
      f.addToPage(page as typeof first, { x: 60, y: 300, width: 100, height: 20 });
      return f.acroField.ref;
    });
    const reset = (Fields: unknown[], more = {}) => ({ S: "ResetForm", Fields, ...more });
    const button = (o: object) => first.node.addAnnot(add(doc, { Type: "Annot", Subtype: "Link", Rect: box, ...o }));
    button({ A: reset([lost]) }), button({ A: add(doc, reset([PDFString.of("tolto")])) }), button({ AA: { D: reset([lost]) } });
    button({ A: reset([lost, mine]) }), button({ A: reset([]) }), button({ A: reset([lost], { Flags: 1 }) });
  });
  const doc = await PDFDocument.load(await exportPdf([src], work([refs(src)[0]])));
  const found = doc.getPages()[0].node.Annots()!.asArray().slice(1).map((a) => (/\/ResetForm/.test(String(doc.context.lookup(a))) ? 1 : 0));
  assert.deepEqual(found, [0, 0, 0, 1, 1, 1]);
});

test("bookmarks that open a tag, or nothing that can be found, are told apart", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "Due", "Tre")(doc);
    const [first, second] = doc.getPages();
    const tag = (page: typeof first) => add(doc, { Type: "StructElem", S: "Sect", K: [add(doc, { Type: "StructElem", S: "H1", Pg: page.ref, K: 0 })] });
    const [root, a, b] = [doc.context.nextRef(), tag(first), tag(second)];
    doc.catalog.set(N("StructTreeRoot"), add(doc, { Type: "StructTreeRoot", K: [a, b] }));
    const items: object[] = [
      { Title: hex("TENUTO tag"), SE: a }, { Title: hex("SEGRETO tag"), SE: b }, { Title: hex("TENUTO azione"), A: { S: "GoTo", SD: [a, "Fit"] } }, { Title: hex("SEGRETO azione"), A: { S: "GoTo", SD: [b, "Fit"] } },
      { Title: hex("SEGRETO nome"), Dest: PDFString.of("SEGRETO-perso") }, { Title: hex("SEGRETO rotto"), Dest: [null, "Fit"] }, { Title: hex("TENUTO web"), A: { S: "URI", URI: PDFString.of("https://example.com") } },
    ];
    const at = items.map(() => doc.context.nextRef());
    items.forEach((o, i) => doc.context.assign(at[i], doc.context.obj({ ...o, Parent: root, ...(at[i + 1] && { Next: at[i + 1] }), ...(i && { Prev: at[i - 1] }) } as never)));
    doc.context.assign(root, doc.context.obj({ Type: "Outlines", First: at[0], Last: at[at.length - 1], Count: items.length } as never));
    doc.catalog.set(N("Outlines"), root);
  });
  const [first, , last] = refs(src);
  const out = await exportPdf([src], work([first, last]));
  assert.deepEqual(secrets(await everything(out)), []);
  const titles = async (bytes: Uint8Array) => ((await (await open(bytes)).getOutline()) ?? []).map((n) => n.title);
  assert.deepEqual(await titles(out), ["TENUTO tag", "TENUTO azione", "TENUTO web"]);
  const two = await source("d", texts("Uno", "Due"));
  assert.equal((await titles(await exportPdf([src, two], work([...refs(src), refs(two)[0]])))).length, 7, "all stay when no page of the file goes");
});

test("fields with a broken look and pages listed as their own resources still save", async () => {
  const doc = await PDFDocument.create();
  await texts("Uno", "Due")(doc);
  const [first, second] = doc.getPages();
  const field = doc.getForm().createTextField("campo");
  field.addToPage(first, { x: 60, y: 300, width: 100, height: 20 });
  field.acroField.getWidgets()[0].dict.set(N("AP"), doc.context.obj({ N: add(doc, { S: "GoTo", D: [second.ref, "Fit"] }) }));
  // Saving as usual would draw the field again.
  const src = (await loadSource("a", await doc.save({ updateFieldAppearances: false }), async () => null))!;
  assert.equal((await pageTexts(await exportPdf([src], work([refs(src)[0]])))).length, 1);

  const own = await source("b", async (d) => {
    await texts("Uno", "Due")(d);
    for (const page of d.getPages()) page.node.set(N("Resources"), page.ref);
  });
  for (const sanitize of [false, true]) assert.equal((await open(await exportPdf([own], work([refs(own)[0]]), { layout: "2up", sanitize }))).numPages, 1);
});

test("a list of annotations that names the page tree or the form does not take them away", async () => {
  const src = await source("a", async (doc) => {
    await texts("Uno", "SEGRETO-due", "Tre")(doc);
    const pages = doc.getPages();
    const field = doc.getForm().createTextField("campo");
    field.addToPage(pages[0], { x: 60, y: 300, width: 100, height: 20 });
    const form = doc.catalog.get(N("AcroForm"))!;
    const root = doc.catalog.get(N("Pages"))!;
    const branch = doc.context.register(doc.context.obj({ Type: "Pages", Parent: root, Count: 3, Kids: pages.map((p) => p.ref) }));
    doc.catalog.Pages().set(N("Kids"), doc.context.obj([branch]));
    for (const p of pages) p.node.set(N("Parent"), branch);
    const formRef = form instanceof PDFRef ? form : doc.context.register(form);
    doc.catalog.set(N("AcroForm"), formRef);
    pages[1].node.set(N("Annots"), doc.context.obj([root, branch, formRef]));
  });
  const all = refs(src);
  for (const layout of ["original", "2up"] as const) {
    const out = await exportPdf([src], work([all[0], all[2]]), { layout });
    assert.equal((await open(out)).numPages, layout === "2up" ? 1 : 2);
    assert.doesNotMatch(await everything(out), /SEGRETO/);
    if (layout === "original") assert.equal((await PDFDocument.load(out)).getForm().getFields().length, 1);
  }
});
