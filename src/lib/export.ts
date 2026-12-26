import {
  BlendMode,
  PDFArray,
  PDFCheckBox,
  PDFDict,
  PDFDocument,
  PDFDropdown,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  PDFOptionList,
  PDFPage,
  PDFPageLeaf,
  PDFRadioGroup,
  PDFRawStream,
  PDFRef,
  PDFStream,
  PDFString,
  PDFTextField,
  StandardFonts,
  decodePDFRawStream,
  degrees,
  rgb,
  type PDFContentStream,
  type PDFFont,
  type PDFObject,
} from "@cantoo/pdf-lib";
import { getDocument, type PDFPageProxy } from "pdfjs-dist";
import {
  LINE_HEIGHT,
  NOTE_SIZE,
  RECT_STYLES,
  cropOf,
  pageProxy,
  rotatedPoint,
  shapePath,
  textMetrics,
  viewportOf,
  type Bookmark,
  type ExportOptions,
  type Item,
  type Layout,
  type Source,
  type Work,
} from "@/lib/document";
import { compressJpegs, pageToPng } from "@/lib/tools";
import { t } from "@/lib/i18n";

const N = PDFName.of;

const hexToRgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255);
};

// pdf-lib's removePage/insertPage corrupt the tree's Count entries when every page is moved, so the tree is
// rewritten as one flat node. Inherited attributes are copied onto each page first, since the old intermediate nodes go away.
function setPageTree(doc: PDFDocument, list: PDFPage[]) {
  const rootRef = doc.catalog.get(N("Pages")) as PDFRef;
  const root = doc.catalog.Pages();
  for (const page of list)
    for (const key of PDFPageLeaf.InheritableEntries) {
      const value = page.node.getInheritableAttribute(N(key));
      if (value && !page.node.get(N(key))) page.node.set(N(key), value);
    }
  for (const key of PDFPageLeaf.InheritableEntries) root.delete(N(key));
  root.set(N("Kids"), doc.context.obj(list.map((p) => p.ref)));
  root.set(N("Count"), PDFNumber.of(list.length));
  for (const page of list) page.node.set(N("Parent"), rootRef);
  // private in pdf-lib: the page cache must be rebuilt from the new tree
  const internals = doc as unknown as { pageCache: { invalidate(): void }; pageMap: Map<unknown, PDFPage> };
  for (const page of list) internals.pageMap.set(page.node, page);
  internals.pageCache.invalidate();
}

// A second, independent page object for a page used twice: its own Contents array, so drawing on one leaves the other alone.
function clonePage(doc: PDFDocument, page: PDFPage): PDFPage {
  const node = page.node.clone(doc.context);
  const contents = node.get(N("Contents"));
  if (contents instanceof PDFArray) node.set(N("Contents"), doc.context.obj(contents.asArray()));
  node.delete(N("Annots")); // form widgets belong to one page only
  return PDFPage.of(node, doc.context.register(node), doc);
}

// The resource names a page or form uses, or null when its content cannot be read. Forms and Type 3 fonts without resources
// of their own borrow the caller's, so their names count as the caller's.
function usedNames(doc: PDFDocument, content: PDFObject | undefined, resources: PDFDict): Set<PDFName> | null {
  const names = new Set<PDFName>();
  const seen = new Set<PDFObject>();
  const read = (o: PDFObject | undefined): void => {
    const s = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (!s || seen.has(s)) return;
    seen.add(s);
    if (s instanceof PDFArray) return s.asArray().forEach(read);
    if (!(s instanceof PDFStream)) return;
    const bytes = s instanceof PDFRawStream ? decodePDFRawStream(s).decode() : (s as PDFContentStream).getUnencodedContents();
    // In chunks: one call with every byte as an argument overflows the stack.
    let text = "";
    for (let i = 0; i < bytes.length; i += 8192) text += String.fromCharCode(...bytes.subarray(i, i + 8192));
    for (const [, name] of text.matchAll(/\/([^\s()<>[\]{}/%]+)/g)) names.add(N(name));
  };
  try {
    read(content);
    for (let size = -1; size !== seen.size; ) {
      size = seen.size;
      for (const kind of ["XObject", "Font", "ExtGState"]) {
        const dict = resources.lookup(N(kind));
        for (const name of dict instanceof PDFDict ? dict.keys() : []) {
          let o = names.has(name) ? (dict as PDFDict).lookup(name) : undefined;
          if (kind === "ExtGState" && o instanceof PDFDict) o = o.lookup(N("SMask")) instanceof PDFDict ? (o.lookup(N("SMask")) as PDFDict).lookup(N("G")) : undefined;
          if (o instanceof PDFStream && o.dict.get(N("Subtype")) === N("Form") && !o.dict.has(N("Resources"))) read(o);
          const glyphs = o instanceof PDFDict && !o.has(N("Resources")) ? o.lookup(N("CharProcs")) : undefined;
          if (glyphs instanceof PDFDict) glyphs.values().forEach(read);
        }
      }
    }
    return names;
  } catch {
    return null;
  }
}

