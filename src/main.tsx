import React from "react";
import ReactDOM from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono";
import "@fontsource/instrument-serif/400.css";
import "@fontsource/instrument-serif/400-italic.css";
import "./index.css";
import { loadLanguage } from "./lib/i18n";
import { applyTheme, loadTheme } from "./lib/theme";

applyTheme(loadTheme());

// The app comes after its dictionary, because many modules translate their labels while they load.
void loadLanguage()
  .then(() => import("./App"))
  .then(({ default: App }) =>
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    ),
  );
