import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { t } from "./i18n.ts";

export type GhostscriptStatus = {
  path: string | null;
  version: string | null;
  ours: boolean;
  problem: "broken" | "outdated" | null;
  source: "artifex" | "homebrew" | "packages" | "manual";
  command: string | null;
  os: string;
  builds: boolean;
  download_bytes: number;
};
export type InstallProgress = { download: number } | { install: string } | "permission";
type InstallError = { code: "cancelled" | "denied" | "network" | "hash" | "foreign" | "failed"; detail?: string };

export const ghostscriptReady = () => (isTauri() ? invoke<boolean>("ghostscript_ready") : Promise.resolve(false));
export const ghostscriptStatus = () => invoke<GhostscriptStatus>("ghostscript_status");
export const cancelInstall = () => invoke("ghostscript_cancel");
export const removeGhostscript = () => invoke("ghostscript_remove");

/** Homebrew stops like with Ctrl-C and a download just ends; what runs as administrator cannot be stopped from here. */
export const canCancel = (source: GhostscriptStatus["source"], progress: InstallProgress | null) => source === "homebrew" || (source === "artifex" && progress !== "permission");

let running: { cancellable: boolean; done: Promise<unknown> } | null = null;

export async function installGhostscript(source: GhostscriptStatus["source"], onProgress: (p: InstallProgress) => void) {
  const progress = new Channel<InstallProgress>((p) => {
    if (running) running.cancellable = canCancel(source, p);
    onProgress(p);
  });
  await trackInstall(invoke("ghostscript_install", { progress }), canCancel(source, null));
}

export async function trackInstall(done: Promise<unknown>, cancellable: boolean) {
  running = { cancellable, done };
  await done.finally(() => (running = null));
}

/** Before the window closes: an install must end or stop cleanly first. False keeps the window open. */
export async function stopInstallToClose(confirm: (cancellable: boolean) => Promise<boolean>, cancel: () => Promise<unknown> = cancelInstall) {
  if (!running) return true;
  const ok = await confirm(running.cancellable);
  if (!running) return true;
  if (!ok || !running.cancellable) return false;
  const { done } = running;
  await cancel();
  await done.catch(() => {});
  return true;
}

/** What went wrong and what to do, or null when the user cancelled. */
export function installErrorText(e: unknown): string | null {
  const { code, detail } = e as InstallError;
  if (code === "cancelled") return null;
  if (code === "denied") return t("Serve il permesso di amministratore e la richiesta è stata rifiutata. Non è cambiato nulla.");
  if (code === "network") return t("Download non riuscito. Controlla la connessione e riprova. Dettaglio: {error}", { error: detail ?? "" });
  if (code === "hash") return t("Il file scaricato è diverso da quello pubblicato da Artifex. È stato eliminato senza eseguirlo.");
  if (code === "foreign") return t("Questa copia non è stata installata da PDF Toolkit. Rimuovila nel modo in cui l'hai installata.");
  return detail || !code ? t("Operazione non riuscita: {error}", { error: detail || String(e) }) : t("Ghostscript non risulta installato su questo computer.");
}

// The window that explains and installs Ghostscript; GhostscriptDialog sets it while it is on screen.
let offerInstall = async () => false;
let pending: Promise<boolean> | null = null;
export const setInstallOffer = (offer: () => Promise<boolean>) => void (offerInstall = offer);

/** Returns once Ghostscript is there, offering to install it first; the caller then carries on by itself. */
export async function requireGhostscript() {
  if (await ghostscriptReady()) return;
  // Two operations can ask at once (the user and an AI assistant): one window answers both.
  pending ??= offerInstall().finally(() => (pending = null));
  if (!(await pending)) throw new Error(t("Ghostscript non è installato, il file non è stato salvato."));
}
