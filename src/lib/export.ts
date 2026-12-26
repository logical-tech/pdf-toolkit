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
  defaultTextFieldAppearanceProvider,
  degrees,
  layoutMultilineText,
  rgb,
  type PDFContentStream,
  type PDFFont,
  type PDFForm,
  type PDFObject,
  type PDFWidgetAnnotation,
} from "@cantoo/pdf-lib";
import type { PDFPageProxy } from "pdfjs-dist";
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
import { readPdf } from "@/lib/pdfjs";
import { compressJpegs, pageToPng } from "@/lib/tools";
import { t } from "@/lib/i18n";

const N = PDFName.of;

// What is under a key when it is of the right kind. pdf-lib's typed lookups throw otherwise, and a save must not fail over an odd value.
const dictIn = (d: PDFDict | undefined, key: string) => ((o) => (o instanceof PDFDict ? o : undefined))(d?.lookup(N(key)));
const listIn = (d: PDFDict | undefined, key: string) => ((o) => (o instanceof PDFArray ? o : undefined))(d?.lookup(N(key)));
const countIn = (d: PDFDict) => ((o) => (o instanceof PDFNumber ? o.asNumber() : 0))(d.lookup(N("Count")));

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
          if (kind === "ExtGState" && o instanceof PDFDict) o = dictIn(o, "SMask")?.lookup(N("G"));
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

// Every dictionary in the file, those written inside other objects included.
function allDicts(doc: PDFDocument): PDFDict[] {
  const out: PDFDict[] = [];
  const stack = doc.context.enumerateIndirectObjects().map(([, o]) => o);
  const seen = new Set<PDFObject>(); // in a damaged file, laying pages out may write a dictionary inside itself
  while (stack.length) {
    const o = stack.pop()!;
    if (seen.has(o)) continue;
    if (o instanceof PDFArray || o instanceof PDFDict || o instanceof PDFStream) seen.add(o);
    const dict = o instanceof PDFStream ? o.dict : o;
    if (dict instanceof PDFDict) out.push(dict);
    for (const v of o instanceof PDFArray ? o.asArray() : dict instanceof PDFDict ? dict.values() : []) if (!(v instanceof PDFRef)) stack.push(v);
  }
  return out;
}

// What an action acts upon, by kind of action. The page can be shown without it: when it is a removed page's, it goes.
const TARGETS: Record<string, string[] | undefined> = {
  ResetForm: ["Fields"], SubmitForm: ["Fields"], Hide: ["T"], SetOCGState: ["State"], Thread: ["D", "B"],
  Rendition: ["AN"], Movie: ["Annotation"], RichMediaExecute: ["TA"], GoTo3DView: ["TA"],
};