// Every object that `roots` need to be shown. It stops at other pages, the document's own structures and the accessibility tree, goes from a field up to its
// group but not down to the other fields. With `unused` it follows only the resources in use and lists the others there.
function reach(doc: PDFDocument, roots: (PDFObject | undefined)[], unused?: PDFObject[]) {
  const start = new Set(roots);
  const skeleton = new Set<PDFObject>(doc.catalog.values()); // page tree, form, outline...: never part of a page
  const seen = new Set<PDFObject>();
  const lists: PDFObject[] = []; // resource lists read only in part: needed, but another page may still have to read them
  const stack = roots.map((o) => ({ o, up: false }));
  while (stack.length) {
    const { o: value, up } = stack.pop()!;
    if (!value || seen.has(value)) continue;
    if (value instanceof PDFRef) {
      const o = doc.context.lookup(value);
      if (o instanceof PDFPageLeaf && !start.has(value)) continue;
      if (o === doc.catalog || (skeleton.has(value) && !start.has(value)) || (o instanceof PDFDict && o.get(N("Type")) === N("StructElem"))) continue;
      if (up && o instanceof PDFStream) continue; // seen in damaged files: a widget whose Parent is a picture
      seen.add(value);
      stack.push({ o, up });
      continue;
    }
    seen.add(value);
    if (value instanceof PDFArray) stack.push(...value.asArray().map((o) => ({ o, up: false })));
    const dict = value instanceof PDFStream ? value.dict : value;
    if (!(dict instanceof PDFDict)) continue;
    for (const [key, o] of dict.entries()) {
      const name = key.decodeText();
      if (name === "SD" || (up && name === "Kids") || (name === "Parent" && dict instanceof PDFPageLeaf)) continue;
      // Only pages and streams have a content to tell which resources are in use; a Type 3 font needs all of its own.
      const res = unused && name === "Resources" && (value instanceof PDFStream || dict instanceof PDFPageLeaf) ? dict.lookup(key) : undefined;
      const names = res instanceof PDFDict ? usedNames(doc, value instanceof PDFStream ? value : dict.get(N("Contents")), res) : null;
      if (!unused || !(res instanceof PDFDict) || !names) {
        stack.push({ o, up: name === "Parent" });
        continue;
      }
      lists.push(o);
      for (const [kind, group] of res.entries()) {
        lists.push(group);
        const entries = res.lookup(kind);
        // Default colour spaces apply without being named.
        if (!(entries instanceof PDFDict) || kind === N("ColorSpace")) stack.push({ o: group, up: false });
        else for (const [k, v] of entries.entries()) names.has(k) ? stack.push({ o: v, up: false }) : unused.push(v);
      }
    }
  }
  for (const o of lists) seen.add(o);
  return seen;
}

// The page each named destination opens, by name. Names of removed pages, often a heading, are deleted along the way.
function namedPages(doc: PDFDocument, keep: Set<string>): Map<string, string> {
  const pages = new Map<string, string>();
  const stays = (name: string, value: PDFObject | undefined) => {
    const page = destPage(value);
    if (page) pages.set(name, page);
    return !page || keep.has(page);
  };
  const old = doc.catalog.lookup(N("Dests"));
  if (old instanceof PDFDict) for (const k of old.keys()) if (!stays(k.decodeText(), old.lookup(k))) old.delete(k);
  // Returns the first and last name left under a node of the tree, null when none is.
  const walk = (node: PDFObject | undefined): [PDFObject, PDFObject] | null => {
    if (!(node instanceof PDFDict)) return null;
    const [names, kids] = [node.lookup(N("Names")), node.lookup(N("Kids"))];
    const left: PDFObject[] = [];
    if (names instanceof PDFArray) {
      const pairs: PDFObject[] = [];
      for (let i = 0; i + 1 < names.size(); i += 2) if (stays(textOf(names.lookup(i)), names.lookup(i + 1))) pairs.push(names.get(i), names.get(i + 1)), left.push(names.get(i));
      node.set(N("Names"), doc.context.obj(pairs));
    }
    if (kids instanceof PDFArray)
      node.set(N("Kids"), doc.context.obj(kids.asArray().filter((k) => {
        const limits = walk(k instanceof PDFRef ? doc.context.lookup(k) : k);
        if (limits) left.push(...limits);
        return limits;
      })));
    if (!left.length) return null;
    const limits: [PDFObject, PDFObject] = [left[0], left[left.length - 1]];
    if (node.has(N("Limits"))) node.set(N("Limits"), doc.context.obj(limits));
    return limits;
  };
  walk(doc.catalog.lookupMaybe(N("Names"), PDFDict)?.lookup(N("Dests")));
  return pages;
}

