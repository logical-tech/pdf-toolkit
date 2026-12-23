// Drives the running app through the WebView2 debugging port: node probe.mjs <command> [args]. Prints JSON.
import { readFileSync, writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";

const [cmd, a, b] = process.argv.slice(2);
const invoke = (name, args = "{}") => `window.__TAURI_INTERNALS__.invoke(${JSON.stringify(name)}, ${args})`;
const base64 = (path) => JSON.stringify(readFileSync(path).toString("base64"));

const expressions = {
  info: () => `(async () => ({ url: location.href, userAgent: navigator.userAgent, packaged: await ${invoke("is_packaged")}, ghostscript: await ${invoke("ghostscript_path")}, version: await ${invoke("plugin:app|version")}, updateCheck: await ${invoke("plugin:updater|check")}.then((u) => u ? "offers " + u.version : "none", String) }))()`,
  gs: () => `(async () => {
    const bytes = [...Uint8Array.from(atob(${base64(a)}), (c) => c.charCodeAt(0))];
    const describe = (out) => { const s = new TextDecoder("latin1").decode(new Uint8Array(out)); return { size: out.length, head: s.slice(0, 8), producer: s.match(/Ghostscript [0-9.]+/)?.[0] ?? null, pdfaPart: s.match(/pdfaid:part=?.{0,3}/)?.[0] ?? null }; };
    return { input: bytes.length, pdfa: describe(await ${invoke("convert_pdfa", "{ bytes }")}), compressed: describe(await ${invoke("compress_pdf", "{ bytes, strong: true }")}) };
  })()`,
  mcp: () => invoke("mcp_configure", `{ enabled: ${a !== "off"}, port: 47321, token: "trial-token-0123456789abcdef" }`),
  set: () => `(localStorage.setItem(${JSON.stringify(a)}, ${JSON.stringify(b)}), "ok")`,
  storage: () => `Object.fromEntries(Object.entries(localStorage).filter(([k]) => k.startsWith("trial")))`,
  text: () => `document.body.innerText.slice(0, 1500)`,
};

async function connect() {
  for (let i = 0; i < 60; i++) {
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
const send = (method, params) =>
  new Promise((ok, fail) => {
    const id = ++next;
    ws.addEventListener("message", (e) => {
      const m = JSON.parse(e.data);
      if (m.id === id) m.error ? fail(new Error(m.error.message)) : ok(m.result);
    });
    ws.send(JSON.stringify({ id, method, params }));
  });

if (cmd === "shot") {
  writeFileSync(a, Buffer.from((await send("Page.captureScreenshot", { format: "png" })).data, "base64"));
  console.log(JSON.stringify(a));
} else {
  // The debugging port answers before the page has loaded.
  while ((await send("Runtime.evaluate", { expression: "location.host + document.readyState" })).result.value !== "tauri.localhostcomplete") await sleep(250);
  const { result, exceptionDetails } = await send("Runtime.evaluate", { expression: expressions[cmd](), awaitPromise: true, returnByValue: true });
  if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? JSON.stringify(exceptionDetails.exception?.value ?? exceptionDetails.text));
  console.log(JSON.stringify(result.value));
}
ws.close();