// Every object that `roots` need to be shown. It stops at other pages, their annotations (`theirs`), the document's own structures and the accessibility tree,
// goes from a field up to its group but not down to the other fields. With `unused` it follows only the resources in use and lists the others there.
function reach(doc: PDFDocument, roots: (PDFObject | undefined)[], theirs?: Set<PDFObject>, unused?: PDFObject[]) {
  const start = new Set(roots);
  const skeleton = new Set<PDFObject>(doc.catalog.values()); // page tree, form, outline...: never part of a page
  const seen = new Set<PDFObject>();
  const lists: PDFObject[] = []; // resource lists read only in part: needed, but another page may still have to read them
  const stack = roots.map((o) => ({ o, up: false }));
  while (stack.length) {
    const { o: value, up } = stack.pop()!;
    if (!value || seen.has(value) || (!up && theirs?.has(value))) continue;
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
    const kind = dict.get(N("S"));
    const targets = kind instanceof PDFName ? TARGETS[kind.decodeText()] : undefined;
    for (const [key, o] of dict.entries()) {
      const name = key.decodeText();
      if (name === "SD" || targets?.includes(name) || (up && (name === "Kids" || name === "DParts")) || (name === "Parent" && dict instanceof PDFPageLeaf)) continue;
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

// The page each named destination opens, by name; empty when it does not say. Names of removed pages, often a heading, are deleted along the way.
function namedPages(doc: PDFDocument, keep: Set<string>): Map<string, string> {
  const pages = new Map<string, string>();
  const stays = (name: string, value: PDFObject | undefined) => {
    const page = destPage(value);
    pages.set(name, page ?? "");
    return !page || keep.has(page);
  };
  const old = doc.catalog.lookup(N("Dests"));
  if (old instanceof PDFDict) for (const k of old.keys()) if (!stays(k.decodeText(), old.lookup(k))) old.delete(k);
  const seen = new Set<PDFObject>(); // a damaged tree may contain itself
  // Returns the first and last name left under a node of the tree, null when none is.
  const walk = (node: PDFObject | undefined): [PDFObject, PDFObject] | null => {
    if (!(node instanceof PDFDict) || seen.has(node)) return null;
    seen.add(node);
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
  walk(dictIn(dictIn(doc.catalog, "Names"), "Dests"));
  return pages;
}

const isText = (o: PDFObject | undefined) => o instanceof PDFString || o instanceof PDFHexString;
const textOf = (o: PDFObject | undefined) => (o instanceof PDFString || o instanceof PDFHexString || o instanceof PDFName ? o.decodeText() : "");
// A destination may come wrapped in a dictionary, or as the action that goes there. Other actions open another file: not ours.
function destOf(o: PDFObject | undefined): PDFObject | undefined {
  if (!(o instanceof PDFDict)) return o;
  return !o.has(N("S")) || o.get(N("S")) === N("GoTo") ? o.lookup(N("D")) : undefined;
}
// The tag of the page an explicit destination opens; one that matches no page when it is broken. Some files write a number: unknown.
function destPage(o: PDFObject | undefined): string | undefined {
  const dest = destOf(o);
  if (!(dest instanceof PDFArray) || dest.lookup(0) instanceof PDFNumber) return undefined;
  const page = dest.size() ? dest.get(0) : undefined;
  return page instanceof PDFRef ? page.tag : "none";
}

// The page of an accessibility tag, or of the first one inside it: a bookmark may open a tag instead of a page.
function tagPage(o: PDFObject | undefined): string | undefined {
  for (let i = 0; o instanceof PDFDict && i < 100; i++) {
    const page = o.get(N("Pg"));
    if (page instanceof PDFRef) return page.tag;
    o = listIn(o, "K")?.asArray().length ? listIn(o, "K")!.lookup(0) : o.lookup(N("K"));
  }
}

// Bookmarks of removed pages go and their children move up. Those of blacked out pages (tag → position in the saved file)
// open the new page and lose the title, which usually repeats a heading.
function pruneOutline(doc: PDFDocument, kept: PDFPage[], blacked: Map<string, number>, named: Map<string, string>) {
  const keep = new Set(kept.map((p) => p.ref.tag));
  const root = doc.catalog.lookup(N("Outlines"));
  if (!(root instanceof PDFDict)) return;
  const at = (ref: PDFObject | undefined) => doc.context.lookup(ref) as PDFDict;
  const seen = new Set<PDFObject>();
  const link = (parent: PDFDict, ref: PDFObject, kids: PDFRef[]) => {
    const open = parent === root || countIn(parent) > 0;
    kids.forEach((kid, i) => {
      at(kid).set(N("Parent"), ref);
      for (const [key, near] of [["Prev", kids[i - 1]], ["Next", kids[i + 1]]] as const) near ? at(kid).set(N(key), near) : at(kid).delete(N(key));
    });
    for (const key of ["First", "Last", "Count"]) parent.delete(N(key));
    if (!kids.length) return;
    const shown = kids.reduce((n, k) => n + 1 + Math.max(0, countIn(at(k))), 0);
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
      const dest = destOf(item.lookup(N("Dest"))) ?? (action instanceof PDFDict ? destOf(action) : undefined);
      const page = destPage(dest) ?? named.get(textOf(dest)) ?? tagPage(item.lookup(N("SE"))) ?? tagPage(action instanceof PDFDict && listIn(action, "SD")?.size() ? listIn(action, "SD")!.lookup(0) : undefined);
      const position = page === undefined ? undefined : blacked.get(page);
      if (position !== undefined) {
        item.set(N("Title"), PDFHexString.fromText(t("Pagina {n}", { n: position + 1 })));
        item.set(N("Dest"), doc.context.obj([kept[position].ref, "Fit"]));
        item.delete(N("A"));
        item.delete(N("SE"));
      }
      // One that opens nothing we know of may well be a removed page's: it stays only as a plain heading, or to do something else.
      const other = action instanceof PDFDict && action.get(N("S")) !== N("GoTo");
      const goes = page ? position === undefined && !keep.has(page) : !other && (item.has(N("Dest")) || !!dest || !kids.length);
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
const LISTS = ["Annots", "B", "CO", "DParts", "Fields", "K", "Kids", "Next", "OCGs", "OFF", "ON", "Order", "RBGroups", "State", "T", "Threads"].map((k) => N(k));

// Removes every reference to the objects that are gone.
function forget(doc: PDFDocument, gone: Set<PDFObject>) {
  if (!gone.size) return;
  const seen = new Set<PDFObject>(); // a damaged list may contain itself
  const walk = (o: PDFObject | undefined, list = false) => {
    if (!o || seen.has(o)) return;
    if (o instanceof PDFArray || o instanceof PDFDict || o instanceof PDFStream) seen.add(o);
    if (o instanceof PDFArray)
      for (let i = o.size() - 1; i >= 0; i--) {
        if (!gone.has(o.get(i))) walk(o.get(i), list);
        else if (list) o.remove(i);
        else o.set(i, PDFNull);
      }
    const dict = o instanceof PDFStream ? o.dict : o;
    if (!(dict instanceof PDFDict)) return;
    for (const [k, v] of dict.entries()) {
      if (gone.has(v)) dict.delete(k);
      else if (LISTS.includes(k)) walk(dict.lookup(k) instanceof PDFArray ? dict.lookup(k) : v, true);
      else walk(v);
    }
  };
  // Arrays last: only the dictionary that names a list tells that it is one.
  const objects = doc.context.enumerateIndirectObjects().map(([, o]) => o);
  for (const arrays of [false, true]) for (const o of objects) if (o instanceof PDFArray === arrays) walk(o);
}

// Deletes the texts of the accessibility tags whose content is gone. `lost` tells it for a page, `gone` and `shown` for an annotation.
function scrubTags(doc: PDFDocument, lost: (page?: string) => boolean, gone: Set<PDFObject>, shown: Set<PDFObject>) {
  const root = doc.catalog.get(N("StructTreeRoot"));
  const seen = new Set<PDFObject>();
  // A list rather than a recursion: the tree of a long document can be deeper than the call stack.
  const elements: { dict: PDFDict; up: number; hit: boolean }[] = [];
  const stack: { node: PDFObject | undefined; page?: string; up: number }[] = [{ node: root, up: -1 }];
  while (stack.length) {
    const { node, page, up } = stack.pop()!;
    const o = node instanceof PDFRef ? doc.context.lookup(node) : node;
    if (o && seen.has(o)) continue;
    if (o instanceof PDFArray) {
      seen.add(o);
      for (const k of o.asArray()) stack.push({ node: k, page, up });
      continue;
    }
    const object = o instanceof PDFDict ? o.get(N("Obj")) : undefined;
    const known = !!object && (gone.has(object) || shown.has(object));
    if (known || !(o instanceof PDFDict)) {
      if (up >= 0 && (known ? gone.has(object!) : lost(page))) elements[up].hit = true;
      continue;
    }
    seen.add(o);
    const pg = o.get(N("Pg"));
    const own = pg instanceof PDFRef ? pg.tag : page;
    const empty = o.lookup(N("K")) === undefined || listIn(o, "K")?.size() === 0;
    elements.push({ dict: o, up, hit: empty && lost(own) });
    if (!empty) stack.push({ node: o.get(N("K")), page: own, up: elements.length - 1 });
  }
  // Children come after their parents: going back, each one tells its own.
  for (let i = elements.length - 1; i >= 0; i--) {
    const { dict, up, hit } = elements[i];
    if (!hit) continue;
    if (up >= 0) elements[up].hit = true;
    for (const key of ["ActualText", "Alt", "E", "Phoneme", "T", "A", "AF"]) dict.delete(N(key));
  }
}

// Links and buttons name what they open or act upon, and a name can tell a lot ("dismissal-smith"). Those that lead to a page
// that is not saved, or to nothing, lose it. Adds to `gone` the actions left with nowhere to go.
function dropTargets(doc: PDFDocument, keep: Set<string>, named: Map<string, string>, gone: Set<PDFObject>) {
  const value = (o: PDFObject | undefined) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const dead = (dest: PDFObject | undefined) => {
    const name = textOf(destOf(dest));
    if (name && !named.has(name)) return true;
    const page = destPage(dest) ?? named.get(name);
    return !!page && !keep.has(page);
  };
  const dicts = allDicts(doc);
  const fields = new Set<string>();
  const fieldName = (field: PDFDict, depth = 0): string => {
    const parent = field.lookup(N("Parent"));
    const above = parent instanceof PDFDict && depth < 50 ? fieldName(parent, depth + 1) : "";
    return [above, textOf(field.lookup(N("T")))].filter(Boolean).join(".");
  };
  for (const [ref, o] of doc.context.enumerateIndirectObjects()) if (!gone.has(ref) && o instanceof PDFDict && (o.has(N("FT")) || o.has(N("Kids")) || o.has(N("Parent")))) fields.add(fieldName(o));
  const unknown = (o: PDFObject | undefined) => isText(o) && !fields.has(textOf(o));
  for (const dict of dicts) {
    for (const key of ["Dest", "OpenAction"]) if (dead(dict.lookup(N(key)))) dict.delete(N(key));
    const hide = dict.get(N("S")) === N("Hide");
    if (hide && unknown(dict.lookup(N("T")))) dict.delete(N("T"));
    const list = listIn(dict, hide ? "T" : "Fields");
    if (list) for (let i = list.size() - 1; i >= 0; i--) if (unknown(value(list.get(i)))) list.remove(i);
  }
  for (const o of pointing(doc, (action) => action.get(N("S")) === N("GoTo") && dead(action))) gone.add(o);
}

// Whatever leads to the dictionaries that pass the test: references to them, or themselves when written in place.
function pointing(doc: PDFDocument, test: (o: PDFDict) => boolean): Set<PDFObject> {
  const out = new Set<PDFObject>();
  const check = (o: PDFObject) => {
    const target = o instanceof PDFRef ? doc.context.lookup(o) : o;
    if (target instanceof PDFDict && test(target)) out.add(o);
    return target;
  };
  for (const dict of allDicts(doc))
    for (const v of dict.values()) {
      const target = check(v);
      if (target instanceof PDFArray) target.asArray().forEach(check);
    }
  return out;
}

// Reset and submit buttons that list the fields they act upon. An empty list means every field, as a list of exceptions already may.
const listsFields = (o: PDFDict) => {
  const flags = o.lookup(N("Flags"));
  return ["ResetForm", "SubmitForm"].some((k) => o.get(N("S")) === N(k)) && !!listIn(o, "Fields")?.size() && !(flags instanceof PDFNumber && flags.asNumber() & 1);
};

// Titles of layer groups with no layer left.
function dropEmptyGroups(doc: PDFDocument) {
  const seen = new Set<PDFArray>(); // a damaged list may contain itself
  const prune = (list: PDFArray | undefined) => {
    if (!list || seen.has(list)) return;
    seen.add(list);
    for (let i = list.size() - 1; i >= 0; i--) {
      const group = list.lookup(i);
      if (!(group instanceof PDFArray)) continue;
      prune(group);
      if (group.asArray().every((o) => !(o instanceof PDFRef || o instanceof PDFArray))) list.remove(i);
    }
  };
  for (const dict of allDicts(doc)) prune(listIn(dict, "Order"));
}

// The file's own description may carry a small picture of its first page.
function dropThumbnail(doc: PDFDocument) {
  const xmp = doc.catalog.lookup(N("Metadata"));
  if (!(xmp instanceof PDFRawStream)) return;
  let text: string | undefined;
  try {
    text = Array.from(decodePDFRawStream(xmp).decode(), (c) => String.fromCharCode(c)).join("");
  } catch {
    // unreadable: it goes as a whole
  }
  const left = text?.replace(/<([\w.-]+:)?Thumbnails\b[^>]*>[^]*?<\/\1Thumbnails\s*>/g, "");
  if (left === text && text && !text.replace(/\0/g, "").includes("Thumbnails")) return;
  if (!left || left.replace(/\0/g, "").includes("Thumbnails")) return void doc.catalog.delete(N("Metadata"));
  doc.catalog.set(N("Metadata"), doc.context.register(doc.context.flateStream(Uint8Array.from(left, (c) => c.charCodeAt(0)), { Type: "Metadata", Subtype: "XML" })));
}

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
  const { catalog } = doc;
  const named = namedPages(doc, keep);
  if (dropped.size) pruneOutline(doc, kept, blacked, named);
  dropThumbnail(doc);
  // Labels go by position: with pages missing they would name the wrong ones, and those of a removed chapter would stay.
  if (dropped.size > blacked.size) catalog.delete(N("PageLabels"));
  // Private data of the program that made the file (Illustrator, InDesign), which may hold a second copy of any page.
  const resources = nameLists(doc);
  for (const dict of allDicts(doc)) if (!resources.has(dict)) dict.delete(N("PieceInfo"));

  const byPage = ["Pages", "StructTreeRoot", "Outlines", "Threads", "OCProperties", "Dests", "AcroForm", "Names", "DPartRoot"].map((k) => N(k));
  const names = (dictIn(catalog, "Names")?.entries() ?? []).flatMap(([k, v]) => (k === N("Dests") ? [] : [v]));
  const shown = new Set(kept.flatMap((p) => listIn(p.node, "Annots")?.asArray() ?? []));
  // A field or comment no saved page shows belongs to a removed one, even when it does not say which.
  const theirs = new Set<PDFObject>([...dropped.values()].flatMap((node) => listIn(node, "Annots")?.asArray() ?? []));
  for (const [ref, o] of objects) {
    if (!(o instanceof PDFDict)) continue;
    const page = o.get(N("P"));
    const tag = page instanceof PDFRef ? page.tag : "";
    const kind = o.get(N("Subtype"));
    const bare = dropped.size && o.has(N("FT")) && !listIn(o, "Kids")?.asArray().some((k) => ctx.lookup(k) instanceof PDFDict); // a field shown nowhere
    if (bare || kind === N("Widget") || (o.has(N("Rect")) && kind && kind !== N("Popup")) ? !keep.has(tag) : o.has(N("Rect")) && dropped.has(tag)) theirs.add(ref);
  }
  for (const ref of shown) theirs.delete(ref);
  const unused: PDFObject[] = [];
  const shared = reach(doc, [...catalog.entries().flatMap(([k, v]) => (byPage.includes(k) ? [] : [v])), dictIn(catalog, "AcroForm")?.get(N("DR")), ...names], theirs);
  const needed = reach(doc, kept.map((p) => p.ref), theirs, unused);
  const gone = new Set<PDFObject>();
  // Damaged files may list the document's own structures among a page's resources or annotations, or have articles and tagged objects that no page tells of.
  const skeleton = new Set<PDFObject>(catalog.values());
  const loose = dropped.size ? [...(listIn(catalog, "Threads")?.asArray() ?? []), ...allDicts(doc).flatMap((o) => (o.get(N("Type")) === N("OBJR") ? [o.get(N("Obj"))] : []))] : [];
  for (const o of reach(doc, [...unused, ...loose, ...theirs, ...objects.flatMap(([ref]) => (dropped.has(ref.tag) ? [ref] : []))].filter((o) => !o || !skeleton.has(o))))
    if (o instanceof PDFRef && !dropped.has(o.tag) && !needed.has(o) && !shared.has(o)) gone.add(o);

  if (dropped.size) scrubTags(doc, (page) => !page || dropped.has(page), gone, shown);
  for (const node of dropped.values()) {
    for (const key of node.keys()) if (!["Type", "MediaBox"].includes(key.decodeText())) node.delete(key);
    node.set(N("Parent"), catalog.get(N("Pages"))!); // the branch it hung from may have resources of its own
  }
  const isGroup = (o: PDFDict) => o.has(N("T")) && !!listIn(o, "Kids")?.size();
  const before = new Set(allDicts(doc).filter((o) => listsFields(o) || isGroup(o)));
  dropTargets(doc, keep, named, gone);
  for (const o of gone) if (o instanceof PDFRef) ctx.delete(o);
  forget(doc, gone);
  // A group left without fields goes, and so does a button left with none of its own: it would act upon all of them.
  for (let empty = gone; empty.size; forget(doc, empty)) empty = pointing(doc, (o) => before.has(o) && !listsFields(o) && !isGroup(o));
  dropEmptyGroups(doc);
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

// pdf-lib cannot save a field that has a look but not the normal one, as a damaged file may end up having.
function mendLooks(doc: PDFDocument) {
  for (const dict of allDicts(doc)) {
    const look = dictIn(dict, "AP");
    const normal = look?.lookup(N("N"));
    if (look && !(normal instanceof PDFDict || normal instanceof PDFStream)) look.set(N("N"), doc.context.obj({}));
  }
}

// Dictionaries whose keys are names somebody chose, not words of the format: a picture may well be called "AA".
function nameLists(doc: PDFDocument): Set<PDFDict> {
  const out = new Set<PDFDict>();
  const add = (o: PDFObject | undefined) => o instanceof PDFDict && out.add(o);
  for (const dict of allDicts(doc)) {
    for (const key of ["Resources", "DR", "AP"]) {
      const lists = dict.lookup(N(key));
      if (lists instanceof PDFDict) for (const k of lists.keys()) add(lists.lookup(k));
    }
    for (const key of ["CharProcs", "Dests", "ClassMap", "RoleMap", "Colorants"]) add(dict.lookup(N(key)));
  }
  return out;
}

// A JPEG without EXIF, XMP, IPTC, comments, thumbnails and whatever follows the picture. The picture data is copied as it is, with
// the segments that decide its colours: JFIF, the ICC profile and Adobe's.
function bareJpeg(bytes: Uint8Array): Uint8Array {
  const first = bytes.findIndex((b, i) => b === 0xff && bytes[i + 1] === 0xd8); // readers skip stray bytes before the picture
  if (first < 0) return bytes;
  const kept: Uint8Array[] = [];
  const starts = (at: number, tag: string) => [...tag].every((c, i) => bytes[at + i] === c.charCodeAt(0));
  let from = first;
  let end = bytes.length;
  for (let i = first + 2; i + 3 < bytes.length || bytes[i + 1] === 0xd9; ) {
    const marker = bytes[i + 1];
    // Picture data, padding, and the markers that stand alone.
    if (bytes[i] !== 0xff || marker <= 0x01 || marker === 0xff || (marker >= 0xd0 && marker <= 0xd8)) {
      i++;
      continue;
    }
    if (marker === 0xd9) {
      end = i + 2;
      break;
    }
    const next = i + 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
    if (next > bytes.length) break; // damaged: the rest stays as it is
    const needed = (marker === 0xe0 && starts(i + 4, "JFIF")) || (marker === 0xe2 && starts(i + 4, "ICC_PROFILE")) || (marker === 0xee && starts(i + 4, "Adobe"));
    if (marker === 0xfe || (marker >= 0xe0 && marker <= 0xef && !needed)) {
      kept.push(bytes.subarray(from, i));
      from = next;
    }
    i = next;
  }
  kept.push(bytes.subarray(from, end));
  const out = new Uint8Array(kept.reduce((n, k) => n + k.length, 0));
  kept.reduce((at, k) => (out.set(k, at), at + k.length), 0);
  return out;
}

function cleanJpegs(doc: PDFDocument) {
  const [filter, parms, dct] = ["Filter", "DecodeParms", "DCTDecode"].map((k) => N(k));
  for (const [ref, obj] of doc.context.enumerateIndirectObjects()) {
    if (!(obj instanceof PDFRawStream)) continue;
    const filters = obj.dict.lookup(filter);
    const list = filters instanceof PDFArray ? filters.asArray() : [filters];
    if (list[list.length - 1] !== dct) continue;
    const dict = obj.dict.clone(doc.context);
    let jpeg = obj.contents;
    if (list.length > 1) {
      // The photo is packed once more: unpack it, and store it as a plain JPEG.
      const options = obj.dict.lookup(parms);
      dict.set(filter, doc.context.obj(list.slice(0, -1) as PDFName[]));
      if (options instanceof PDFArray) dict.set(parms, doc.context.obj(options.asArray().slice(0, -1)));
      try {
        jpeg = decodePDFRawStream(PDFRawStream.of(dict, obj.contents)).decode();
      } catch {
        continue; // undecodable: keep the original
      }
      dict.set(filter, dct);
      dict.delete(parms);
      if (options instanceof PDFArray && options.size() === list.length) dict.set(parms, options.get(list.length - 1));
    }
    const bare = bareJpeg(jpeg);
    if (bare.length < jpeg.length) doc.context.assign(ref, PDFRawStream.of(dict, bare));
  }
}

// Metadata, scripts, attachments, signatures and private application data that travel unseen with a PDF.
function sanitize(doc: PDFDocument) {
  // Signatures (Perms and DSS hold copies and certificates) carry name, place and reason, and no longer hold for a changed file.
  for (const key of ["OpenAction", "Names", "Collection", "Perms", "DSS"]) doc.catalog.delete(N(key));
  dictIn(doc.catalog, "AcroForm")?.delete(N("SigFlags"));
  const info = doc.context.lookup(doc.context.trailerInfo.Info);
  if (info instanceof PDFDict) for (const key of info.keys()) info.delete(key);
  const value = (o: PDFObject) => (o instanceof PDFRef ? doc.context.lookup(o) : o);
  const isHidden = (o: PDFObject | undefined) => o instanceof PDFDict && (o.get(N("S")) === N("JavaScript") || o.get(N("Type")) === N("Sig") || o.has(N("ByteRange")));
  const hidden = ["AA", "AF", "EF", "JS", "Metadata", "PieceInfo", "SV"].map((k) => N(k));
  const lists = nameLists(doc);
  // They can hang from any object: pages, fields, annotations, pictures, a chain of actions.
  const seen = new Set<PDFObject>();
  const clean = (o: PDFObject) => {
    if (seen.has(o)) return;
    if (o instanceof PDFArray || o instanceof PDFDict || o instanceof PDFStream) seen.add(o);
    if (o instanceof PDFArray) for (let i = o.size() - 1; i >= 0; i--) isHidden(value(o.get(i))) ? o.remove(i) : clean(o.get(i));
    const dict = o instanceof PDFStream ? o.dict : o;
    if (!(dict instanceof PDFDict)) return;
    for (const [k, v] of dict.entries()) {
      if ((hidden.includes(k) && !lists.has(dict)) || isHidden(value(v))) dict.delete(k);
      else clean(v);
    }
  };
  for (const [, o] of doc.context.enumerateIndirectObjects()) clean(o);
  // Attached files go with their pop-up note and what the accessibility tags say of them.
  const isFile = (o: PDFObject | undefined) => o instanceof PDFDict && o.get(N("Subtype")) === N("FileAttachment");
  const gone = new Set<PDFObject>();
  for (const [ref, o] of doc.context.enumerateIndirectObjects()) if (isFile(o) || (o instanceof PDFDict && o.get(N("Subtype")) === N("Popup") && isFile(o.lookup(N("Parent"))))) gone.add(ref);
  for (const page of doc.getPages()) {
    for (const a of listIn(page.node, "Annots")?.asArray() ?? []) {
      const annot = value(a);
      if (isFile(annot)) gone.add(a);
      else if (annot instanceof PDFDict && annot.get(N("Subtype")) !== N("Widget")) annot.delete(N("T")); // who wrote the comment; on a field it is the field's name
    }
  }
  if (gone.size) {
    scrubTags(doc, () => false, gone, new Set());
    for (const o of gone) if (o instanceof PDFRef) doc.context.delete(o);
    forget(doc, gone);
  }
  cleanJpegs(doc);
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
  // pdf-lib refuses a page without content, like a blank one.
  for (const p of pages) if (!p.node.Contents()) p.node.set(N("Contents"), doc.context.register(doc.context.stream("")));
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

// A value can sit on a parent and reach several fields. The others get their own copy, then the parent's goes. A default is copied
// only where it shows, and the copy in formatted text is dropped: readers fall back to the plain value.
function takeValues(field: PDFDict) {
  const parent = dictIn(field, "Parent");
  if (!parent) return;
  takeValues(parent);
  const [value, fallback] = [N("V"), N("DV")];
  for (const key of [value, fallback]) {
    const inherited = parent.get(key);
    if (!inherited) continue;
    for (const kid of listIn(parent, "Kids")?.asArray() ?? []) {
      const dict = parent.context.lookup(kid);
      if (dict instanceof PDFDict && !dict.has(value) && !dict.has(key)) dict.set(key, inherited);
    }
  }
  for (const key of [value, fallback, N("RV")]) parent.delete(key);
}

const FIELD_SIZE = 12;

// The size at which the lines of a text fit in their box, 12 or less. The field's own is kept when it works, unless one line fills
// the box: that is how pdf-lib writes an automatic size.
function multilineSize(text: string, own: number, font: PDFFont, widget: PDFWidgetAnnotation, alignment: number) {
  const { width: w, height: h } = widget.getRectangle();
  const inset = 2 * ((widget.getBorderStyle()?.getWidth() ?? 0) + 1);
  const [width, height] = ((widget.getAppearanceCharacteristics()?.getRotation() ?? 0) % 180 ? [h, w] : [w, h]).map((n) => n - inset);
  const fits = (fontSize: number, least = 1) => {
    const { lines, lineHeight } = layoutMultilineText(text, { alignment, fontSize, font, bounds: { x: 0, y: 0, width, height } });
    return (Math.max(lines.length, least) + 0.25) * lineHeight <= height && lines.every((l) => l.width <= width);
  };
  if (own && fits(own, 2)) return own;
  let size = FIELD_SIZE;
  while (size > 4 && !fits(size)) size -= 0.5;
  return size;
}

// Draws the text fields that changed. pdf-lib would write the size it picks in the field, and the next, longer text would not fit.
function drawTexts(form: PDFForm) {
  const [font, da] = [form.getDefaultFont(), N("DA")];
  for (const f of form.getFields()) {
    if (!(f instanceof PDFTextField) || !f.needsAppearancesUpdate()) continue;
    const dicts = [f.acroField.dict, ...f.acroField.getWidgets().map((w) => w.dict)];
    const before = dicts.map((d) => d.get(da));
    f.updateAppearances(font, (field, widget, font) => {
      const look = widget.getDefaultAppearance() ?? field.acroField.getDefaultAppearance() ?? "0 g /Helv 0 Tf";
      if (field.isMultiline()) {
        const size = /([\d.]+)(\s+Tf)/;
        const fitting = multilineSize(field.getText() ?? "", Number(size.exec(look)?.[1] ?? 0), font, widget, field.getAlignment());
        widget.setDefaultAppearance(look.replace(size, `${fitting}$2`));
      }
      return defaultTextFieldAppearanceProvider(field, widget, font);
    });
    dicts.forEach((d, i) => (before[i] ? d.set(da, before[i]) : d.delete(da)));
  }
}

const load = (s: Source) => PDFDocument.load(s.bytes, { password: s.password ?? "" });

function drawOcr(page: PDFPage, words: Work["ocr"][string], font: PDFFont, toPdf: (x: number, y: number) => [number, number], rotate: ReturnType<typeof degrees>, userUnit: number) {
  for (const w of words) {
    // Helvetica's WinAnsi set: replace anything it cannot encode instead of failing the whole save.
    const text = [...w.text].map((ch) => { try { font.encodeText(ch); return ch; } catch { return "?"; } }).join("");
    if (!text.trim()) continue;
    const unit = font.widthOfTextAtSize(text, 1);
    const size = Math.max(1, Math.min(w.h, unit ? w.w / unit : w.h)) / userUnit;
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
    if (!f) continue;
    const field = f.acroField.dict;
    takeValues(field);
    for (const key of ["DV", "RV"]) field.delete(N(key));
    for (const { dict } of f.acroField.getWidgets()) if (dict !== field) for (const key of ["V", "DV", "RV"]) dict.delete(N(key));
    if (f instanceof PDFTextField) f.setText(String(value));
    else if (f instanceof PDFCheckBox) value ? f.check() : f.uncheck();
    else if (f instanceof PDFRadioGroup) value ? f.select(String(value)) : f.clear();
    else if (f instanceof PDFDropdown || f instanceof PDFOptionList) {
      // Write the export value directly: select() takes display labels and turns unknown values into free text.
      f.acroField.setValues([value].flat().filter((v) => v !== "" && v !== false).map((v) => PDFHexString.fromText(String(v))));
      form.markFieldAsDirty(f.ref);
    }
  }
  drawTexts(form);
  // Rasterised or re-laid pages lose their widgets, so bake form values into the content first.
  if (flattenAll) form.flatten();

  // Rebuild the page list in the order of `pages`, copying pages from other sources into the base.
  const own = doc.getPages();
  const copied = new Map<string, PDFPage>(); // PageRef id → page copied from another source
  for (const src of sources.slice(1)) {
    const refs = pages.filter((p) => p.source === src.id);
    if (!refs.length) continue;
    const other = await load(src);
    if (flattenAll) {
      drawTexts(other.getForm());
      other.getForm().flatten();
    }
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
    const unit = 1 / target.proxy.userUnit; // a page may count in units other than points: positions are converted, sizes are not
    // Shapes are drawn from their bottom-left corner, text from each line's baseline start, paths from their top-left.
    const at = (ox: number, oy: number) => toPdf(...rotatedPoint(it, ox, oy));

    if (it.kind === "text") {
      const { ascent, descent } = textMetrics(it.size);
      const lineBox = it.size * LINE_HEIGHT;
      it.text.split("\n").forEach((line, i) => {
        const [x, y] = at(0, (lineBox - ascent - descent) / 2 + ascent + i * lineBox);
        page.drawText(line, { x, y, size: it.size * unit, font, color: hexToRgb(it.color), opacity: it.opacity ?? 1, rotate });
      });
    } else if (it.kind === "image") {
      if (!images.has(it.src)) images.set(it.src, await doc.embedPng(it.src));
      const [x, y] = at(0, it.h);
      page.drawImage(images.get(it.src)!, { x, y, width: it.w * unit, height: it.h * unit, rotate });
    } else if (it.kind === "rect") {
      const s = RECT_STYLES[it.style];
      const [x, y] = at(0, it.h);
      page.drawRectangle({ x, y, width: it.w * unit, height: it.h * unit, color: hexToRgb(s.color), opacity: s.opacity, blendMode: s.multiply ? BlendMode.Multiply : undefined, rotate });
    } else if (it.kind === "shape") {
      const scale = it.shape === "ink" ? it.w / (it.vw ?? it.w) : 1;
      const [x, y] = at(0, 0);
      page.drawSvgPath(shapePath(it), { x, y, scale: scale * unit, rotate, borderColor: hexToRgb(it.color), borderWidth: it.width, borderLineCap: 1 });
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
    drawOcr(target.page, words, font, (x, y) => vp.convertToPdfPoint(x, y) as [number, number], degrees(vp.rotation), target.proxy.userUnit);
  }

  // A black box alone leaves the text underneath copyable: redacted pages are replaced by an image of themselves.
  const blacked = new Map<string, number>(); // the page a blacked out one replaces → its position
  if (hasRedactions) {
    const snapshot = await readPdf(await doc.save());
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
  mendLooks(doc);
  for (const a of work.attachments) await doc.attach(a.bytes, a.name, { creationDate: new Date(), modificationDate: new Date() });
  if (opts.compress) await compressJpegs(doc, opts.compress);
  if (opts.title) doc.setTitle(opts.title);
  if (opts.author) doc.setAuthor(opts.author);
  form.updateFieldAppearances(); // here and not in save(), or the looks it replaces would stay in the file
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
  return doc.save({ updateFieldAppearances: false });
}
