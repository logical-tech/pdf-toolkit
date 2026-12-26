// Drives the running app through the WebView2 debugging port: node probe.mjs <command> [argument]. Prints JSON.
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { setTimeout as sleep } from "node:timers/promises";

const [cmd, arg] = process.argv.slice(2);

if (cmd === "fields") {
  const { PDFDocument } = createRequire(`${process.cwd()}/out/tools/`)("@cantoo/pdf-lib");
  const form = (await PDFDocument.load(readFileSync(arg))).getForm();
  console.log(JSON.stringify(Object.fromEntries(form.getFields().map((f) => [f.getName(), f.getText?.() ?? f.isChecked?.() ?? f.getSelected?.()]))));
  process.exit();
}

async function connect() {
  for (let i = 0; i < 30; i++) {
    const pages = await fetch("http://127.0.0.1:9222/json").then((r) => r.json(), () => []);
    const page = pages.find((p) => p.type === "page" && p.url.includes("tauri.localhost"));
    if (page) return new WebSocket(page.webSocketDebuggerUrl);
    await sleep(1000);
  }
  throw new Error("the app window never showed up on the debugging port");
}
const ws = await connect();
await new Promise((ok, fail) => ((ws.onopen = ok), (ws.onerror = fail)));
let next = 0;
const send = (method, params = {}) =>
  new Promise((ok, fail) => {
    const id = ++next;
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.id === id) m.error ? fail(new Error(m.error.message)) : ok(m.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });
const evaluate = async (expression) => {
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? JSON.stringify(exceptionDetails.exception?.value ?? exceptionDetails.text));
  return result.value;
};
const until = async (expression) => {
  for (let i = 0; i < 120; i++) {
    const value = await evaluate(expression).catch(() => null); // a reload drops the page for a moment
    if (value) return value;
    await sleep(250);
  }
  throw new Error(`never true: ${expression}`);
};
const invoke = (name) => `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(name)})`;
const shot = async (file) => writeFileSync(file, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
const ctrl = (key, code) => send("Input.dispatchKeyEvent", { type: "keyDown", modifiers: 2, key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code });
const key = (init) => evaluate(`void window.dispatchEvent(new KeyboardEvent("keydown", ${JSON.stringify(init)}))`);
// English, without the first-run tours: they cover the window.
const quiet = async () => {
  await evaluate(`["tour:home", "tour:editor"].forEach((k) => localStorage.setItem("pdf-toolkit:" + k, "1")), localStorage.setItem("pdf-toolkit:language", "en"), location.reload()`);
  await sleep(500);
  await until(`document.readyState === "complete" && document.querySelector("button") && true`);
};
const openSettings = async () => {
  await quiet();
  await key({ key: ",", ctrlKey: true });
  await until(`!!document.querySelector("[role=dialog]")`);
  await sleep(1500);
};

const commands = {
  info: () =>
    evaluate(`(async () => ({ version: await ${invoke("plugin:app|version")}, packaged: await ${invoke("is_packaged")}, ghostscriptSource: (await ${invoke("ghostscript_status")}).source, updater: await ${invoke("plugin:updater|check")}.then(() => "answers", String) }))()`),
  set: () => evaluate(`(localStorage.setItem("test", "kept across updates"), "ok")`),
  get: () => evaluate(`localStorage.getItem("test")`),
  shot: async () => (await shot(arg), arg),
  settings: async () => {
    await openSettings();
    await shot(arg);
    return evaluate(`(() => { const text = document.querySelector("[role=dialog]").innerText; return { ghostscript: text.includes("Ghostscript"), updates: text.includes("Updates") }; })()`);
  },
  // The window that explains how to get Ghostscript, from the settings row.
  ghostscript: async () => {
    await openSettings();
    await evaluate(`[...document.querySelectorAll("[role=dialog] button")].filter((b) => b.textContent === "Show").at(-1).click()`);
    await until(`document.body.innerText.includes("Open the Download Page")`);
    await sleep(500);
    await shot(arg);
    return "ok";
  },
  fill: async () => {
    const field = `document.querySelector("[data-page-id] input:not([type]):not([disabled]), [data-page-id] input[type=text]:not([disabled])")`;
    await until(`!!${field}`);
    await evaluate(`${field}.focus(), ${field}.select()`);
    await send("Input.insertText", { text: arg });
    const filled = await until(`${field}.value === ${JSON.stringify(arg)}`);
    await ctrl("s", 83);
    return { filled };
  },
  pdfa: async () => {
    const pdf = JSON.stringify(readFileSync(arg).toString("base64"));
    return evaluate(`(async () => {
      const bytes = Uint8Array.from(atob(${pdf}), (c) => c.charCodeAt(0));
      const { path } = await ${invoke("ghostscript_status")};
      const out = new TextDecoder("latin1").decode(await window.__TAURI_INTERNALS__.invoke("convert_pdfa", bytes));
      return [path, out.match(/pdfaid:part/)?.[0]].join(" ");
    })()`);
  },
};
// The debugging port answers before the page has loaded.
await until(`location.host === "tauri.localhost" && document.readyState === "complete" && !!document.querySelector("button")`);
console.log(JSON.stringify(await commands[cmd]()));
ws.close();
