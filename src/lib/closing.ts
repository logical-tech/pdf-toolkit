import { isTauri } from "@tauri-apps/api/core";
import { message } from "@tauri-apps/plugin-dialog";
import { t } from "@/lib/i18n";

/** What is open: its name, whether it has unsaved changes, and how to save it; `save` answers false when nothing was saved. */
export type Open = { name: string; dirty: boolean; save: () => Promise<boolean> };

/** Asks about the unsaved changes of what is about to close, one at a time. False keeps everything open. */
export async function mayClose(closing: (() => Open)[]): Promise<boolean> {
  for (const open of closing) {
    const { name, dirty } = open();
    if (!dirty) continue;
    if (!isTauri()) {
      if (!window.confirm(t("Le modifiche non salvate andranno perse. Continuare?"))) return false;
      continue;
    }
    const buttons = { yes: t("Salva"), no: t("Non salvare"), cancel: t("Annulla") };
    const answer = await message(t("Se non le salvi, le modifiche andranno perse."), { title: t("Salvare le modifiche a «{name}»?", { name }), kind: "warning", buttons });
    if (answer === buttons.yes ? !(await open().save()) : answer !== buttons.no) return false;
  }
  return true;
}
