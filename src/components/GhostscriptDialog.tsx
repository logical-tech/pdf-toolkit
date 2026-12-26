import { useEffect, useRef, useState } from "react";
import { ask } from "@tauri-apps/plugin-dialog";
import { Loader2 } from "lucide-react";
import { TextMorph } from "torph/react";
import { Button } from "@/components/ui/button";
import { OptionGroup, OptionRow } from "@/components/Chrome";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { openExternal } from "@/lib/desktop";
import {
  canCancel,
  cancelInstall,
  ghostscriptStatus,
  installErrorText,
  installGhostscript,
  removeGhostscript,
  requireGhostscript,
  setInstallOffer,
  type GhostscriptStatus,
  type InstallProgress,
} from "@/lib/ghostscript";
import { t } from "@/lib/i18n";

const DOWNLOADS = "https://ghostscript.com/releases/gsdnld.html";
const RELEASES = "https://github.com/ArtifexSoftware/ghostpdl-downloads/releases";

function origin(s: GhostscriptStatus) {
  if (s.os === "windows") return t("Circa {n} MB, dalle release di Artifex su GitHub", { n: Math.round(s.download_bytes / 1e6) });
  if (s.os === "macos") return s.builds ? t("Da Homebrew, che su questo Mac lo compila: può volerci molto tempo") : t("Circa 43 MB da Homebrew, più le librerie che mancano");
  return t("Dai pacchetti della tua distribuzione, che decide la dimensione");
}

function howTo(s: GhostscriptStatus) {
  if (s.source === "artifex") return t("PDF Toolkit scarica il pacchetto di Artifex, controlla che sia quello originale e ne copia Ghostscript nella tua cartella utente. Se mancano le librerie Microsoft Visual C++, avvia il loro installer, che è nello stesso pacchetto: Windows ti chiederà il permesso di amministratore.");
  if (s.source === "homebrew") return t("Artifex non pubblica una versione per Mac e consiglia Homebrew, che hai già. Homebrew può aggiornare anche le librerie collegate. PDF Toolkit eseguirà questo comando:");
  if (s.source === "packages") return t("Il sistema ti chiederà la password di amministratore. PDF Toolkit eseguirà questo comando:");
  if (s.os === "windows") return t("Scarica l'installer per Windows a 64 bit dalla pagina di Artifex, aprilo e poi torna qui.");
  if (s.os === "macos") return t("Artifex non pubblica una versione per Mac e consiglia Homebrew o MacPorts. Installa Homebrew dal suo sito, poi esegui questo comando nel Terminale e torna qui:");
  return t("Installa il pacchetto ghostscript con il gestore di pacchetti della tua distribuzione, poi torna qui.");
}

type Step = { kind: "info" } | { kind: "working"; progress: InstallProgress | null } | { kind: "error"; message: string };

