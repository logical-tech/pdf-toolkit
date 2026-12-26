import { isTauri } from "@tauri-apps/api/core";
import { message } from "@tauri-apps/plugin-dialog";
import { t } from "@/lib/i18n";

/** What is open: something that tells one document from another, its name, whether it has unsaved changes, and how to save it; `save` answers false when nothing was saved. */
export type Open = { key: unknown; name: string; dirty: boolean; save: () => Promise<boolean> };

let asking = false;

/** Asks about the unsaved changes of what is about to close, one at a time. False keeps everything open, and so does a question already on screen: `onAsking` tells the user. */
export async function mayClose(closing: (() => Open)[], onAsking: () => void): Promise<boolean> {
  if (asking) return onAsking(), false;
  asking = true;
  try {
    for (const open of closing) {
      for (let asked = open(); asked.dirty; asked = open()) {
        if (!isTauri()) {
          if (!window.confirm(t("Le modifiche non salvate andranno perse. Continuare?"))) return false;
          break;
        }
        const buttons = { yes: t("Salva"), no: t("Non salvare"), cancel: t("Annulla") };
        const answer = await message(t("Se non le salvi, le modifiche andranno perse."), { title: t("Salvare le modifiche a «{name}»?", { name: asked.name }), kind: "warning", buttons });
        if (answer !== buttons.yes && answer !== buttons.no) return false;
        if (open().key !== asked.key) continue; // another document took its place: the answer was not about this one
        if (answer === buttons.yes && !(await open().save())) return false;
        break;
      }
    }
    return true;
  } finally {
    asking = false;
  }
}

/** Opens one file at a time. Of those that arrive meanwhile the last one opens next, unless the first was refused: then `onSkipped` names it. */
export function openInTurn(open: (path: string) => Promise<boolean>, onSkipped: (path: string) => void) {
  let waiting: string[] = [];
  let opening = false;
  return async (path: string) => {
    waiting = [path];
    if (opening) return;
    opening = true;
    try {
      while (waiting.length) {
        const [next] = waiting;
        waiting = [];
        if (await open(next)) continue;
        waiting.forEach(onSkipped);
        waiting = [];
      }
    } finally {
      opening = false;
    }
  };
}
