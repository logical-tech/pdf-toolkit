import { isTauri } from "@tauri-apps/api/core";
import { Menu, MenuItem, PredefinedMenuItem, Submenu } from "@tauri-apps/api/menu";
import { getCurrentWindow } from "@tauri-apps/api/window";
import type { Recent } from "@/lib/desktop";
import { t } from "@/lib/i18n";
import { TASKS, type Task } from "@/components/TaskPanel";

export type MenuActions = {
  newDocument: () => void;
  open: () => void;
  openRecent: (path: string) => void;
  clearRecent: () => void;
  close: () => void;
  addPdf: () => void;
  addImages: () => void;
  compare: () => void;
  save: () => void;
  saveAs: () => void;
  print: () => void;
  find: () => void;
  view: (v: "editor" | "pages") => void;
  zoomIn: () => void;
  zoomOut: () => void;
  fit: () => void;
  togglePanel: () => void;
  toggleStamps: () => void;
  settings: () => void;
  task: (k: Task) => void;
  tool: (key: string) => void;
  signatures: () => void;
  batch: () => void;
  tour: () => void;
};

// The native menu bar (HIG: every command reachable from it). Actions read through a getter so the menu,
// built once per document state, always calls the current handlers.
// `hasDoc`: a PDF is open in the PDF editor; `canSave`: whatever is on screen (PDF or document) can be saved.
export async function installMenu(get: () => MenuActions, state: { hasDoc: boolean; canSave: boolean; recent: Recent[]; tools: { key: string; label: string }[] }) {
  if (!isTauri()) return;
  const item = (text: string, action: (a: MenuActions) => void, accelerator?: string, enabled = true) =>
    MenuItem.new({ text, accelerator, enabled, action: () => action(get()) });
  const sep = () => PredefinedMenuItem.new({ item: "Separator" });
  const doc = state.hasDoc;

  const app = await Submenu.new({
    text: "PDF Toolkit",
    items: [
      await PredefinedMenuItem.new({ item: { About: { name: "PDF Toolkit" } }, text: t("Informazioni su PDF Toolkit") }),
      await sep(),
      await item(t("Impostazioni…"), (a) => a.settings(), "CmdOrCtrl+,"),
      await item(t("Le mie firme…"), (a) => a.signatures()),
      await sep(),
      await PredefinedMenuItem.new({ item: "Services", text: t("Servizi") }),
      await sep(),
      await PredefinedMenuItem.new({ item: "Hide", text: t("Nascondi PDF Toolkit") }),
      await PredefinedMenuItem.new({ item: "HideOthers", text: t("Nascondi altre") }),
      await PredefinedMenuItem.new({ item: "ShowAll", text: t("Mostra tutte") }),
      await sep(),
      // Not the predefined Quit: that skips the unsaved-changes prompt on window close.
      await item(t("Esci da PDF Toolkit"), () => void getCurrentWindow().close(), "CmdOrCtrl+Q"),
    ],
  });

  const recent = await Submenu.new({
    text: t("Apri recenti"),
    enabled: state.recent.length > 0,
    items: [...(await Promise.all(state.recent.map((r) => item(r.name, (a) => a.openRecent(r.path))))), await sep(), await item(t("Cancella elenco"), (a) => a.clearRecent())],
  });

  const file = await Submenu.new({
    text: t("File"),
    items: [
      await item(t("Nuovo documento"), (a) => a.newDocument(), "CmdOrCtrl+N"),
      await item(t("Apri…"), (a) => a.open(), "CmdOrCtrl+O"),
      recent,
      await sep(),
      await item(t("Aggiungi PDF…"), (a) => a.addPdf(), undefined, doc),
      await item(doc ? t("Aggiungi immagini…") : t("Crea PDF da immagini…"), (a) => a.addImages()),
      await item(t("Confronta con un altro PDF…"), (a) => a.compare(), undefined, doc),
      await sep(),
      await item(t("Salva"), (a) => a.save(), "CmdOrCtrl+S", state.canSave),
      await item(t("Salva come…"), (a) => a.saveAs(), "CmdOrCtrl+Shift+S", state.canSave),
      await sep(),
      await item(t("Stampa…"), (a) => a.print(), "CmdOrCtrl+P", doc),
      await sep(),
      await item(t("Chiudi documento"), (a) => a.close(), undefined, state.canSave),
      await PredefinedMenuItem.new({ item: "CloseWindow", text: t("Chiudi finestra") }),
    ],
  });

  // Native Undo/Redo so text fields keep their own history; outside a field the page's keydown handler
  // takes ⌘Z first (WebKit offers key equivalents to the page before the menu) and runs the app's undo.
  const edit = await Submenu.new({
    text: t("Modifica"),
    items: [
      await PredefinedMenuItem.new({ item: "Undo", text: t("Annulla") }),
      await PredefinedMenuItem.new({ item: "Redo", text: t("Ripeti") }),
      await sep(),
      await PredefinedMenuItem.new({ item: "Cut", text: t("Taglia") }),
      await PredefinedMenuItem.new({ item: "Copy", text: t("Copia") }),
      await PredefinedMenuItem.new({ item: "Paste", text: t("Incolla") }),
      await PredefinedMenuItem.new({ item: "SelectAll", text: t("Seleziona tutto") }),
      await sep(),
      await item(t("Trova…"), (a) => a.find(), "CmdOrCtrl+F", doc),
    ],
  });

  const view = await Submenu.new({
    text: t("Vista"),
    items: [
      await item(t("Modifica"), (a) => a.view("editor"), "CmdOrCtrl+1", doc),
      await item(t("Pagine"), (a) => a.view("pages"), "CmdOrCtrl+2", doc),
      await sep(),
      await item(t("Indice e allegati"), (a) => a.togglePanel(), "CmdOrCtrl+Alt+1", doc),
      await item(t("Timbri"), (a) => a.toggleStamps(), "CmdOrCtrl+Alt+2", doc),
      await sep(),
      await item(t("Ingrandisci"), (a) => a.zoomIn(), "CmdOrCtrl+=", doc),
      await item(t("Riduci"), (a) => a.zoomOut(), "CmdOrCtrl+-", doc),
      await item(t("Adatta alla larghezza"), (a) => a.fit(), "CmdOrCtrl+0", doc),
      await sep(),
      await PredefinedMenuItem.new({ item: "Fullscreen", text: t("Schermo intero") }),
    ],
  });

  const actions = await Submenu.new({
    text: t("Azioni"),
    items: [...(await Promise.all(TASKS.map((x) => item(`${x.task === "ocr" ? t("Rendi ricercabile (OCR)") : x.title}…`, (a) => a.task(x.task))))), await sep(), await item(t("Più file insieme…"), (a) => a.batch())],
  });

  const tools = await Submenu.new({
    text: t("Strumenti"),
    items: await Promise.all(state.tools.map((x) => item(x.label, (a) => a.tool(x.key), undefined, doc))),
  });

  const windowMenu = await Submenu.new({
    text: t("Finestra"),
    items: [await PredefinedMenuItem.new({ item: "Minimize", text: t("Contrai") }), await PredefinedMenuItem.new({ item: "Maximize", text: t("Ridimensiona") })],
  });

  const help = await Submenu.new({ text: t("Aiuto"), items: [await item(t("Tour dell'app"), (a) => a.tour())] });

  const menu = await Menu.new({ items: [app, file, edit, view, tools, actions, windowMenu, help] });
  await menu.setAsAppMenu();
  // Its search field finds a command by name in every menu, whatever language the system uses.
  if (/Mac/.test(navigator.userAgent)) await help.setAsHelpMenuForNSApp();
}

// Undo/redo from the menu: inside a text field defer to the field's own history.
export function editableFocused() {
  const el = document.activeElement as HTMLElement | null;
  return !!el && (el.isContentEditable || /INPUT|TEXTAREA|SELECT/.test(el.tagName));
}