/** Shown whenever an operation needs Ghostscript and it is missing. The operation waits and goes on after the install. */
export function GhostscriptDialog() {
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<GhostscriptStatus | null>(null);
  const [step, setStep] = useState<Step>({ kind: "info" });
  const primary = useRef<HTMLButtonElement>(null);
  const answer = useRef<(installed: boolean) => void>(() => {});

  useEffect(
    () =>
      setInstallOffer(async () => {
        setStatus(await ghostscriptStatus());
        setStep({ kind: "info" });
        setOpen(true);
        return new Promise((resolve) => (answer.current = resolve));
      }),
    [],
  );

  const close = (installed: boolean) => {
    setOpen(false);
    answer.current(installed);
  };
  const install = async () => {
    setStep({ kind: "working", progress: null });
    try {
      await installGhostscript(status!.source, (progress) => setStep({ kind: "working", progress }));
      close(true);
    } catch (e) {
      const message = installErrorText(e);
      setStep(message ? { kind: "error", message } : { kind: "info" });
    }
  };

  if (!status) return null;
  const manual = status.source === "manual";
  const working = step.kind === "working";
  const progress = working ? step.progress : null;
  const share = progress && progress !== "permission" && "download" in progress ? progress.download : null;
  const line = progress && progress !== "permission" && "install" in progress ? progress.install : null;
  const command = status.command ?? (status.os === "macos" ? "brew install ghostscript" : null);

  return (
    <Dialog open={open} onOpenChange={(o) => !o && !working && close(false)}>
      <DialogContent className="max-h-[88vh] overflow-y-auto sm:max-w-[480px]" showCloseButton={false} initialFocus={primary}>
        <DialogHeader>
          <DialogTitle>{t("Serve Ghostscript")}</DialogTitle>
          <DialogDescription>{t("Crea i PDF/A e comprime caratteri e immagini non JPEG. È un programma separato: non fa parte di PDF Toolkit e ha una licenza diversa.")}</DialogDescription>
        </DialogHeader>
        <OptionGroup>
          <OptionRow label={t("Produttore")} hint="Artifex Software, Inc.">
            <Button variant="secondary" className="h-8 rounded-full px-3" onClick={() => openExternal("https://ghostscript.com")}>
              {t("Sito")}
            </Button>
          </OptionRow>
          <OptionRow label={t("Licenza")} hint="GNU Affero General Public License v3 (AGPL)">
            <Button variant="secondary" className="h-8 rounded-full px-3" onClick={() => openExternal("https://www.gnu.org/licenses/agpl-3.0.html")}>
              {t("Leggi")}
            </Button>
          </OptionRow>
          <OptionRow label={t("Codice sorgente")} hint={t("Pubblicato da Artifex su GitHub")}>
            <Button variant="secondary" className="h-8 rounded-full px-3" onClick={() => openExternal(RELEASES)}>
              {t("Apri")}
            </Button>
          </OptionRow>
          <OptionRow label={t("Provenienza")} hint={origin(status)} />
        </OptionGroup>

        <div className="grid gap-2">
          {status.problem && <p className="text-pretty">{status.problem === "outdated" ? t("La copia installata da PDF Toolkit è di una versione precedente: questa la sostituisce.") : t("Su questo computer c'è già una copia che non si avvia: va reinstallata.")}</p>}
          <p className="text-pretty text-muted-foreground">{howTo(status)}</p>
          {command && <code className="rounded-[8px] bg-secondary px-2.5 py-2 font-mono text-[12px] select-text">{command}</code>}
        </div>

        {working && (
          <div className="grid gap-2" aria-live="polite">
            <div role="progressbar" aria-label={t("Installazione di Ghostscript")} aria-valuenow={share === null ? undefined : Math.round(share * 100)} className="h-1 overflow-hidden rounded-full bg-secondary">
              <div
                className={share === null ? "h-full w-full animate-pulse bg-primary/40 motion-reduce:animate-none" : "h-full origin-left bg-primary transition-transform duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none"}
                style={share === null ? undefined : { transform: `scaleX(${share})` }}
              />
            </div>
            <span className="text-xs text-muted-foreground tabular-nums">
              <TextMorph>{progress === "permission" ? t("Installazione in corso: rispondi alla richiesta del sistema") : share === null ? t("Installazione in corso…") : t("Download {n}%", { n: Math.round(share * 100) })}</TextMorph>
            </span>
            {line && <span className="truncate font-mono text-[11px] text-muted-foreground">{line}</span>}
          </div>
        )}
        {step.kind === "error" && (
          <p role="alert" className="max-h-32 overflow-y-auto text-pretty break-words whitespace-pre-line text-destructive select-text">
            {step.message}
          </p>
        )}

        <DialogFooter>
          <Button variant="ghost" className="h-9 rounded-full px-4" disabled={working && !canCancel(status.source, progress)} onClick={() => (working ? cancelInstall() : close(false))}>
            {working ? t("Annulla") : t("Non ora")}
          </Button>
          {manual && status.os === "macos" && (
            <Button variant="secondary" className="h-9 rounded-full px-4" onClick={() => openExternal("https://brew.sh")}>
              {t("Apri il sito di Homebrew")}
            </Button>
          )}
          {manual && status.os === "windows" && (
            <Button variant="secondary" className="h-9 rounded-full px-4" onClick={() => openExternal(DOWNLOADS)}>
              {t("Apri la pagina di download")}
            </Button>
          )}
          <Button ref={primary} className="h-9 rounded-full px-4" disabled={working} onClick={install}>
            {working && <Loader2 className="animate-spin" />}
            {step.kind === "error" ? t("Riprova") : manual ? t("L'ho installato") : status.source === "artifex" ? t("Scarica e installa") : t("Installa")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** Settings row: what is installed, its version, and the way to add it or take it away. */
export function GhostscriptRow() {
  const [status, setStatus] = useState<GhostscriptStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [removing, setRemoving] = useState(false);
  const refresh = () => ghostscriptStatus().then(setStatus, () => {});
  useEffect(() => void refresh(), []);

  const remove = async () => {
    if (!(await ask(t("PDF/A e compressione completa non funzioneranno finché non lo installi di nuovo."), { title: t("Rimuovere Ghostscript?"), kind: "warning", okLabel: t("Rimuovi"), cancelLabel: t("Annulla") }))) return;
    setRemoving(true);
    setError(null);
    await removeGhostscript().catch((e) => setError(installErrorText(e)));
    await refresh();
    setRemoving(false);
  };

  const version = { version: status?.version ?? "" };
  const missing = status?.problem === "broken" ? t("Installato, ma non si avvia: va reinstallato.") : status?.problem === "outdated" ? t("Versione precedente: va aggiornato.") : t("Non installato. Serve per PDF/A e compressione completa.");
  const hint = error ?? (!status?.path ? missing : status.ours ? t("Versione {version}, installato da PDF Toolkit", version) : t("Versione {version}, installato fuori da PDF Toolkit", version));
  return (
    <OptionRow label="Ghostscript" hint={hint}>
      {status && !status.path && (
        <Button variant="secondary" className="h-8 rounded-full px-3" onClick={() => requireGhostscript().then(refresh, () => {})}>
          {status.source === "manual" && status.os === "windows" ? t("Mostra") : t("Installa…")}
        </Button>
      )}
      {status?.ours && (
        <Button variant="secondary" className="h-8 rounded-full px-3" disabled={removing} onClick={remove}>
          {removing && <Loader2 className="animate-spin" />}
          {t("Rimuovi…")}
        </Button>
      )}
    </OptionRow>
  );
}
