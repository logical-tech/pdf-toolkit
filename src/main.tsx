import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource/instrument-serif/400.css";
import "@fontsource/instrument-serif/400-italic.css";
import "./index.css";
import { Button } from "./components/ui/button";
import { lang, loadLanguage } from "./lib/i18n";
import { applyTheme, loadTheme } from "./lib/theme";

applyTheme(loadTheme());

const root = ReactDOM.createRoot(document.getElementById("root") as HTMLElement);

// The app comes after its dictionary, because many modules translate their labels while they load.
void loadLanguage()
  .then(() => import("./App"))
  .then(({ default: App }) =>
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    ),
  )
  .catch(() => root.render(<LoadError />));

// The dictionary may be the missing part, so this message brings its own words.
function LoadError() {
  const [title, text, retry] =
    lang === "it"
      ? ["PDF Toolkit non si è avviato", "Una parte dell'app non si è caricata. Riprova. Se succede ancora, installa di nuovo l'app.", "Riprova"]
      : ["PDF Toolkit did not start", "A part of the app did not load. Try again. If it keeps happening, install the app again.", "Try again"];
  return (
    <div data-tauri-drag-region className="flex min-h-screen flex-col items-center justify-center gap-6 px-6 text-center">
      <div role="alert" className="flex max-w-md flex-col gap-3">
        <h1 className="text-[28px] leading-[1.1] font-medium tracking-[-0.8px] text-balance">{title}</h1>
        <p className="text-[16px] text-muted-foreground text-pretty">{text}</p>
      </div>
      <Button className="h-9 px-4" onClick={() => location.reload()}>
        {retry}
      </Button>
    </div>
  );
}