const textOf = (o: PDFObject | undefined) => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : "");
// The tag of the page an explicit destination opens; named destinations may wrap it in a dictionary.
function destPage(dest: PDFObject | undefined): string | undefined {
  const page = (dest instanceof PDFDict ? dest.lookupMaybe(N("D"), PDFArray) : dest instanceof PDFArray ? dest : undefined)?.get(0);
  return page instanceof PDFRef ? page.tag : undefined;
}

// Bookmarks of removed pages go and their children move up. Those of blacked out pages (tag → position in the saved file)
// open the new page and lose the title, which usually repeats a heading.
function pruneOutline(doc: PDFDocument, kept: PDFPage[], blacked: Map<string, number>) {
  const keep = new Set(kept.map((p) => p.ref.tag));
  const named = namedPages(doc, keep);
  const root = doc.catalog.lookup(N("Outlines"));
  if (!(root instanceof PDFDict)) return;
  const at = (ref: PDFObject | undefined) => doc.context.lookup(ref) as PDFDict;
  const seen = new Set<PDFObject>();
  const link = (parent: PDFDict, ref: PDFObject, kids: PDFRef[]) => {
    const open = parent === root || (parent.lookupMaybe(N("Count"), PDFNumber)?.asNumber() ?? 0) > 0;
    kids.forEach((kid, i) => {
      at(kid).set(N("Parent"), ref);
      for (const [key, near] of [["Prev", kids[i - 1]], ["Next", kids[i + 1]]] as const) near ? at(kid).set(N(key), near) : at(kid).delete(N(key));
    });
    for (const key of ["First", "Last", "Count"]) parent.delete(N(key));
    if (!kids.length) return;
    const shown = kids.reduce((n, k) => n + 1 + Math.max(0, at(k).lookupMaybe(N("Count"), PDFNumber)?.asNumber() ?? 0), 0);
    parent.set(N("First"), kids[0]);
    parent.set(N("Last"), kids[kids.length - 1]);
    parent.set(N("Count"), PDFNumber.of(open ? shown : -shown));
  };
  const level = (parent: PDFDict): PDFRef[] => {
    const out: PDFRef[] = [];
    for (let ref = parent.get(N("First")); ref instanceof PDFRef && !seen.has(ref); ) {
      seen.add(ref);
      const item: PDFObject | undefined = doc.context.lookup(ref);
      if (!(item instanceof PDFDict)) break;
      const next = item.get(N("Next"));
      const kids = level(item);
      const action = item.lookup(N("A"));
      const dest = item.lookup(N("Dest")) ?? (action instanceof PDFDict && action.get(N("S")) === N("GoTo") ? action.lookup(N("D")) : undefined);
      const page = destPage(dest) ?? named.get(textOf(dest));
      const position = page === undefined ? undefined : blacked.get(page);
      if (position !== undefined) {
        item.set(N("Title"), PDFHexString.fromText(t("Pagina {n}", { n: position + 1 })));
        item.set(N("Dest"), doc.context.obj([kept[position].ref, "Fit"]));
        item.delete(N("A"));
      }
      // A heading that opens nothing goes with the last of its children.
      const goes = page ? position === undefined && !keep.has(page) : !dest && !action && item.has(N("First")) && !kids.length;
      if (goes) out.push(...kids);
      else link(item, ref, kids), out.push(ref);
      ref = next;
    }
    return out;
  };
  const top = level(root);
  if (top.length) link(root, doc.catalog.get(N("Outlines"))!, top);
  else doc.catalog.delete(N("Outlines"));
}

// Lists whose entries can go one by one; in any other array the position counts, so a missing object becomes null.
const LISTS = ["Annots", "B", "CO", "Fields", "K", "Kids", "OCGs", "OFF", "ON", "Order", "Threads"].map((k) => N(k));

