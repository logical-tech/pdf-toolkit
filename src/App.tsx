import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { GlobalWorkerOptions, PermissionFlag } from "pdfjs-dist";
import workerUrl from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { isTauri } from "@tauri-apps/api/core";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { ask, message } from "@tauri-apps/plugin-dialog";
import { TextMorph } from "torph/react";
import {
  ArrowRight,
  BadgeCheck,
  CalendarDays,
  Check,
  ChevronDown,
  Circle,
  Clock,
  Compass,
  Copy as CopyIcon,
  EyeOff,
  Eraser,
  FileDown,
  FilePen,
  FilePlus2,
  FileText,
  FileUp,
  FormInput,
  GitCompare,
  Highlighter,
  House,
  ImagePlus,
  Images,
  Layers,
  LayoutGrid,
  Loader2,
  MessageSquarePlus,
  Minus,
  MousePointer2,
  PanelLeft,
  PenLine,
  Pencil,
  Plus,
  Printer,
  Redo2,
  Save,
  Search,
  Settings,
  Shapes,
  Signature,
  Sparkles,
  Slash,
  Square,
  SquareCheck,
  SquarePen,
  Stamp,
  Strikethrough,
  TextCursorInput,
  Type,
  Underline,
  Undo2,
  X,
  Zap,
} from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuShortcut, DropdownMenuSub, DropdownMenuSubContent, DropdownMenuSubTrigger, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { BarDivider, FloatBar, Segmented, ToolButton, ToolMenu } from "@/components/Chrome";
import { EmptyState } from "@/components/EmptyState";
import { NearPage } from "@/components/NearPage";
import { PdfPage, type Tool } from "@/components/PdfPage";
import { findInItems } from "@/components/PageText";
import { PagesView, type CleanOptions } from "@/components/PagesView";
import { SignatureDialog, loadSaved as loadSignatures } from "@/components/SignatureDialog";
import { TASKS, TaskPanel, type Task } from "@/components/TaskPanel";
import { BatchDialog } from "@/components/BatchDialog";
import { Tour, tourSeen, type TourName } from "@/components/Tour";
import { PasswordDialog, SaveDialog, StampsPanel } from "@/components/Dialogs";
import { SettingsDialog } from "@/components/SettingsDialog";
import { SearchBar } from "@/components/SearchBar";
import { SidePanel } from "@/components/SidePanel";
import { ComparePanel } from "@/components/ComparePanel";
import {
  DEFAULT_OPTIONS,
  NO_STAMPS,
  expandStamps,
  loadSource,
  pageProxy,
  readFields,
  viewportOf,
  visibleSize,
  withPages,
  type Bookmark,
  type ExportOptions,
  type Field,
  type Item,
  type PageRef,
  type RectStyle,
  type Source,
  type Work,
} from "@/lib/document";
import { useHistory } from "@/lib/history";
import { openPdf, overwritablePath, pickFiles, savePdfAs, saveFiles, type OpenedFile } from "@/lib/io";
import { readPdf } from "@/lib/pdfjs";
import { blankPdf, type Compression, imageToPngDataUrl, imagesToPdf, markDataUrl, pageToPng, stampDataUrl } from "@/lib/tools";
import { cleanBackground, estimateSkew, grayscale, rotateCanvas } from "@/lib/scan";
import { ocrCanvas } from "@/lib/ocr";
import { isRedacted, joinWords, type Pattern, redactionsFor } from "@/lib/redact";
import { extractP7m } from "@/lib/p7m";
import { fatturaToPdf, isFattura } from "@/lib/fattura";
import { GhostscriptDialog } from "@/components/GhostscriptDialog";
import { ghostscriptReady, requireGhostscript, stopInstallToClose } from "@/lib/ghostscript";
import { clearRecent, compressWithGhostscript, loadRecent, onOpenedFiles, openExternal, printPdf, pushRecent, readPath, type Recent } from "@/lib/desktop";
import { editableFocused, installMenu, type MenuActions } from "@/lib/menu";
import { checkForUpdate, type Update } from "@/lib/update";
import { buildTools, runTool, type McpContext } from "@/lib/mcp-tools";
import { serveMcp } from "@/lib/mcp";
import { listen } from "@tauri-apps/api/event";
import { build as buildPdf, buildAll, overwritePdf, type Protection } from "@/lib/save";
import { cn } from "@/lib/utils";
import { lang, locale, t } from "@/lib/i18n";
import type { WriterHandle } from "@/writer/api";
import { parse as parseLptk, saveLptk, saveLptkAs, type LptkFile } from "@/writer/file";
import { CompanySettings } from "@/writer/company";
import { writerTools } from "@/writer/mcp";

GlobalWorkerOptions.workerSrc = workerUrl;

// The text editor loads when the first document opens.
const loadWriter = () =>
  import("@/writer/WriterView").catch(() => {
    throw new Error(t("L'editor dei documenti non si è caricato. Chiudi PDF Toolkit e riaprilo."));
  });
const WriterView = lazy(async () => ({ default: (await loadWriter()).WriterView }));

// `path` is the file "Salva" overwrites; documents built from drops, images or a .p7m have none until "Salva come".
// Sources and the file's own outline never change after opening; everything editable lives in `Work`, with history.
type Doc = { name: string; path?: string; sources: Source[]; fields: Field[]; outline: Bookmark[]; protection: Protection };
type View = "editor" | "pages";

const ZOOMS = [0.5, 0.75, 1, 1.25, 1.5, 2, 2.5, 3];
const EMPTY_WORK: Work = { pages: [], items: [], edits: {}, stamps: NO_STAMPS, bookmarks: null, attachments: [], ocr: {} };
// In the macOS window the title bar is transparent, so the top-left capsule clears the traffic lights.
const MAC_WINDOW = isTauri() && /Mac/.test(navigator.userAgent);
const STAMP_PRESETS = [
  { label: t("Approvato"), color: "#1f7a45" },
  { label: t("Respinto"), color: "#c62828" },
  { label: t("Copia conforme"), color: "#1d3fa8" },
  { label: t("Pagato"), color: "#1f7a45" },
  { label: t("Urgente"), color: "#c62828" },
  { label: t("Bozza"), color: "#6b6b6b" },
];

const refsOf = (src: Source): PageRef[] => src.pages.map((_, index) => ({ id: crypto.randomUUID(), source: src.id, index, rotation: 0 }));
const isPdf = (f: File) => f.type === "application/pdf" || /\.(pdf|p7m|xml)$/i.test(f.name);

// The file's own outline, flattened, with each entry pointing at the page it opens.
async function readOutline(src: Source, pages: PageRef[]): Promise<Bookmark[]> {
  const out: Bookmark[] = [];
  const walk = async (nodes: { title: string; dest: unknown; items: unknown[] }[] | null) => {
    for (const n of nodes ?? []) {
      const index = await destIndex(src, n.dest);
      const page = pages.find((p) => p.source === src.id && p.index === index);
      if (page) out.push({ id: crypto.randomUUID(), title: n.title, page: page.id });
      await walk(n.items as never);
    }
  };
  await walk((await src.pdf.getOutline().catch(() => null)) as never);
  return out;
}

async function destIndex(src: Source, dest: unknown): Promise<number | null> {
  try {
    const explicit = typeof dest === "string" ? await src.pdf.getDestination(dest) : (dest as unknown[]);
    const target = explicit?.[0];
    if (typeof target === "number") return target;
    return target ? await src.pdf.getPageIndex(target as never) : null;
  } catch {
    return null;
  }
}

