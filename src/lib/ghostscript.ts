import { Channel, invoke, isTauri } from "@tauri-apps/api/core";
import { t } from "./i18n.ts";

export type GhostscriptStatus = {
  path: string | null;
  version: string | null;
  source: "artifex" | "homebrew" | "packages" | "manual";
  command: string | null;
  os: string;
  arch: string;
  download_bytes: number;
};
export type InstallProgress = { download: number } | { install: string };
type InstallError = { code: "cancelled" | "denied" | "network" | "hash" | "failed"; detail?: string };

export const ghostscriptPath = () => (isTauri() ? invoke<string | null>("ghostscript_path") : Promise.resolve(null));
export const ghostscriptStatus = () => invoke<GhostscriptStatus>("ghostscript_status");
export const cancelInstall = () => invoke("ghostscript_cancel");

// Only a copy installed from here can be removed from here: another one may serve other programs.
const OURS = "pdf-toolkit:ghostscript-installed";
export const installedHere = () => localStorage.getItem(OURS) !== null;

export async function installGhostscript(source: GhostscriptStatus["source"], onProgress: (p: InstallProgress) => void) {
  const progress = new Channel<InstallProgress>(onProgress);
  await invoke("ghostscript_install", { progress });
  if (source !== "manual") localStorage.setItem(OURS, "1");
}

export async function removeGhostscript() {
  await invoke("ghostscript_remove");
  localStorage.removeItem(OURS);
}

/** What went wrong and what to do, or null when the user cancelled. */
export function installErrorText(e: unknown): string | null {
  const { code, detail } = e as InstallError;
  if (code === "cancelled") return null;
  if (code === "denied") return t("Serve il permesso di amministratore e la richiesta è stata rifiutata. Non è cambiato nulla.");
  if (code === "network") return t("Download non riuscito. Controlla la connessione e riprova. Dettaglio: {error}", { error: detail ?? "" });
  if (code === "hash") return t("Il file scaricato è diverso da quello pubblicato da Artifex. È stato eliminato senza eseguirlo.");
  return detail || !code ? t("Ghostscript ha dato un errore: {error}", { error: detail || String(e) }) : t("Ghostscript non risulta installato su questo computer.");
}

// The window that explains and installs Ghostscript; GhostscriptDialog sets it while it is on screen.
let offerInstall = async () => false;
let pending: Promise<boolean> | null = null;
export const setInstallOffer = (offer: () => Promise<boolean>) => void (offerInstall = offer);

/** Returns once Ghostscript is there, offering to install it first; the caller then carries on by itself. */
export async function requireGhostscript() {
  if (await ghostscriptPath()) return;
  // Two operations can ask at once (the user and an AI assistant): one window answers both.
  pending ??= offerInstall().finally(() => (pending = null));
  if (!(await pending)) throw new Error(t("Ghostscript non è installato, il file non è stato salvato."));
}