// One rule for everything the user removed: whatever only the pages that are not saved use is deleted, wherever it is also
// listed (shared resources, field groups, accessibility tree, layers, articles), and so are the references to it.
// `whole`: every page of every file is in use, so nothing can be left over even though no page is dropped here. A page of an
// added file that is left out never gets here, but what it shares with its neighbours does.
// The dropped pages themselves stay as empty shells, since bookmarks, links and the accessibility tree may point at them.
function stripPages(doc: PDFDocument, kept: PDFPage[], blacked: Map<string, number>, whole: boolean) {
  const ctx = doc.context;
  const keep = new Set(kept.map((p) => p.ref.tag));
  const objects = ctx.enumerateIndirectObjects();
  const dropped = new Map(objects.flatMap(([ref, o]) => (o instanceof PDFPageLeaf && !keep.has(ref.tag) ? [[ref.tag, o] as const] : [])));
  if (!dropped.size && whole) return;
  pruneOutline(doc, kept, blacked);

  const { catalog } = doc;
  const byPage = ["Pages", "StructTreeRoot", "Outlines", "Threads", "OCProperties", "Dests", "AcroForm", "Names"].map((k) => N(k));
  const names = (catalog.lookupMaybe(N("Names"), PDFDict)?.entries() ?? []).flatMap(([k, v]) => (k === N("Dests") ? [] : [v]));
  const unused: PDFObject[] = [];
  const shared = reach(doc, [...catalog.entries().flatMap(([k, v]) => (byPage.includes(k) ? [] : [v])), catalog.AcroForm()?.get(N("DR")), ...names]);
  const needed = reach(doc, kept.map((p) => p.ref), unused);
  // A widget no saved page shows belongs to a removed one, even when it does not say which.
  const widgets = objects.flatMap(([ref, o]) => {
    if (!(o instanceof PDFDict) || o.get(N("Subtype")) !== N("Widget") || needed.has(ref)) return [];
    const page = o.get(N("P"));
    return page instanceof PDFRef && keep.has(page.tag) ? [] : [ref];
  });
  const gone = new Set<PDFObject>();
  for (const o of reach(doc, [...unused, ...widgets, ...objects.flatMap(([ref]) => (dropped.has(ref.tag) ? [ref] : []))]))
    if (o instanceof PDFRef && !dropped.has(o.tag) && !needed.has(o) && !shared.has(o)) gone.add(o);

  const seen = new Set<PDFDict>();
  // Whether any of the element's content is on a dropped page; its texts are deleted when it is.
  const scrub = (node: unknown, page?: string): boolean => {
    const o = node instanceof PDFRef ? ctx.lookup(node) : node;
    if (o instanceof PDFArray) return o.asArray().map((k) => scrub(k, page)).includes(true);
    if (!(o instanceof PDFDict)) return !page || dropped.has(page);
    if (seen.has(o)) return false;
    seen.add(o);
    const pg = o.get(N("Pg"));
    const own = pg instanceof PDFRef ? pg.tag : page;
    const hit = o.has(N("K")) ? scrub(o.get(N("K")), own) : !own || dropped.has(own);
    if (hit) for (const key of ["ActualText", "Alt", "E", "T", "A", "AF"]) o.delete(N(key));
    return hit;
  };
  scrub(catalog.get(N("StructTreeRoot")));

  for (const node of dropped.values()) for (const key of node.keys()) if (!["Type", "Parent", "MediaBox"].includes(key.decodeText())) node.delete(key);
  for (const ref of gone) ctx.delete(ref as PDFRef);
  const forget = (o: PDFObject, list = false) => {
    if (o instanceof PDFArray)
      for (let i = o.size() - 1; i >= 0; i--) {
        if (!gone.has(o.get(i))) forget(o.get(i), list);
        else if (list) o.remove(i);
        else o.set(i, PDFNull);
      }
    const dict = o instanceof PDFStream ? o.dict : o;
    if (dict instanceof PDFDict) for (const [k, v] of dict.entries()) gone.has(v) ? dict.delete(k) : forget(v, LISTS.includes(k));
  };
  for (const [, o] of ctx.enumerateIndirectObjects()) forget(o);
}

// pdf-lib writes every object it ever loaded, reachable or not; keep only what the trailer still reaches.
function dropUnreachable(doc: PDFDocument) {
  const ctx = doc.context;
  const seen = new Set<string>();
  const stack: unknown[] = [ctx.trailerInfo.Root, ctx.trailerInfo.Info, ctx.trailerInfo.Encrypt];
  while (stack.length) {
    const o = stack.pop();
    if (o instanceof PDFRef) {
      if (seen.has(o.tag)) continue;
      seen.add(o.tag);
      stack.push(ctx.lookup(o));
    } else if (o instanceof PDFDict) stack.push(...o.values());
    else if (o instanceof PDFArray) stack.push(...o.asArray());
    else if (o instanceof PDFStream) stack.push(o.dict);
  }
  for (const [ref] of ctx.enumerateIndirectObjects()) if (!seen.has(ref.tag)) ctx.delete(ref);
}