const scrollToPage = (id: string) => document.querySelector(`[data-page-id="${id}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });

export default function App() {
  const [doc, setDoc] = useState<Doc | null>(null);
  const history = useHistory<Work>(EMPTY_WORK);
  const work = history.state;
  const setWork = history.set;
  const workRef = useRef(work);
  workRef.current = work;
  const [savedWork, setSavedWork] = useState<Work>(EMPTY_WORK);
  const [view, setView] = useState<View>("editor");
  const [options, setOptions] = useState<ExportOptions>(DEFAULT_OPTIONS);
  const [tool, setTool] = useState<Tool>({ kind: "select" });
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [scale, setScale] = useState(1.25);
  const [sigOpen, setSigOpen] = useState(false);
  const [sigsOpen, setSigsOpen] = useState(false);
  const [batchOpen, setBatchOpen] = useState(false);
  const [tour, setTour] = useState<TourName | null>(null);
  const [saveOpen, setSaveOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [stampsOpen, setStampsOpen] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [task, setTask] = useState<Task | null>(null);
  const [search, setSearch] = useState<{ query: string; index: number } | null>(null);
  const [hits, setHits] = useState<{ page: string; k: number }[]>([]);
  const [unread, setUnread] = useState<string[]>([]); // pages without any text to search
  const [textSel, setTextSel] = useState<{ rects: { page: string; x: number; y: number; w: number; h: number }[]; left: number; top: number; text: string } | null>(null);
  const [compare, setCompare] = useState<Source | null>(null);
  const [recent, setRecent] = useState<Recent[]>(loadRecent);
  const [ghostscript, setGhostscript] = useState(false);
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);
  const mainRef = useRef<HTMLElement>(null);
  const [pwRequest, setPwRequest] = useState<{ name: string; resolve: (p: string | null) => void } | null>(null);
  // The text document lives next to the PDF; `mode` says which one is on screen. `file` null = template gallery.
  const [writer, setWriter] = useState<{ file: LptkFile | null; path?: string; name: string; saved: LptkFile | null } | null>(null);
  const [mode, setMode] = useState<"pdf" | "writer">("pdf");
  const writerRef = useRef<WriterHandle>(null);
  const inWriter = mode === "writer" && !!writer;

  const marks = useMemo(() => ({ check: markDataUrl("check"), cross: markDataUrl("cross") }), []);
  const baseName = doc ? doc.name.replace(/\.pdf$/i, "") : "";
  const stampItems = useMemo(() => (doc ? expandStamps(work.stamps, work.pages, doc.sources, doc.name) : []), [doc, work.stamps, work.pages]);
  const pageContent = (ref: PageRef) => ({
    items: work.items.filter((it) => it.page === ref.id),
    stamps: stampItems.filter((s) => s.page === ref.id),
    fields: doc && ref.source === doc.sources[0].id ? doc.fields.filter((f) => f.page === ref.index) : [],
    values: (f: Field) => work.edits[f.name] ?? f.initial,
  });
  const bookmarks = work.bookmarks ?? doc?.outline ?? [];
  const dirty = !!doc && work !== savedWork;
  const writerDirty = !!writer?.file && writer.file !== writer.saved;

  const askPassword = (name: string) => new Promise<string | null>((resolve) => setPwRequest({ name, resolve }));

  // A text box keeps what is being typed until it loses the focus: take it in before saving, or asking about unsaved changes.
  const commitTyping = async () => {
    (document.activeElement as HTMLElement | null)?.blur();
    await new Promise((r) => setTimeout(r)); // React has rendered it by then
  };
  // What is open, as of the last render: closing asks about each unsaved one and can save it on the spot.
  const openNow = useRef<Record<"pdf" | "writer", { name: string; dirty: boolean; save: () => Promise<boolean> }>>(null!);
  const confirmDiscard = async (...closing: ("pdf" | "writer")[]) => {
    await commitTyping();
    for (const k of closing) {
      const { name, dirty } = openNow.current[k];
      if (!dirty) continue;
      const lost = t("Se non le salvi, le modifiche andranno perse.");
      const title = t("Salvare le modifiche a «{name}»?", { name });
      if (!isTauri()) {
        if (!window.confirm(t("Le modifiche non salvate andranno perse. Continuare?"))) return false;
        continue;
      }
      const buttons = { yes: t("Salva"), no: t("Non salvare"), cancel: t("Annulla") };
      const answer = await message(lost, { title, kind: "warning", buttons });
      if (answer === buttons.yes ? !(await openNow.current[k].save()) : answer !== buttons.no) return false;
    }
    return true;
  };

  // A signed .p7m opens as the PDF it wraps; it cannot be saved back in place.
  const unwrap = (f: OpenedFile): OpenedFile => {
    if (!/\.p7m$/i.test(f.name)) return f;
    toast(t("Documento estratto dal file firmato (firma non verificata)"));
    return { name: f.name.replace(/\.p7m$/i, ""), bytes: extractP7m(f.bytes) };
  };

  // Turn opened PDFs and images into sources; images become one generated PDF.
  const toSources = async (files: OpenedFile[], images: File[] = []): Promise<Source[]> => {
    const out: Source[] = [];
    for (const raw of files) {
      try {
        const f = unwrap(raw);
        // An e-invoice (plain .xml or inside a .p7m) opens as a readable PDF, followed by its PDF attachments.
        if (isFattura(f.bytes)) {
          const name = f.name.replace(/\.xml$/i, "");
          const { pdf, pdfs } = await fatturaToPdf(f.bytes, f.name);
          out.push((await loadSource(`${name}.pdf`, pdf, async () => null))!);
          for (const a of pdfs) {
            const s = await loadSource(a.name, a.bytes, () => askPassword(a.name)).catch(() => null);
            if (s) out.push(s);
          }
          continue;
        }
        const s = await loadSource(f.name, f.bytes, () => askPassword(f.name));
        if (s) out.push(s);
      } catch (e) {
        const { name, message } = e as Error;
        toast.error(t("Impossibile aprire {name}: {error}", { name: raw.name, error: name === "InvalidPDFException" ? t("il file è danneggiato o non è un PDF") : message }));
      }
    }
    if (images.length) out.push((await loadSource(t("Immagini.pdf"), await imagesToPdf(images), async () => null))!);
    return out;
  };

  const openSources = async (srcs: Source[], file?: OpenedFile) => {
    if (!srcs.length) return;
    const [base] = srcs;
    const { info } = (await base.pdf.getMetadata().catch(() => ({ info: {} }))) as { info: Record<string, string> };
    const pages = srcs.flatMap(refsOf);
    const path = file && overwritablePath(file);
    doc?.sources.forEach((s) => s.pdf.loadingTask.destroy());
    const perms = await base.pdf.getPermissions().catch(() => null);
    const restrict = perms ? { print: perms.has(PermissionFlag.PRINT), copy: perms.has(PermissionFlag.COPY), modify: perms.has(PermissionFlag.MODIFY_CONTENTS) } : null;
    setDoc({ name: base.name, path, sources: srcs, fields: await readFields(base), outline: await readOutline(base, pages), protection: { password: base.password ?? "", restrict, pdfa: false } });
    const fresh = { ...EMPTY_WORK, pages };
    history.reset(fresh);
    setSavedWork(fresh);
    setOptions({ ...DEFAULT_OPTIONS, title: info.Title ?? "", author: info.Author ?? "" });
    setSelectedId(null);
    setTool({ kind: "select" });
    setSearch(null);
    if (path) setRecent(pushRecent(path));
  };

  const appendSources = (srcs: Source[]) => {
    if (!srcs.length) return;
    setDoc((d) => d && { ...d, sources: [...d.sources, ...srcs] });
    setWork((w) => ({ ...w, pages: [...w.pages, ...srcs.flatMap(refsOf)] }), "pages");
    toast.success(t("{n} pagine aggiunte", { n: srcs.reduce((n, s) => n + s.pages.length, 0) }));
  };

  const adding = !!doc && !inWriter;
  const ingest = async (files: File[]) => {
    const lptk = files.find((f) => /\.lptk$/i.test(f.name));
    if (lptk) return void openFile({ name: lptk.name, bytes: new Uint8Array(await lptk.arrayBuffer()) }).catch((e) => toast.error((e as Error).message));
    const images = files.filter((f) => f.type.startsWith("image/"));
    const other = files.find((f) => !isPdf(f) && !images.includes(f));
    if (other) toast.error(t("«{name}» non è un tipo di file che PDF Toolkit apre: usa PDF, P7M, fatture XML, immagini o documenti .lptk.", { name: other.name }));
    if (other && files.length === 1) return;
    // Pages join the PDF on screen; dropped anywhere else, the file opens on its own.
    if (!adding && !(await confirmDiscard("pdf"))) return;
    const pdfs = await Promise.all(files.filter(isPdf).map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) })));
    const srcs = await toSources(pdfs, images);
    if (adding) return appendSources(srcs);
    if (srcs.length) setMode("pdf");
    await openSources(srcs);
  };
  // "dragover" repeats while files are over the window and nothing reliable says they left, so the notice fades on its own.
  const [dropping, setDropping] = useState(false);
  const dropTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const dragOver = (e: React.DragEvent) => {
    e.preventDefault();
    if (!e.dataTransfer.types.includes("Files")) return;
    setDropping(true);
    clearTimeout(dropTimer.current);
    dropTimer.current = setTimeout(() => setDropping(false), 400);
  };

  const openWriter = async (next: { file: LptkFile | null; path?: string; name: string; saved: LptkFile | null }) => {
    if (!(await confirmDiscard("writer"))) return false;
    await loadWriter();
    setWriter(next);
    setMode("writer");
    if (next.path) setRecent(pushRecent(next.path));
    return true;
  };
  // Back to the last save; a document never saved goes away entirely.
  const discardWriter = async () => {
    const lost = t("Le modifiche non salvate andranno perse. Continuare?");
    if (!(isTauri() ? await ask(lost, { title: t("Modifiche non salvate"), kind: "warning", okLabel: t("Continua"), cancelLabel: t("Annulla") }) : window.confirm(lost))) return;
    if (writer?.saved) setWriter((w) => w && { ...w, file: w.saved });
    else (setWriter(null), setMode("pdf"));
  };
  // Closes what is on screen; with nothing else open, the home shows again.
  const closeDocument = async () => {
    if (inWriter) {
      if (!(await confirmDiscard("writer"))) return;
      setWriter(null);
      setMode("pdf");
      return;
    }
    if (!doc || !(await confirmDiscard("pdf"))) return;
    doc.sources.forEach((s) => s.pdf.loadingTask.destroy());
    setDoc(null);
    history.reset(EMPTY_WORK);
    setSavedWork(EMPTY_WORK);
    setView("editor");
    setTask(null);
    setCompare(null);
    setSearch(null);
    setSelectedId(null);
    setTool({ kind: "select" });
    setPanelOpen(false);
    setStampsOpen(false);
    if (writer) setMode("writer");
  };
  const newDocument = () => openWriter({ file: null, name: t("Documento senza titolo"), saved: null }).catch((e) => toast.error((e as Error).message));
  const openFile = async (file: OpenedFile | null) => {
    if (file && /\.lptk$/i.test(file.name)) {
      const parsed = parseLptk(file.bytes);
      return openWriter({ file: parsed, path: file.path, name: file.name.replace(/\.lptk$/i, ""), saved: parsed });
    }
    if (!file || !(await confirmDiscard("pdf"))) return false;
    setMode("pdf");
    const srcs = await toSources([file]);
    await openSources(srcs, file);
    return srcs.length > 0;
  };
  const open = async () => {
    const file = await openPdf(true).catch((e) => (toast.error(String(e)), null));
    if (file) await openFile(file).catch((e) => toast.error(String((e as Error).message ?? e)));
  };
  const openPath = (path: string) =>
    readPath(path)
      .then(openFile)
      .catch((e) => toast.error(String(e)));
  const addPdf = async () => {
    const file = await openPdf().catch((e) => (toast.error(String(e)), null));
    if (file) appendSources(await toSources([file]));
  };
  const addImages = async () => {
    const images = await pickFiles("image/*", true);
    if (!images.length) return;
    const srcs = await toSources([], images);
    doc ? appendSources(srcs) : openSources(srcs);
  };

  const busyRef = useRef(false);
  // A job answers false when the user backed out, or a detail to show under `label`.
  const run = async (label: string, job: (d: Doc, w: Work) => Promise<boolean | string>) => {
    // A ref, not state: two shortcuts in the same tick must not start two writes to the same file.
    if (!doc || busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      await commitTyping();
      const done = await job(doc, workRef.current);
      if (done) toast.success(label, { description: done === true ? undefined : done });
      return !!done;
    } catch (e) {
      toast.error(t("Operazione non riuscita: {error}", { error: String((e as Error).message ?? e) }));
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };
  const build = (d: Doc, w: Work, pages: PageRef[], opts: Partial<ExportOptions> = options) => buildPdf(d, w, pages, opts);
  const refsById = (ids: string[]) => work.pages.filter((p) => ids.includes(p.id));

  const flashSaved = (w: Work) => {
    setSaved(true);
    setSavedWork(w);
    setTimeout(() => setSaved(false), 2000);
  };
  const overwrite = async (path: string, d: Doc, w: Work) => {
    await overwritePdf(path, d, w);
    flashSaved(w);
    return true;
  };
  const landed = (out: { path: string; name: string }) => {
    const folder = out.path.split(/[\\/]/).at(-2);
    return folder ? t("«{name}» nella cartella «{folder}»", { name: out.name, folder }) : out.name;
  };
  // Straight to the file chooser; the options come first only when they would change the file, or drop the protection it had.
  const saveCopy = async () => {
    const plain = !doc?.protection.password && !doc?.protection.restrict && JSON.stringify({ ...options, title: "", author: "" }) === JSON.stringify(DEFAULT_OPTIONS);
    return plain ? saveAs() : (setSaveOpen(true), false);
  };
  const save = async () => {
    const path = doc?.path;
    if (!path) return saveCopy();
    return run(t("PDF salvato"), (d, w) => overwrite(path, d, w));
  };
  const saveAs = () =>
    run(t("PDF salvato"), async (d, w) => {
      // PDF/A allows no protection.
      const opts = options.pdfa ? { ...options, password: "", restrict: null } : options;
      const out = await savePdfAs(d.path ? d.name : t("{name}-modificato.pdf", { name: baseName }), await buildAll(d, w, opts));
      if (!out) return false;
      if (out.path) {
        setDoc((cur) => cur && { ...cur, name: out.name, path: out.path, protection: { password: opts.password, restrict: opts.restrict, pdfa: opts.pdfa } });
        setRecent(pushRecent(out.path));
      }
      flashSaved(w);
      return landed(out);
    });
  // The writer's file is saved as it is in state (kept current by onChange), so edits made during the write stay dirty.
  const saveWriter = async (as = false) => {
    const file = writer?.file;
    if (!writer || !file) return null;
    try {
      const out = as || !writer.path ? await saveLptkAs(writer.name, file) : await saveLptk(writer.name, file, writer.path);
      if (!out) return null;
      setWriter((w) => w && { ...w, path: out.path || w.path, name: out.name.replace(/\.lptk$/i, ""), saved: file });
      if (out.path) setRecent(pushRecent(out.path));
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
      return out.path || out.name;
    } catch (e) {
      toast.error(t("Salvataggio non riuscito: {error}", { error: String((e as Error).message ?? e) }));
      return null;
    }
  };
  openNow.current = {
    pdf: { name: doc?.name ?? "", dirty, save },
    writer: { name: writer?.name ?? "", dirty: writerDirty, save: async () => !!(await saveWriter()) },
  };
  const openPdfBytes = (name: string, bytes: Uint8Array, path?: string) => openFile({ name, bytes, path }).catch((e) => (toast.error(String(e)), false));
  const exportWriterPdf = async (bytes: Uint8Array, name: string) => {
    const out = await savePdfAs(name, bytes).catch((e) => (toast.error(String(e)), null));
    if (out) toast.success(t("PDF esportato"), { action: { label: t("Apri per firmare"), onClick: () => void openPdfBytes(out.name, bytes, out.path || undefined) } });
  };
  const print = () => run(t("Inviato alla stampa"), async (d, w) => (await printPdf(await build(d, w, w.pages, { ...options, password: "", restrict: null })), true));
  const extract = (ids: string[]) => run(t("Pagine estratte"), async (d, w) => {
      const out = await savePdfAs(t("{name}-estratto.pdf", { name: baseName }), await build(d, w, refsById(ids)));
      return out ? landed(out) : false;
    });
  const split = (groups: number[][]) =>
    run(t("Creati {n} file", { n: groups.length }), async (d, w) => {
      const files = [];
      for (const [i, g] of groups.entries()) files.push({ name: `${baseName}-${i + 1}.pdf`, bytes: await build(d, w, g.map((n) => w.pages[n - 1])) });
      return saveFiles(files);
    });
  const exportImages = (ids: string[]) =>
    run(t("Immagini salvate"), async (d, w) => {
      const refs = refsById(ids);
      const pdf = await readPdf(await build(d, w, refs, { ...options, password: "", restrict: null }));
      const files = [];
      for (const [i, ref] of refs.entries()) files.push({ name: `${baseName}-p${work.pages.indexOf(ref) + 1}.png`, bytes: await pageToPng(await pdf.getPage(i + 1), 2) });
      await pdf.loadingTask.destroy();
      return saveFiles(files);
    });

  const update = useCallback((id: string, patch: Partial<Item>) => setWork((w) => ({ ...w, items: w.items.map((i) => (i.id === id ? ({ ...i, ...patch } as Item) : i)) }), `item:${id}`), [setWork]);
  const remove = useCallback(
    (id: string) => {
      setWork((w) => ({ ...w, items: w.items.filter((i) => i.id !== id) }), "remove");
      setSelectedId((s) => (s === id ? null : s));
    },
    [setWork],
  );
  // Leaving edit mode drops a text box that was left empty, however the edit ended.
  const endEdit = (id: string | null) => {
    if (id === null && editingId)
      setWork((w) => {
        const items = w.items.filter((i) => !(i.id === editingId && i.kind === "text" && !i.text.trim()));
        return items.length < w.items.length ? { ...w, items } : w;
      }, null);
    setEditingId(id);
  };
  const isRedaction = (i: Item) => i.kind === "rect" && i.style === "redact";
  const add = (item: Item) => {
    if (isRedaction(item) && hasFields && !work.items.some(isRedaction)) toast(t("Questo PDF ha campi da compilare: nel file oscurato diventeranno testo fisso."));
    setWork((w) => ({ ...w, items: [...w.items, item] }), `add:${item.id}`);
    setSelectedId(item.id);
    if (tool.kind !== "pen") setTool({ kind: "select" });
  };

  // Initials on every sheet: copies an item to the same spot on every other page, kept inside smaller pages.
  const repeatOnAllPages = (id: string) => {
    const item = work.items.find((i) => i.id === id);
    if (!doc || !item || !("w" in item)) return;
    const copies = work.pages
      .filter((p) => p.id !== item.page)
      .map((p) => {
        const size = viewportOf(pageProxy(doc.sources, p), p, 1);
        return { ...item, id: crypto.randomUUID(), page: p.id, x: Math.max(0, Math.min(item.x, size.width - item.w)), y: Math.max(0, Math.min(item.y, size.height - item.h)) };
      });
    setWork((w) => ({ ...w, items: [...w.items, ...copies] }), `repeat:${id}`);
    toast.success(t("Copiata su altre {n} pagine", { n: copies.length }));
  };

  const redactMatches = async (query: string, patterns: Pattern[]) => {
    const made = await redactionsFor(doc!.sources, work, query, patterns);
    setWork((w) => {
      const missing = made.boxes.filter((b) => !isRedacted(w.items, b));
      return missing.length ? { ...w, items: [...w.items, ...missing] } : w;
    }, `redact:${crypto.randomUUID()}`);
    return made;
  };

  const placeImage = async (src: string, width: number, hint: string) => {
    const img = new Image();
    img.src = src;
    await img.decode();
    setTool({ kind: "image", src, ratio: img.naturalHeight / img.naturalWidth, width });
    toast(hint, { id: "place", duration: Infinity });
  };
  // The hint stays until the image is on the page, or another tool takes over.
  useEffect(() => {
    if (tool.kind !== "image") toast.dismiss("place");
  }, [tool.kind]);
  const pickImage = async () => {
    const [file] = await pickFiles("image/*");
    if (file) placeImage(await imageToPngDataUrl(file), 200, t("Clicca sulla pagina dove vuoi l'immagine"));
  };
  const nextFieldName = () => {
    const taken = new Set([...(doc?.fields.map((f) => f.name) ?? []), ...work.items.flatMap((i) => (i.kind === "field" ? [i.name] : []))]);
    let n = 1;
    while (taken.has(`campo${n}`)) n++;
    return `campo${n}`;
  };

  const setPages = (next: PageRef[]) => {
    if (!doc) return;
    if (next.some((p) => work.ocr[p.id] && work.pages.find((q) => q.id === p.id)?.rotation !== p.rotation)) toast(t("Pagina ruotata: riesegui l'OCR su quella pagina"));
    const gone = work.pages.length - next.length;
    setWork((w) => withPages(w, doc.sources, next), gone > 0 ? `remove:${next.length}` : "pages");
    if (gone > 0)
      setTimeout(() => {
        const id = toast(gone === 1 ? t("Pagina eliminata") : t("{n} pagine eliminate", { n: gone }), { action: { label: t("Annulla"), onClick: history.undo } });
        removedPages.current = { id, work: workRef.current };
      });
  };
  // The notice's "Annulla" is only right until something else changes.
  const removedPages = useRef<{ id: string | number; work: Work } | null>(null);
  useEffect(() => {
    if (!removedPages.current || removedPages.current.work === work) return;
    toast.dismiss(removedPages.current.id);
    removedPages.current = null;
  }, [work]);

  const insertBlank = async (afterId: string | null) => {
    if (!doc) return;
    const at = afterId ? work.pages.findIndex((p) => p.id === afterId) : work.pages.length - 1;
    const near = work.pages[at] ?? work.pages[0];
    const size = near ? visibleSize(pageProxy(doc.sources, near), near) : { width: 595.28, height: 841.89 };
    const src = (await loadSource(t("Pagina bianca.pdf"), await blankPdf(size.width, size.height), async () => null))!;
    setDoc((d) => d && { ...d, sources: [...d.sources, src] });
    setWork((w) => ({ ...w, pages: [...w.pages.slice(0, at + 1), ...refsOf(src), ...w.pages.slice(at + 1)] }), "pages");
  };
  const duplicate = (ids: string[]) =>
    setWork((w) => ({ ...w, pages: w.pages.flatMap((p) => (ids.includes(p.id) ? [p, { ...p, id: crypto.randomUUID() }] : [p])) }), "pages");

  // Render a page as shown (rotation included, crop ignored) onto a canvas at `scale`.
  const renderPage = async (ref: PageRef, k: number) => {
    const page = pageProxy(doc!.sources, ref);
    const viewport = viewportOf(page, ref, k);
    const canvas = document.createElement("canvas");
    canvas.width = Math.ceil(viewport.width);
    canvas.height = Math.ceil(viewport.height);
    await page.render({ canvas, viewport, intent: "print", background: "#fff" }).promise;
    return canvas;
  };

  const cleanScans = (ids: string[], o: CleanOptions) =>
    run(t("Scansioni pulite"), async (d) => {
      const refs = refsById(ids);
      const { PDFDocument } = await import("@cantoo/pdf-lib");
      const out = await PDFDocument.create();
      for (const ref of refs) {
        let canvas = await renderPage(ref, 2);
        const ctx = canvas.getContext("2d")!;
        const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
        const angle = o.deskew ? estimateSkew(img) : 0;
        if (o.grayscale) grayscale(img);
        if (o.whiten) cleanBackground(img);
        ctx.putImageData(img, 0, 0);
        if (Math.abs(angle) >= 0.1) canvas = rotateCanvas(canvas, angle);
        const jpg = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/jpeg", 0.85));
        const embedded = await out.embedJpg(new Uint8Array(await jpg!.arrayBuffer()));
        const { width, height } = viewportOf(pageProxy(d.sources, ref), ref, 1);
        out.addPage([width, height]).drawImage(embedded, { x: 0, y: 0, width, height });
      }
      const src = (await loadSource(t("Scansione pulita.pdf"), await out.save(), async () => null))!;
      setDoc((cur) => cur && { ...cur, sources: [...cur.sources, src] });
      setWork((w) => {
        const ocr = { ...w.ocr };
        ids.forEach((id) => delete ocr[id]);
        return { ...w, ocr, pages: w.pages.map((p) => (ids.includes(p.id) ? { ...p, source: src.id, index: refs.findIndex((r) => r.id === p.id), rotation: 0 } : p)) };
      }, "pages");
      return true;
    });

  const ocrPages = async (ids: string[]) => {
    const refs = refsById(ids);
    const found: Work["ocr"] = {};
    let words = 0;
    const tid = toast.loading(t("Riconoscimento del testo…"));
    try {
      for (const [i, ref] of refs.entries()) {
        toast.loading(t("Riconoscimento del testo: pagina {page} di {total}", { page: i + 1, total: refs.length }), { id: tid });
        const canvas = await renderPage(ref, 2);
        const list = await ocrCanvas(canvas);
        found[ref.id] = list.map((w) => ({ text: w.text, x: w.x0 / 2, y: w.y0 / 2, w: (w.x1 - w.x0) / 2, h: (w.y1 - w.y0) / 2 }));
        words += list.length;
      }
    } finally {
      toast.dismiss(tid);
    }
    setWork((w) => ({ ...w, ocr: { ...w.ocr, ...found } }), "ocr");
    return words;
  };
  const recognise = (ids: string[]) =>
    run(t("Testo riconosciuto"), async () => {
      const words = await ocrPages(ids);
      return t("{n} parole riconosciute: dopo il salvataggio il testo sarà ricercabile e copiabile", { n: words });
    });

  // An action from the home or the menus: it works on the open PDF, or first asks for one (several, to merge).
  const startTask = async (next: Task) => {
    if (inWriter) setMode("pdf");
    if (!doc || inWriter) {
      if (next === "merge") {
        const files = await pickFiles("application/pdf,.pdf,.p7m", true);
        if (!files.length || !(await confirmDiscard("pdf"))) return;
        const srcs = await toSources(await Promise.all(files.map(async (f) => ({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) }))));
        if (!srcs.length) return;
        await openSources(srcs);
        if (srcs.length > 1) setDoc((d) => d && { ...d, name: t("PDF unito.pdf") });
      } else {
        const file = await openPdf().catch((e) => (toast.error(String(e)), null));
        if (!file || !(await openFile(file).catch((e) => (toast.error(String((e as Error).message ?? e)), false)))) return;
      }
    }
    setView(next === "merge" ? "pages" : "editor");
    setStampsOpen(false);
    setTask(next);
    if (next === "sign" && !loadSignatures().length) setSigOpen(true);
  };
  const compressAndSave = async (level: Compression, full: boolean) => {
    let size: number | null = null;
    await run(t("PDF compresso salvato"), async (d, w) => {
      let bytes = await build(d, w, w.pages, { ...options, compress: level });
      // Ghostscript also shrinks fonts and non-JPEG images; it cannot keep a password, so protected output skips it.
      if (full && !options.password && !options.restrict) {
        await requireGhostscript();
        const gs = await compressWithGhostscript(bytes, level === "strong").catch(() => null);
        if (!gs) toast.warning(t("Ghostscript non è riuscito a elaborare questo file: salvo la compressione senza."));
        if (gs && gs.length < bytes.length) bytes = gs;
      }
      const out = await savePdfAs(t("{name}-compresso.pdf", { name: baseName }), bytes);
      if (!out) return false;
      size = bytes.length;
      return landed(out);
    });
    return size;
  };

  // The MCP tools act through this object, rebuilt every render so they always see the current state.
  const mcpCtx = useRef<McpContext>(null!);
  mcpCtx.current = {
    doc: () => doc,
    work: () => work,
    update: (f, group) => setWork(f, group),
    addSource: (s) => setDoc((d) => d && { ...d, sources: [...d.sources, s] }),
    loadBytes: async (name, bytes) => (await loadSource(name, bytes, async () => null))!,
    build: (pages) => build(doc!, work, pages, { ...options, password: "", restrict: null, layout: "original" }),
    open: async (path) => {
      try {
        return await openFile(await readPath(path));
      } catch (e) {
        throw new Error(String(e));
      }
    },
    save: async () => {
      if (!doc) throw new Error("Nessun documento aperto.");
      if (!doc.path) {
        setSaveOpen(true);
        return "Il documento non ha ancora un file: ho aperto la finestra Salva come, l'utente sceglie dove salvarlo.";
      }
      // The user may be typing: their text goes into the file, and they keep the box they were in.
      const [typing, focused] = [editingId, document.activeElement as HTMLElement | null];
      if (typing && focused?.isContentEditable && !focused.innerText.trim()) {
        // Leaving an empty box removes it, and the next keys would be shortcuts: empty the item instead.
        if (workRef.current.items.some((i) => i.id === typing && i.kind === "text" && i.text)) update(typing, { text: "" });
        await new Promise((r) => setTimeout(r));
      } else {
        await commitTyping();
        typing ? setEditingId(typing) : focused?.focus({ preventScroll: true });
      }
      await overwrite(doc.path, doc, workRef.current);
      return `Salvato in ${doc.path}.`;
    },
    saveAs: async () => {
      if (!doc) throw new Error("Nessun documento aperto.");
      setSaveOpen(true);
      return "Ho aperto la finestra Salva come nell'app: l'utente sceglie opzioni e posizione.";
    },
    ocr: ocrPages,
    confirm: (message) => (isTauri() ? ask(message, { title: t("Assistente AI"), kind: "warning", okLabel: t("Consenti"), cancelLabel: t("Rifiuta") }) : Promise.resolve(window.confirm(message))),
    extraTools: () =>
      writerTools({
        handle: () => writerRef.current,
        create: async (file) => {
          if (!(await openWriter({ file, name: file.title, saved: null }))) return false;
          // The first document also mounts the editor: the assistant's next call needs it ready.
          for (let i = 0; i < 100 && !writerRef.current?.getFile(); i++) await new Promise((r) => setTimeout(r, 20));
          return true;
        },
        save: async () => {
          const where = await saveWriter();
          return where ? `Salvato in ${where}.` : "Salvataggio annullato dall'utente.";
        },
        exportPdf: async (openInEditor) => {
          const h = writerRef.current!;
          const name = `${h.getFile()?.title || "Documento"}.pdf`;
          const bytes = await h.exportPdf();
          if (openInEditor) return (await openPdfBytes(name, bytes)) ? `Aperto ${name} nell'editor PDF: ora puoi usare gli strumenti PDF.` : "Apertura annullata.";
          const out = await savePdfAs(name, bytes);
          return out ? `PDF salvato${out.path ? ` in ${out.path}` : ""}.` : "Salvataggio annullato dall'utente.";
        },
      }),
    signatures: () => {
      try {
        return JSON.parse(localStorage.getItem("pdf-toolkit:signatures") ?? "[]");
      } catch {
        return [];
      }
    },
  };
  // Dev builds only: lets the tools be exercised from the browser console without the desktop bridge.
  if (import.meta.env.DEV) (window as unknown as { __mcp: unknown }).__mcp = { tools: () => buildTools(mcpCtx.current), runTool };
  const [aiActive, setAiActive] = useState(false);
  useEffect(() => {
    const off = serveMcp(() => buildTools(mcpCtx.current));
    let timer: ReturnType<typeof setTimeout>;
    const offActivity = isTauri()
      ? listen("mcp-activity", () => {
          setAiActive(true);
          clearTimeout(timer);
          timer = setTimeout(() => setAiActive(false), 2500);
        })
      : Promise.resolve(() => {});
    return () => (off(), void offActivity.then((f) => f()));
  }, []);

  // Stable inputs, so unrelated re-renders don't restart the page-by-page diff.
  const compareSides = useMemo(
    () =>
      doc && compare
        ? {
            left: work.pages.map((r) => {
              const page = pageProxy(doc.sources, r);
              return { page, rotation: (page.rotate + r.rotation) % 360 };
            }),
            right: compare.pages.map((page) => ({ page, rotation: page.rotate })),
          }
        : null,
    [compare],
  );
  const startCompare = async () => {
    const file = await openPdf().catch((e) => (toast.error(String(e)), null));
    if (!file) return;
    const [src] = await toSources([file]);
    if (src) setCompare(src);
  };

  // Search: count matches page by page from the text content, so the counter and the highlights agree.
  const textCache = useRef(new Map<unknown, string[]>());
  useEffect(() => {
    if (!doc || !search?.query) return setHits([]), setUnread([]);
    let alive = true;
    const t = setTimeout(async () => {
      const out: { page: string; k: number }[] = [];
      const silent: string[] = [];
      for (const ref of work.pages) {
        const page = pageProxy(doc.sources, ref);
        if (!textCache.current.has(page)) textCache.current.set(page, (await page.getTextContent()).items.map((i) => ("str" in i ? i.str : "")));
        const own = textCache.current.get(page)!;
        const read = joinWords(work.ocr[ref.id] ?? []).text;
        [...findInItems(own, search.query), ...findInItems([read], search.query)].forEach((_, k) => out.push({ page: ref.id, k }));
        if (!work.ocr[ref.id] && !own.some((s) => s.trim())) silent.push(ref.id);
      }
      if (alive) (setHits(out), setUnread(silent));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [doc, work.pages, work.ocr, search?.query]);
  const hit = search && hits.length ? hits[Math.min(search.index, hits.length - 1)] : null;
  useEffect(() => {
    if (hit) scrollToPage(hit.page);
  }, [hit?.page, hit?.k]);
  const stepSearch = (dir: 1 | -1) => setSearch((s) => (s && hits.length ? { ...s, index: (s.index + dir + hits.length) % hits.length } : s));

  // Selecting text in a page offers highlight / underline / strike-through along the selected lines.
  useEffect(() => {
    const onUp = () =>
      setTimeout(() => {
        const sel = getSelection();
        const range = sel && !sel.isCollapsed ? sel.getRangeAt(0) : null;
        const inText = range && !!range.startContainer.parentElement?.closest("[data-text-layer]");
        if (!range || !inText) return setTextSel(null);
        const surfaces = [...document.querySelectorAll<HTMLElement>("[data-page-surface]")].map((el) => ({ el, box: el.getBoundingClientRect() }));
        const rects = [...range.getClientRects()]
          .filter((r) => r.width > 1 && r.height > 1)
          .flatMap((r) => {
            const s = surfaces.find(({ box }) => r.left + r.width / 2 >= box.left && r.left + r.width / 2 <= box.right && r.top + r.height / 2 >= box.top && r.top + r.height / 2 <= box.bottom);
            return s ? [{ page: s.el.dataset.pageSurface!, x: (r.left - s.box.left) / scale, y: (r.top - s.box.top) / scale, w: r.width / scale, h: r.height / scale }] : [];
          });
        if (!rects.length) return setTextSel(null);
        const end = range.getBoundingClientRect();
        setTextSel({ rects, left: end.left + end.width / 2, top: end.top, text: sel!.toString() });
      });
    const onChange = () => getSelection()?.isCollapsed && setTextSel(null);
    document.addEventListener("pointerup", onUp);
    document.addEventListener("selectionchange", onChange);
    return () => {
      document.removeEventListener("pointerup", onUp);
      document.removeEventListener("selectionchange", onChange);
    };
  }, [scale]);
  const markup = (style: RectStyle) => {
    if (!textSel) return;
    const made: Item[] = textSel.rects.map((r) => {
      const h = style === "highlight" ? r.h : 1.2;
      const y = style === "highlight" ? r.y : style === "underline" ? r.y + r.h - 1.5 : r.y + r.h * 0.55 - 0.6;
      return { id: crypto.randomUUID(), page: r.page, kind: "rect", style, x: r.x, y, w: r.w, h };
    });
    setWork((w) => ({ ...w, items: [...w.items, ...made] }), `markup:${made[0].id}`);
    getSelection()?.removeAllRanges();
    setTextSel(null);
  };

  const followLink = async (l: { url?: string; dest?: unknown }, pageId: string) => {
    if (l.url) return openExternal(l.url);
    const from = work.pages.find((p) => p.id === pageId);
    const src = doc?.sources.find((s) => s.id === from?.source);
    if (!src) return;
    const index = await destIndex(src, l.dest);
    const to = work.pages.find((p) => p.source === src.id && p.index === index);
    if (to) scrollToPage(to.id);
  };

  const currentPage = () => {
    const top = mainRef.current?.getBoundingClientRect().top ?? 0;
    const el = [...document.querySelectorAll<HTMLElement>("[data-page-id]")].find((e) => e.getBoundingClientRect().bottom > top + 120);
    return el?.dataset.pageId ?? null;
  };

  const undo = () => (editableFocused() ? document.execCommand("undo") : (setEditingId(null), history.undo()));
  const redo = () => (editableFocused() ? document.execCommand("redo") : (setEditingId(null), history.redo()));

  // Quiet update check shortly after launch; Settings shows what is new and installs it.
  const [newVersion, setNewVersion] = useState<Update | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => {
      checkForUpdate()
        .then((u) => {
          if (!u) return;
          setNewVersion(u);
          toast(t("È disponibile la versione {version}", { version: u.version }), { duration: Infinity, cancel: { label: t("Più tardi"), onClick: () => {} }, action: { label: t("Vedi le novità"), onClick: () => setSettingsOpen(true) } });
        })
        .catch(() => {});
    }, 4000);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (saveOpen || task === "compress") ghostscriptReady().then(setGhostscript);
  }, [saveOpen, task]);

  // First launch shows the home tour, the first opened PDF the editor one; each runs once.
  const showEditor = !!doc && !inWriter;
  const hasFields = !!doc?.fields.length || work.items.some((i) => i.kind === "field");
  const bothOpen = !!doc && !!writer;
  const rightPanel = !!doc && (!!task || (stampsOpen && view === "editor"));
  useEffect(() => {
    const name: TourName | null = !doc && !inWriter ? "home" : showEditor && !sigOpen ? "editor" : null;
    if (!name || tour || tourSeen(name)) return;
    const timer = setTimeout(() => setTour(name), 600);
    return () => clearTimeout(timer);
  }, [!!doc, inWriter, sigOpen]);
  const startTour = () => setTour(showEditor ? "editor" : "home");

  const zoom = (dir: 1 | -1) =>
    setScale((s) => (dir > 0 ? (ZOOMS.find((z) => z > s + 0.001) ?? s) : ([...ZOOMS].reverse().find((z) => z < s - 0.001) ?? s)));
  const fitWidth = () => {
    if (!doc || !mainRef.current || !work.pages.length) return;
    const first = work.pages[0];
    const width = visibleSize(pageProxy(doc.sources, first), first).width;
    setScale(Math.min(3, Math.max(0.5, (mainRef.current.clientWidth - 160) / width)));
  };

  // Native menu and Finder integration call the newest handlers through this ref.
  const actions = useRef<MenuActions>(null!);
  actions.current = {
    newDocument: () => void newDocument(),
    open,
    openRecent: openPath,
    clearRecent: () => setRecent(clearRecent()),
    close: () => void closeDocument(),
    addPdf,
    addImages,
    compare: startCompare,
    save: () => (inWriter ? void saveWriter() : doc && save()),
    saveAs: () => (inWriter ? void saveWriter(true) : doc && setSaveOpen(true)),
    print: () => doc && print(),
    find: () => doc && (setView("editor"), setSearch((s) => s ?? { query: "", index: 0 })),
    view: (v) => doc && (setView(v), setSelectedId(null)),
    zoomIn: () => zoom(1),
    zoomOut: () => zoom(-1),
    fit: fitWidth,
    togglePanel: () => doc && setPanelOpen((o) => !o),
    toggleStamps: () => doc && (setTask(null), setStampsOpen((o) => !o)),
    task: (k) => void startTask(k),
    tool: (key) => (setView("editor"), tools.find((x) => x.key === key)!.pick()),
    settings: () => setSettingsOpen(true),
    signatures: () => setSigsOpen(true),
    batch: () => setBatchOpen(true),
    tour: startTour,
  };
  useEffect(() => {
    installMenu(() => actions.current, { hasDoc: !!doc && !inWriter, canSave: inWriter ? !!writer?.file : !!doc, recent, tools }).catch(() => {});
  }, [!!doc, inWriter, !!writer?.file, recent]);
  useEffect(() => onOpenedFiles((paths) => actions.current.openRecent(paths[0])), []);
  // Closing the window with unsaved changes asks first.
  const closeWindow = useRef(confirmDiscard);
  closeWindow.current = confirmDiscard;
  useEffect(() => {
    if (!isTauri()) return;
    const off = getCurrentWindow().onCloseRequested(async (e) => {
      if (!(await closeWindow.current("pdf", "writer"))) return e.preventDefault();
      const closing = await stopInstallToClose((cancellable) => {
        const title = t("Installazione di Ghostscript");
        if (cancellable) return ask(t("L'installazione è in corso. Se chiudi ora si interrompe."), { title, kind: "warning", okLabel: t("Interrompi e chiudi"), cancelLabel: t("Annulla") });
        return message(t("Il sistema sta installando: aspetta che finisca, poi potrai chiudere."), { title }).then(() => false);
      });
      if (!closing) e.preventDefault();
    });
    return () => void off.then((f) => f());
  }, []);

  const toolKey = (t: Tool) =>
    t.kind === "text"
      ? t.preset
        ? "date"
        : "text"
      : t.kind === "image"
        ? t.src === marks.check
          ? "check"
          : t.src === marks.cross
            ? "cross"
            : "image"
        : t.kind === "rect"
          ? t.style
          : t.kind === "shape"
            ? "shape"
            : t.kind;
  const tools: { key: string; label: string; shortcut: string; icon: React.ReactNode; pick: () => void }[] = [
    { key: "select", label: t("Seleziona"), shortcut: "V", icon: <MousePointer2 />, pick: () => setTool({ kind: "select" }) },
    { key: "text", label: t("Testo"), shortcut: "T", icon: <Type />, pick: () => setTool({ kind: "text" }) },
    { key: "date", label: t("Data di oggi"), shortcut: "D", icon: <CalendarDays />, pick: () => setTool({ kind: "text", preset: new Date().toLocaleDateString(locale) }) },
    { key: "sign", label: t("Firma"), shortcut: "S", icon: <PenLine />, pick: () => setSigOpen(true) },
    { key: "image", label: t("Immagine"), shortcut: "I", icon: <ImagePlus />, pick: pickImage },
    { key: "check", label: t("Spunta"), shortcut: "K", icon: <Check />, pick: () => setTool({ kind: "image", src: marks.check, ratio: 1, width: 14 }) },
    { key: "cross", label: t("Croce"), shortcut: "X", icon: <X />, pick: () => setTool({ kind: "image", src: marks.cross, ratio: 1, width: 14 }) },
    { key: "pen", label: t("Penna"), shortcut: "P", icon: <Pencil />, pick: () => setTool({ kind: "pen", color: "#1d3fa8", width: 1.5 }) },
    { key: "note", label: t("Commento"), shortcut: "C", icon: <MessageSquarePlus />, pick: () => setTool({ kind: "note" }) },
    { key: "highlight", label: t("Evidenzia"), shortcut: "H", icon: <Highlighter />, pick: () => setTool({ kind: "rect", style: "highlight" }) },
    { key: "cover", label: t("Copri con bianco"), shortcut: "E", icon: <Eraser />, pick: () => setTool({ kind: "rect", style: "cover" }) },
    { key: "redact", label: t("Oscura (rimuove il contenuto sotto)"), shortcut: "R", icon: <EyeOff />, pick: () => setTool({ kind: "rect", style: "redact" }) },
  ];
  const toolButton = (key: string) => {
    const t = tools.find((x) => x.key === key)!;
    return (
      <ToolButton key={t.key} label={t.label} shortcut={t.shortcut} side="top" active={toolKey(tool) === t.key} onClick={t.pick}>
        {t.icon}
      </ToolButton>
    );
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = editableFocused();
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      // In the desktop app these come through the native menu; this covers the browser build.
      if (mod && e.shiftKey && k === "s") (e.preventDefault(), actions.current.saveAs());
      else if (mod && k === "s") (e.preventDefault(), actions.current.save());
      else if (mod && e.key === ",") (e.preventDefault(), setSettingsOpen(true));
      else if (mod && k === "o") (e.preventDefault(), open());
      else if (mod && k === "n") (e.preventDefault(), newDocument());
      // The writer has its own undo, shortcuts and tools.
      else if (inWriter) return;
      else if (mod && k === "p") (e.preventDefault(), actions.current.print());
      else if (mod && k === "f") (e.preventDefault(), actions.current.find());
      else if (mod && k === "z" && !typing) (e.preventDefault(), e.shiftKey ? redo() : undo());
      else if (mod && (e.key === "=" || e.key === "+")) (e.preventDefault(), zoom(1));
      else if (mod && e.key === "-") (e.preventDefault(), zoom(-1));
      else if (mod && e.key === "0") (e.preventDefault(), fitWidth());
      else if (typing || view !== "editor" || !doc || mod || e.altKey) return;
      else if ((e.key === "Delete" || e.key === "Backspace") && selectedId) remove(selectedId);
      else if (e.key === "Escape") (setTool({ kind: "select" }), setSelectedId(null), setSearch(null));
      else tools.find((t) => t.shortcut.toLowerCase() === k)?.pick();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <TooltipProvider delay={500}>
      <div
        className="relative h-screen overflow-hidden bg-canvas text-foreground"
        onDragOver={dragOver}
        onDrop={(e) => {
          e.preventDefault();
          setDropping(false);
          if (e.dataTransfer.files.length) ingest([...e.dataTransfer.files]).catch((err) => toast.error(t("Operazione non riuscita: {error}", { error: String((err as Error).message ?? err) })));
        }}
      >
        {/* Panels stand beside the pages, not over them; in a small window the left one floats above. */}
        <main ref={mainRef} className={cn("canvas-scroll absolute inset-0 isolate overflow-auto", rightPanel && "right-[300px]", doc && panelOpen && "min-[1000px]:left-[300px]")}>
          {!doc ? (
            <EmptyState onOpen={open} recent={recent} onRecent={openPath} />
          ) : view === "pages" ? (
            <PagesView
              sources={doc.sources}
              pages={work.pages}
              content={pageContent}
              onPages={setPages}
              onAddPdf={addPdf}
              onAddImages={addImages}
              onExtract={extract}
              onSplit={split}
              onExportImages={exportImages}
              onBlank={insertBlank}
              onDuplicate={duplicate}
              onClean={cleanScans}
              onOcr={recognise}
            />
          ) : (
            <div className="flex min-w-fit flex-col items-center gap-8 px-20 pt-20 pb-32" onPointerDown={(e) => e.target === e.currentTarget && setSelectedId(null)}>
              {work.pages.map((ref, i) => {
                const page = pageProxy(doc.sources, ref);
                const { width, height } = visibleSize(page, ref);
                return (
                  <NearPage key={ref.id} id={ref.id} number={i + 1} width={width * scale} height={height * scale}>
                    {(near) => (
                      <PdfPage
                        pageRef={ref}
                        page={page}
                        scale={scale}
                        drawn={near}
                        {...pageContent(ref)}
                        tool={tool}
                        selectedId={selectedId}
                        editingId={editingId}
                        words={work.ocr[ref.id]}
                        query={search?.query ?? ""}
                        activeMatch={hit?.page === ref.id ? hit.k : null}
                        nextFieldName={nextFieldName}
                        onSelect={setSelectedId}
                        onEdit={endEdit}
                        onAdd={add}
                        onChange={update}
                        onRemove={remove}
                        onField={(name, v) => setWork((w) => ({ ...w, edits: { ...w.edits, [name]: v } }), `field:${name}`)}
                        onLink={(l) => followLink(l, ref.id)}
                      />
                    )}
                  </NearPage>
                );
              })}
            </div>
          )}
        </main>

        {/* Kept mounted while the PDF is on screen, so switching back keeps the cursor and the undo history. */}
        {writer && (
          <div className={cn("absolute inset-0 bg-canvas", !inWriter && "hidden")}>
            <Suspense>
              <WriterView ref={writerRef} file={writer.file} onChange={(file) => setWriter((w) => w && { ...w, file })} onExportPdf={exportWriterPdf} />
            </Suspense>
          </div>
        )}

        {/* The macOS title bar is hidden, so this strip behind the top capsules moves the window; double click zooms it like a native one. */}
        {MAC_WINDOW && (
          <div
            className="absolute inset-x-0 top-0 h-[60px] border-b border-border/60 bg-canvas/80 backdrop-blur-md"
            onMouseDown={(e) => {
              if (e.button !== 0 || e.target !== e.currentTarget) return;
              const win = getCurrentWindow();
              void (e.detail === 2 ? win.toggleMaximize() : win.startDragging());
            }}
          />
        )}

        <div className={cn("pointer-events-none absolute top-2.5 flex items-center gap-2", MAC_WINDOW ? "left-[84px]" : "left-3")}>
          <FloatBar>
            {(doc || inWriter) && (
              <>
                <div data-tour="home" className={cn("flex", bothOpen && "max-[1000px]:hidden")}>
                  <ToolButton label={t("Chiudi e torna alla home")} onClick={closeDocument}>
                    <House />
                  </ToolButton>
                </div>
                <BarDivider />
              </>
            )}
            {doc && !inWriter && (
              <>
                <ToolButton label={t("Indice e allegati")} active={panelOpen} onClick={() => setPanelOpen((o) => !o)}>
                  <PanelLeft />
                </ToolButton>
                <BarDivider />
              </>
            )}
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <button data-tour="menu" className="inline-flex h-8 max-w-56 items-center max-[1160px]:max-w-32 max-[800px]:max-w-24 gap-1.5 rounded-full px-2.5 text-[13px] font-medium outline-none transition-[background-color] duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring data-[popup-open]:bg-accent" />
                }
              >
                <span className="truncate">{inWriter ? writer.name : doc ? doc.name : "PDF Toolkit"}</span>
                {(inWriter ? writerDirty : dirty) && <span aria-label={t("Modifiche non salvate")} className="size-1.5 shrink-0 rounded-full bg-muted-foreground" />}
                <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" />
              </DropdownMenuTrigger>
              <DropdownMenuContent align="start" sideOffset={8} className="min-w-60">
                <DropdownMenuItem onClick={newDocument}>
                  <FilePen /> {t("Nuovo documento")}
                  <DropdownMenuShortcut>⌘N</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={open}>
                  <FileUp /> {t("Apri…")}
                  <DropdownMenuShortcut>⌘O</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger disabled={!recent.length}>
                    <Clock /> {t("Apri recenti")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-56">
                    {recent.map((r) => (
                      <DropdownMenuItem key={r.path} onClick={() => openPath(r.path)} title={r.path}>
                        {r.name}
                      </DropdownMenuItem>
                    ))}
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => setRecent(clearRecent())}>{t("Cancella elenco")}</DropdownMenuItem>
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSub>
                  <DropdownMenuSubTrigger>
                    <Zap /> {t("Azioni")}
                  </DropdownMenuSubTrigger>
                  <DropdownMenuSubContent className="min-w-52">
                    {TASKS.map(({ task: k, title, icon: Icon }) => (
                      <DropdownMenuItem key={k} onClick={() => startTask(k)}>
                        <Icon /> {title}
                      </DropdownMenuItem>
                    ))}
                  </DropdownMenuSubContent>
                </DropdownMenuSub>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!doc || inWriter} onClick={addPdf}>
                  <FilePlus2 /> {t("Aggiungi PDF…")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={inWriter} onClick={addImages}>
                  <Images /> {doc ? t("Aggiungi immagini…") : t("Crea PDF da immagini…")}
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!doc || inWriter} onClick={startCompare}>
                  <GitCompare /> {t("Confronta con…")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={inWriter ? !writer : !doc} onClick={closeDocument}>
                  <House /> {t("Chiudi e torna alla home")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={inWriter ? !writer.file : !doc} onClick={actions.current.save}>
                  <Save /> {t("Salva")}
                  <DropdownMenuShortcut>⌘S</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={inWriter ? !writer.file : !doc} onClick={actions.current.saveAs}>
                  <FileDown /> {t("Salva come…")}
                  <DropdownMenuShortcut>⇧⌘S</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuItem disabled={!doc || inWriter} onClick={print}>
                  <Printer /> {t("Stampa…")}
                  <DropdownMenuShortcut>⌘P</DropdownMenuShortcut>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => setSigsOpen(true)}>
                  <Signature /> {t("Le mie firme…")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={startTour}>
                  <Compass /> {t("Tour dell'app")}
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setSettingsOpen(true)}>
                  <Settings /> {t("Impostazioni…")}
                  <DropdownMenuShortcut>⌘,</DropdownMenuShortcut>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
            {!doc && !inWriter && (
              <>
                <BarDivider />
                <div data-tour="files" className="flex gap-0.5">
                  <ToolButton label={t("Apri…")} shortcut="⌘O" onClick={open}>
                    <FileUp />
                  </ToolButton>
                  <ToolButton label={t("Nuovo documento")} shortcut="⌘N" onClick={newDocument}>
                    <FilePen />
                  </ToolButton>
                  <ToolButton label={t("Crea PDF da immagini…")} onClick={addImages}>
                    <Images />
                  </ToolButton>
                </div>
                <BarDivider />
                <div data-tour="tasks" className="flex gap-0.5">
                {TASKS.map(({ task: k, title, icon: Icon }) => (
                  <button
                    key={k}
                    title={title}
                    aria-label={title}
                    onClick={() => startTask(k)}
                    className="inline-flex h-8 shrink-0 items-center gap-1.5 rounded-full px-2.5 text-[13px] font-medium text-foreground/80 outline-none transition-[background-color,color,scale] duration-150 hover:bg-accent hover:text-foreground active:scale-[0.96] focus-visible:ring-2 focus-visible:ring-ring [&_svg]:size-4 [&_svg]:stroke-[1.75]"
                  >
                    <Icon /> <span className={cn("hidden", /de|fr/.test(lang) ? "min-[1400px]:inline" : "xl:inline")}>{title}</span>
                  </button>
                ))}
                </div>
                <BarDivider />
                <ToolButton label={t("Più file insieme…")} onClick={() => setBatchOpen(true)}>
                  <Layers />
                </ToolButton>
              </>
            )}
            {bothOpen && (
              <>
                <BarDivider />
                <Segmented
                  iconsOnly
                  value={mode}
                  onChange={setMode}
                  options={[
                    { value: "pdf", label: "PDF", icon: <FileText /> },
                    { value: "writer", label: t("Documento"), icon: <FilePen /> },
                  ]}
                />
              </>
            )}
            {doc && !inWriter && (
              <>
                <BarDivider />
                <div data-tour="view" className="flex">
                <Segmented
                  iconsOnly={bothOpen}
                  value={view}
                  onChange={(v) => (setView(v), setSelectedId(null))}
                  options={[
                    { value: "editor", label: t("Modifica"), icon: <SquarePen /> },
                    { value: "pages", label: t("Pagine"), icon: <LayoutGrid /> },
                  ]}
                />
                </div>
                <BarDivider />
                <ToolButton label={t("Annulla")} shortcut="⌘Z" disabled={!history.canUndo} onClick={undo}>
                  <Undo2 />
                </ToolButton>
                <ToolButton label={t("Ripeti")} shortcut="⇧⌘Z" disabled={!history.canRedo} onClick={redo}>
                  <Redo2 />
                </ToolButton>
                <BarDivider />
                <div data-tour="actions" className="flex gap-0.5">
                <ToolMenu
                  label={t("Azioni")}
                  icon={<Zap />}
                  side="bottom"
                  items={[...TASKS.map(({ task: k, title, icon: Icon }) => ({ label: title, icon: <Icon />, onPick: () => void startTask(k) })), { label: t("Confronta con…"), icon: <GitCompare />, onPick: startCompare }, { label: t("Più file insieme…"), icon: <Layers />, onPick: () => setBatchOpen(true) }]}
                />
                <div className={cn("flex", bothOpen && "max-[1000px]:hidden")}>
                  <ToolMenu
                    label={t("Aggiungi")}
                    icon={<FilePlus2 />}
                    side="bottom"
                    items={[
                      { label: t("Aggiungi PDF…"), icon: <FilePlus2 />, onPick: addPdf },
                      { label: t("Aggiungi immagini…"), icon: <Images />, onPick: addImages },
                    ]}
                  />
                </div>
                </div>
              </>
            )}
          </FloatBar>
        </div>

        {(inWriter ? !!writer.file : !!doc) && (
          <div className="pointer-events-none absolute top-2.5 right-3 flex items-center gap-2">
            <FloatBar>
              {!inWriter && view === "editor" && (
                <>
                  <ToolButton label={t("Cerca")} shortcut="⌘F" active={!!search} onClick={() => setSearch((s) => (s ? null : { query: "", index: 0 }))}>
                    <Search />
                  </ToolButton>
                  <ToolButton label={t("Timbri, intestazione e piè di pagina")} active={stampsOpen} onClick={actions.current.toggleStamps}>
                    <Stamp />
                  </ToolButton>
                  <BarDivider />
                  <ToolButton label={t("Riduci")} shortcut="⌘−" className="max-[1000px]:hidden" onClick={() => zoom(-1)}>
                    <Minus />
                  </ToolButton>
                  <button
                    onClick={fitWidth}
                    title={t("Adatta alla larghezza (⌘0)")}
                    className="h-8 min-w-12 rounded-full px-1 max-[1000px]:hidden text-[13px] font-medium tabular-nums outline-none transition-[background-color] duration-150 hover:bg-accent focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <TextMorph>{`${Math.round(scale * 100)}%`}</TextMorph>
                  </button>
                  <ToolButton label={t("Ingrandisci")} shortcut="⌘+" className="max-[1000px]:hidden" onClick={() => zoom(1)}>
                    <Plus />
                  </ToolButton>
                  <BarDivider />
                </>
              )}
              {!inWriter && (
                <ToolButton label={t("Stampa…")} shortcut="⌘P" className="max-[1000px]:hidden" disabled={busy} onClick={print}>
                  <Printer />
                </ToolButton>
              )}
              {aiActive && (
                <span className="float-enter flex h-8 items-center gap-1.5 px-2 text-xs font-medium text-ink" role="status">
                  <Sparkles className="size-4 animate-pulse stroke-[1.75]" /> {t("Assistente AI")}
                </span>
              )}
              {inWriter && writerDirty && !busy && (
                <Button variant="ghost" className="h-8 rounded-full px-3" onClick={discardWriter} title={writer.saved ? t("Torna all'ultima versione salvata") : t("Chiudi il documento senza salvarlo")}>
                  {t("Scarta")}
                </Button>
              )}
              <Button
                data-tour="save"
                className="h-8 rounded-full px-3.5"
                onClick={actions.current.save}
                disabled={busy}
                title={(inWriter ? writer.path : doc?.path) ? t("Sovrascrive {name} (⌘S)", { name: inWriter ? `${writer.name}.lptk` : doc!.name }) : t("Scegli dove salvare (⌘S)")}
              >
                {busy ? <Loader2 className="animate-spin" /> : saved && <Check />}
                <TextMorph>{busy ? t("Attendi…") : saved ? t("Salvato") : t("Salva")}</TextMorph>
              </Button>
            </FloatBar>
          </div>
        )}

        {!doc && !inWriter && (
          <div className="pointer-events-none absolute top-2.5 right-3">
            <FloatBar>
              <div data-tour="signatures" className="flex">
                <ToolButton label={t("Le mie firme…")} onClick={() => setSigsOpen(true)}>
                  <Signature />
                </ToolButton>
              </div>
              <ToolButton label={t("Tour dell'app")} onClick={startTour}>
                <Compass />
              </ToolButton>
              <BarDivider />
              <ToolButton label={t("Impostazioni…")} shortcut="⌘," onClick={() => setSettingsOpen(true)}>
                <Settings />
              </ToolButton>
            </FloatBar>
          </div>
        )}

        {!inWriter && doc && view === "editor" && search && (
          <div className="pointer-events-none absolute top-[60px] inset-x-0 flex justify-center">
            <SearchBar query={search.query} onQuery={(query) => setSearch({ query, index: 0 })} total={hits.length} index={Math.min(search.index, Math.max(0, hits.length - 1))} onStep={stepSearch} onClose={() => setSearch(null)} busy={busy} onRead={!hits.length && unread.length ? () => void recognise(unread) : undefined} />
          </div>
        )}

        {!inWriter && doc && view === "editor" && (
          <div className="pointer-events-none absolute inset-x-0 bottom-4 flex justify-center">
            <FloatBar role="toolbar" aria-label={t("Strumenti")} data-tour="tools">
              {["select", "text", "date"].map(toolButton)}
              <BarDivider />
              {toolButton("sign")}
              {toolButton("image")}
              <ToolMenu
                label={t("Timbro")}
                icon={<BadgeCheck />}
                items={[
                  ...STAMP_PRESETS.map((p) => ({ label: p.label, onPick: () => placeImage(stampDataUrl(p.label, p.color).src, 150, t("Clicca sulla pagina dove vuoi il timbro")) })),
                  { label: t("Ricevuto il {date}", { date: new Date().toLocaleDateString(locale) }), onPick: () => placeImage(stampDataUrl(t("Ricevuto il {date}", { date: new Date().toLocaleDateString(locale) }), "#1d3fa8").src, 190, t("Clicca sulla pagina dove vuoi il timbro")) },
                ]}
              />
              {["check", "cross"].map(toolButton)}
              <BarDivider />
              {toolButton("pen")}
              <ToolMenu
                label={t("Forme")}
                icon={<Shapes />}
                active={tool.kind === "shape"}
                items={[
                  { label: t("Linea"), icon: <Slash />, onPick: () => setTool({ kind: "shape", shape: "line" }) },
                  { label: t("Freccia"), icon: <ArrowRight />, onPick: () => setTool({ kind: "shape", shape: "arrow" }) },
                  { label: t("Rettangolo"), icon: <Square />, onPick: () => setTool({ kind: "shape", shape: "rect" }) },
                  { label: t("Ellisse"), icon: <Circle />, onPick: () => setTool({ kind: "shape", shape: "ellipse" }) },
                ]}
              />
              {toolButton("note")}
              <BarDivider />
              {["highlight", "cover", "redact"].map(toolButton)}
              <BarDivider />
              <ToolMenu
                label={t("Campo modulo")}
                icon={<FormInput />}
                active={tool.kind === "field"}
                items={[
                  { label: t("Campo di testo"), icon: <TextCursorInput />, onPick: () => setTool({ kind: "field", field: "text" }) },
                  { label: t("Casella di spunta"), icon: <SquareCheck />, onPick: () => setTool({ kind: "field", field: "checkbox" }) },
                ]}
              />
            </FloatBar>
          </div>
        )}

        {!inWriter && textSel && view === "editor" && (
          <div className="pointer-events-none fixed z-30 -translate-x-1/2" style={{ left: textSel.left, top: Math.max(8, textSel.top - 52) }}>
            <FloatBar onPointerDown={(e) => e.preventDefault()}>
              <ToolButton label={t("Evidenzia")} side="top" onClick={() => markup("highlight")}>
                <Highlighter />
              </ToolButton>
              <ToolButton label={t("Sottolinea")} side="top" onClick={() => markup("underline")}>
                <Underline />
              </ToolButton>
              <ToolButton label={t("Barra")} side="top" onClick={() => markup("strike")}>
                <Strikethrough />
              </ToolButton>
              <BarDivider />
              <ToolButton
                label={t("Copia")}
                shortcut="⌘C"
                side="top"
                onClick={() => {
                  navigator.clipboard.writeText(textSel.text).then(() => toast(t("Testo copiato")));
                  setTextSel(null);
                }}
              >
                <CopyIcon />
              </ToolButton>
            </FloatBar>
          </div>
        )}

        {!inWriter && doc && task && (
          <TaskPanel
            key={task}
            task={task}
            busy={busy}
            ghostscript={ghostscript}
            pages={work.pages.length}
            size={doc.sources.reduce((n, s) => n + s.bytes.length, 0)}
            ocrPages={work.pages.filter((p) => work.ocr[p.id]).length}
            hasFields={hasFields}
            signatures={loadSignatures()}
            onNewSignature={() => setSigOpen(true)}
            onManageSignatures={() => setSigsOpen(true)}
            canRepeat={work.pages.length > 1 && work.items.some((i) => i.id === selectedId && i.kind === "image")}
            onRepeat={() => selectedId && repeatOnAllPages(selectedId)}
            items={work.items}
            onRedact={redactMatches}
            onPlaceSignature={(src) => placeImage(src, 160, t("Clicca sulla pagina dove vuoi la firma"))}
            onDate={tools.find((x) => x.key === "date")!.pick}
            onText={tools.find((x) => x.key === "text")!.pick}
            onAddPdf={addPdf}
            onOcr={() => recognise(work.pages.map((p) => p.id))}
            onCompress={compressAndSave}
            onSave={() => void saveCopy()}
            onClose={() => setTask(null)}
          />
        )}
        {!inWriter && doc && view === "editor" && stampsOpen && !task && <StampsPanel stamps={work.stamps} onStamps={(s) => setWork((w) => ({ ...w, stamps: s }), "stamps")} onClose={() => setStampsOpen(false)} />}
        {!inWriter && doc && panelOpen && (
          <SidePanel
            base={doc.sources[0]}
            pages={work.pages}
            bookmarks={bookmarks}
            currentPage={currentPage()}
            attachments={work.attachments}
            onBookmarks={(b) => setWork((w) => ({ ...w, bookmarks: b }), "bookmarks")}
            onAttachments={(a) => setWork((w) => ({ ...w, attachments: a }), "attachments")}
            onGo={(id) => (setView("editor"), setTimeout(() => scrollToPage(id)))}
            onClose={() => setPanelOpen(false)}
          />
        )}
        {!inWriter && doc && compare && compareSides && <ComparePanel leftName={doc.name} left={compareSides.left} rightName={compare.name} right={compareSides.right} onClose={() => setCompare(null)} />}

        <SignatureDialog open={sigOpen} onOpenChange={setSigOpen} onPick={(src) => placeImage(src, 160, t("Clicca sulla pagina dove vuoi la firma"))} />
        <SignatureDialog manage open={sigsOpen} onOpenChange={setSigsOpen} />
        <BatchDialog open={batchOpen} onOpenChange={setBatchOpen} />
        {tour && <Tour name={tour} onDone={() => setTour(null)} />}
        <SaveDialog open={saveOpen} onOpenChange={setSaveOpen} options={options} onOptions={setOptions} onSave={saveAs} ghostscript={ghostscript} />
        <GhostscriptDialog />
        <SettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} update={newVersion} mayLeave={() => confirmDiscard("pdf", "writer")} company={<CompanySettings />} />
        <PasswordDialog
          request={pwRequest?.name ?? null}
          onAnswer={(p) => {
            pwRequest?.resolve(p);
            setPwRequest(null);
          }}
        />
        {dropping && (
          <div role="status" className="pointer-events-none absolute inset-2 z-40 flex items-center justify-center rounded-[14px] border-2 border-dashed border-ink bg-ink/5">
            <p className="float-surface max-w-[80%] truncate rounded-full px-4 py-2 text-[13px] font-medium">{adding ? t("Rilascia per aggiungere le pagine in fondo a «{name}»", { name: doc.name }) : t("Rilascia per aprire")}</p>
          </div>
        )}
        {/* Out of the way of the search bar and of the match it shows. */}
        <Toaster position={search ? "bottom-center" : "top-center"} offset={search ? 72 : 60} />
      </div>
    </TooltipProvider>
  );
}