// Metadata, scripts, attachments and private application data that travel unseen with a PDF.
function sanitize(doc: PDFDocument) {
  for (const key of ["OpenAction", "Names"]) doc.catalog.delete(N(key));
  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  if (info instanceof PDFDict) for (const key of info.keys()) info.delete(key);
  const value = (o: PDFObject) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const isScript = (o: PDFObject | undefined) => o instanceof PDFDict && o.get(N("S")) === N("JavaScript");
  const hidden = ["AA", "AF", "EF", "JS", "Metadata", "PieceInfo"].map((k) => N(k));
  // They can hang from any object: pages, fields, annotations, pictures, a chain of actions.
  const clean = (o: PDFObject) => {
    if (o instanceof PDFArray) for (let i = o.size() - 1; i >= 0; i--) isScript(value(o.get(i))) ? o.remove(i) : clean(o.get(i));
    const dict = o instanceof PDFStream ? o.dict : o;
    if (!(dict instanceof PDFDict)) return;
    for (const [k, v] of dict.entries()) {
      const target = value(v);
      // A font may happen to be called "AA" in a page's resources.
      const font = target instanceof PDFDict && target.get(N("Type")) === N("Font");
      if ((hidden.includes(k) && !font) || isScript(target)) dict.delete(k);
      else clean(v);
    }
  };
  for (const [, o] of doc.context.enumerateIndirectObjects()) clean(o);
  for (const page of doc.getPages()) {
    const annots = page.node.Annots();
    for (let i = (annots?.size() ?? 0) - 1; i >= 0; i--) {
      const a = annots!.lookup(i);
      if (!(a instanceof PDFDict)) continue;
      const kind = a.get(N("Subtype"));
      if (kind === N("FileAttachment")) annots!.remove(i);
      else if (kind !== N("Widget")) a.delete(N("T")); // who wrote the comment; on a field it is the field's name
    }
  }
}

// The bookmark panel trims what it shows, and readers leave control characters out.
const plainTitle = (s: string) => s.replace(/[\0-\x1f]/g, "").trim();
function outlineTitles(doc: PDFDocument): Set<string> {
  const isItem = (o: PDFObject): o is PDFDict => o instanceof PDFDict && o.has(N("Title")) && o.has(N("Parent"));
  return new Set(doc.context.enumerateIndirectObjects().flatMap(([, o]) => (isItem(o) ? [plainTitle(textOf(o.lookup(N("Title"))))] : [])));
}

function writeOutline(doc: PDFDocument, entries: { title: string; page: PDFPage }[]) {
  doc.catalog.delete(N("Outlines"));
  if (!entries.length) return;
  const ctx = doc.context;
  const rootRef = ctx.nextRef();
  const refs = entries.map(() => ctx.nextRef());
  entries.forEach((e, i) => {
    const item: Record<string, unknown> = { Title: PDFHexString.fromText(e.title), Parent: rootRef, Dest: [e.page.ref, N("Fit")] };
    if (i > 0) item.Prev = refs[i - 1];
    if (i < refs.length - 1) item.Next = refs[i + 1];
    ctx.assign(refs[i], ctx.obj(item as never));
  });
  ctx.assign(rootRef, ctx.obj({ Type: "Outlines", First: refs[0], Last: refs[refs.length - 1], Count: refs.length }));
  doc.catalog.set(N("Outlines"), rootRef);
}

// Re-lay pages onto A4 sheets: one per sheet scaled to fit, or 2 / 4 per sheet. Returns the new pages.
async function relayout(doc: PDFDocument, pages: PDFPage[], layout: Exclude<Layout, "original">): Promise<PDFPage[]> {
  const A4: [number, number] = [595.28, 841.89];
  const per = layout === "2up" ? 2 : layout === "4up" ? 4 : 1;
  const boxes = pages.map((p) => {
    const b = p.getCropBox();
    return { left: b.x, bottom: b.y, right: b.x + b.width, top: b.y + b.height };
  });
  const embedded = await doc.embedPages(pages, boxes);
  const out: PDFPage[] = [];
  for (let i = 0; i < pages.length; i += per) {
    const group = pages.slice(i, i + per);
    const rot = (p: PDFPage) => ((p.getRotation().angle % 360) + 360) % 360;
    // A single page keeps its own orientation; 2-up runs landscape side by side, 4-up portrait in a 2×2 grid.
    const landscape = per === 2 || (per === 1 && (() => { const e = embedded[i]; const r = rot(group[0]); return (r % 180 ? e.height : e.width) > (r % 180 ? e.width : e.height); })());
    const [W, H] = landscape ? [A4[1], A4[0]] : A4;
    const cols = per === 1 ? 1 : 2;
    const rows = per === 4 ? 2 : 1;
    const sheet = PDFPage.create(doc);
    sheet.setSize(W, H);
    const margin = per === 1 ? 0 : 18;
    const [cw, ch] = [(W - margin * (cols + 1)) / cols, (H - margin * (rows + 1)) / rows];
    group.forEach((p, k) => {
      const e = embedded[i + k];
      const r = rot(p);
      const [dw, dh] = r % 180 ? [e.height, e.width] : [e.width, e.height];
      const s = Math.min(cw / dw, ch / dh);
      const [col, row] = [k % cols, Math.floor(k / cols)];
      // Bottom-left of the displayed page inside its cell, centred.
      const bx = margin + col * (cw + margin) + (cw - dw * s) / 2;
      const by = H - (margin + row * (ch + margin)) - ch + (ch - dh * s) / 2;
      // The XObject is unrotated; turn it clockwise like /Rotate would, pivoting on the corner that lands bottom-left.
      const anchor: Record<number, [number, number]> = { 0: [bx, by], 90: [bx, by + e.width * s], 180: [bx + e.width * s, by + e.height * s], 270: [bx + e.height * s, by] };
      const [x, y] = anchor[r];
      sheet.drawPage(e, { x, y, xScale: s, yScale: s, rotate: degrees(-r) });
    });
    out.push(sheet);
  }
  await doc.flush(); // embed now, while the source pages still have their content
  return out;
}

const load = (s: Source) => PDFDocument.load(s.bytes, { password: s.password ?? "" });

function drawOcr(page: PDFPage, words: Work["ocr"][string], font: PDFFont, toPdf: (x: number, y: number) => [number, number], rotate: ReturnType<typeof degrees>) {
  for (const w of words) {
    // Helvetica's WinAnsi set: replace anything it cannot encode instead of failing the whole save.
    const text = [...w.text].map((ch) => { try { font.encodeText(ch); return ch; } catch { return "?"; } }).join("");
    if (!text.trim()) continue;
    const unit = font.widthOfTextAtSize(text, 1);
    const size = Math.max(1, Math.min(w.h, unit ? w.w / unit : w.h));
    const [x, y] = toPdf(w.x, w.y + w.h * 0.8);
    page.drawText(text, { x, y, size, font, opacity: 0, rotate });
  }
}

export async function exportPdf(sources: Source[], work: Pick<Work, "pages" | "items" | "edits" | "bookmarks" | "attachments" | "ocr">, opts: Partial<ExportOptions> = {}): Promise<Uint8Array> {
  const { pages, items, edits } = work;
  const [base] = sources;
  const doc = await load(base);
  const onPages = (it: Item) => pages.some((p) => p.id === it.page);
  const hasRedactions = items.some((i) => i.kind === "rect" && i.style === "redact" && onPages(i));
  const layout = opts.layout ?? "original";
  const flattenAll = !!opts.flatten || hasRedactions || layout !== "original";

  const form = doc.getForm();
  for (const [name, value] of Object.entries(edits)) {
    const f = form.getFieldMaybe(name);
    if (f instanceof PDFTextField) f.setText(String(value));
    else if (f instanceof PDFCheckBox) value ? f.check() : f.uncheck();
    else if (f instanceof PDFRadioGroup) value ? f.select(String(value)) : f.clear();
    else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
      // Write the export value directly: select() takes display labels and turns unknown values into free text.
      f.acroField.setValues(value ? [PDFHexString.fromText(String(value))] : []);
      form.markFieldAsDirty(f.ref);
    }
  }
  // Rasterised or re-laid pages lose their widgets, so bake form values into the content first.
  if (flattenAll) form.flatten();

  // Rebuild the page list in the order of `pages`, copying pages from other sources into the base.
  const own = doc.getPages();
  const copied = new Map<string, PDFPage>(); // PageRef id → page copied from another source
  for (const src of sources.slice(1)) {
    const refs = pages.filter((p) => p.source === src.id);
    if (!refs.length) continue;
    const other = await load(src);
    if (flattenAll) other.getForm().flatten();
    // One copyPages call per source, so fonts and images shared between its pages are copied once.
    const copies = await doc.copyPages(other, refs.map((r) => r.index));
    refs.forEach((r, i) => copied.set(r.id, copies[i]));
  }
  // Clone every repeat of a page before any of them is rotated or cropped, so each copy starts from the original.
  const used = new Set<PDFPage>();
  const objects = pages.map((ref) => {
    const page = ref.source === base.id ? own[ref.index] : copied.get(ref.id)!;
    if (!used.has(page)) return used.add(page), page;
    return clonePage(doc, page);
  });
  const placed = new Map<string, { page: PDFPage; proxy: PDFPageProxy }>();
  for (const [i, ref] of pages.entries()) {
    const page = objects[i];
    page.setRotation(degrees((page.getRotation().angle + ref.rotation) % 360));
    const proxy = pageProxy(sources, ref);
    const c = cropOf(ref);
    if (c.top || c.right || c.bottom || c.left) {
      const vp = viewportOf(proxy, ref, 1);
      const [x1, y1] = vp.convertToPdfPoint(c.left, c.top) as [number, number];
      const [x2, y2] = vp.convertToPdfPoint(vp.width - c.right, vp.height - c.bottom) as [number, number];
      page.setCropBox(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
    }
    placed.set(ref.id, { page, proxy });
  }
  let final = pages.map((ref) => placed.get(ref.id)!.page);
  setPageTree(doc, final);

  const font = await doc.embedFont(StandardFonts.Helvetica);
  const images = new Map<string, Awaited<ReturnType<typeof doc.embedPng>>>();
  const fieldNames = new Set(form.getFields().map((f) => f.getName()));
  for (const it of items) {
    const target = placed.get(it.page);
    if (!target) continue;
    const ref = pages.find((p) => p.id === it.page)!;
    const vp = viewportOf(target.proxy, ref, 1);
    const toPdf = (x: number, y: number) => vp.convertToPdfPoint(x, y) as [number, number];
    // pdf-lib rotates counter-clockwise; /Rotate turns the page clockwise, so this keeps content upright on screen.
    const rotate = degrees((it.rotate ?? 0) + vp.rotation);
    const { page } = target;
    // Shapes are drawn from their bottom-left corner, text from each line's baseline start, paths from their top-left.
    const at = (ox: number, oy: number) => toPdf(...rotatedPoint(it, ox, oy));

    if (it.kind === "text") {
      const { ascent, descent } = textMetrics(it.size);
      const lineBox = it.size * LINE_HEIGHT;
      it.text.split("\n").forEach((line, i) => {
        const [x, y] = at(0, (lineBox - ascent - descent) / 2 + ascent + i * lineBox);
        page.drawText(line, { x, y, size: it.size, font, color: hexToRgb(it.color), opacity: it.opacity ?? 1, rotate });
      });
    } else if (it.kind === "image") {
      if (!images.has(it.src)) images.set(it.src, await doc.embedPng(it.src));
      const [x, y] = at(0, it.h);
      page.drawImage(images.get(it.src)!, { x, y, width: it.w, height: it.h, rotate });
    } else if (it.kind === "rect") {
      const s = RECT_STYLES[it.style];
      const [x, y] = at(0, it.h);
      page.drawRectangle({ x, y, width: it.w, height: it.h, color: hexToRgb(s.color), opacity: s.opacity, blendMode: s.multiply ? BlendMode.Multiply : undefined, rotate });
    } else if (it.kind === "shape") {
      const scale = it.shape === "ink" ? it.w / (it.vw ?? it.w) : 1;
      const [x, y] = at(0, 0);
      page.drawSvgPath(shapePath(it), { x, y, scale, rotate, borderColor: hexToRgb(it.color), borderWidth: it.width, borderLineCap: 1 });
    } else if (it.kind === "note") {
      const [ax, ay] = toPdf(it.x, it.y);
      const [bx, by] = toPdf(it.x + NOTE_SIZE, it.y + NOTE_SIZE);
      const annot = doc.context.obj({
        Type: "Annot",
        Subtype: "Text",
        Rect: [Math.min(ax, bx), Math.min(ay, by), Math.max(ax, bx), Math.max(ay, by)],
        Contents: PDFHexString.fromText(it.text),
        Name: "Comment",
        C: [1, 0.82, 0.2],
        F: 4,
        M: PDFHexString.fromText(new Date().toISOString()),
      });
      page.node.addAnnot(doc.context.register(annot));
    } else if (it.kind === "field") {
      let name = it.name.trim() || "campo";
      for (let n = 2; fieldNames.has(name); n++) name = `${it.name}_${n}`;
      fieldNames.add(name);
      // Fields stay upright on screen: their PDF rect spans the displayed box, whatever the page rotation.
      const [ax, ay] = toPdf(it.x, it.y);
      const [bx, by] = toPdf(it.x + it.w, it.y + it.h);
      const box = { x: Math.min(ax, bx), y: Math.min(ay, by), width: Math.abs(bx - ax), height: Math.abs(by - ay), borderColor: rgb(0.6, 0.6, 0.6), borderWidth: 0.5 };
      if (it.field === "checkbox") form.createCheckBox(name).addToPage(page, box);
      else form.createTextField(name).addToPage(page, { ...box, font });
    }
  }

  for (const ref of pages) {
    const words = work.ocr[ref.id];
    const target = placed.get(ref.id);
    if (!words?.length || !target) continue;
    const vp = viewportOf(target.proxy, ref, 1);
    drawOcr(target.page, words, font, (x, y) => vp.convertToPdfPoint(x, y) as [number, number], degrees(vp.rotation));
  }

  // A black box alone leaves the text underneath copyable: redacted pages are replaced by an image of themselves.
  const blacked = new Map<string, number>(); // the page a blacked out one replaces → its position
  if (hasRedactions) {
    const snapshot = await getDocument({ data: await doc.save() }).promise;
    for (const [i, ref] of pages.entries()) {
      const boxes = items.filter((it) => it.page === ref.id && it.kind === "rect" && it.style === "redact") as Extract<Item, { kind: "rect" }>[];
      if (!boxes.length) continue;
      const vp = viewportOf(placed.get(ref.id)!.proxy, ref, 1);
      // Half a point wider than the box, so no comment shows through its blurred edge.
      const corners = (b: (typeof boxes)[number]) => [[-0.5, -0.5], [b.w + 0.5, -0.5], [b.w + 0.5, b.h + 0.5], [-0.5, b.h + 0.5]].map(([x, y]) => vp.convertToPdfPoint(...rotatedPoint(b, x, y)) as [number, number]);
      const p = await snapshot.getPage(i + 1);
      const { width, height } = p.getViewport({ scale: 1 });
      const img = await doc.embedPng(await pageToPng(p, 2, boxes.map(corners)));
      blacked.set(final[i].ref.tag, i);
      final[i] = PDFPage.create(doc);
      final[i].setSize(width, height);
      final[i].drawImage(img, { x: 0, y: 0, width, height });
    }
    await snapshot.loadingTask.destroy();
    setPageTree(doc, final);
  }

  if (work.bookmarks) {
    const index = new Map(pages.map((p, i) => [p.id, i]));
    const own = blacked.size ? outlineTitles(doc) : new Set<string>();
    const black = new Set(blacked.values());
    const entries = work.bookmarks.flatMap((b: Bookmark) => {
      const i = index.get(b.page);
      // On a blacked out page only a title the user typed stays.
      return i === undefined ? [] : [{ title: black.has(i) && own.has(plainTitle(b.title)) ? t("Pagina {n}", { n: i + 1 }) : b.title, page: final[i] }];
    });
    writeOutline(doc, entries);
  }

  if (layout !== "original") {
    const sheets = await relayout(doc, final, layout);
    final = sheets;
    setPageTree(doc, final);
    doc.catalog.delete(N("Outlines")); // its destinations pointed at the pages that were just re-laid
  }

  // Base pages that were deleted, left out of an extract/split, or replaced must not ship.
  const inUse = new Set(pages.map((p) => `${p.source} ${p.index}`));
  stripPages(doc, final, blacked, sources.every((s) => s.pages.every((_, i) => inUse.has(`${s.id} ${i}`))));

  if (opts.sanitize) sanitize(doc);
  for (const a of work.attachments) await doc.attach(a.bytes, a.name, { creationDate: new Date(), modificationDate: new Date() });
  if (opts.compress) await compressJpegs(doc, opts.compress);
  if (opts.title) doc.setTitle(opts.title);
  if (opts.author) doc.setAuthor(opts.author);
  await doc.flush();
  dropUnreachable(doc);

  const r = opts.restrict;
  if (opts.password || r) {
    // Always a random owner password: if it equalled the open password, whoever opens the file would be the owner
    // and the restrictions would not apply to anyone.
    const owner = crypto.randomUUID();
    doc.encrypt({
      userPassword: opts.password ?? "",
      ownerPassword: owner,
      permissions: r
        ? { printing: r.print ? "highResolution" : false, copying: r.copy, modifying: r.modify, annotating: r.modify, fillingForms: true, contentAccessibility: true, documentAssembly: r.modify }
        : undefined,
    });
  }
  return doc.save();
}
