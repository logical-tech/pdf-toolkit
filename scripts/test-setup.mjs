// Lets node run the app's own modules: the "@/" imports and the few browser APIs behind writing a PDF.
// The canvas and the XML parser are the ones pdf.js and pdfmake already bring along.
import { existsSync, readFileSync } from "node:fs";
import { createRequire, registerHooks } from "node:module";
import ts from "typescript";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "pdfjs-dist") return next("pdfjs-dist/legacy/build/pdf.mjs", context);
    if (specifier.startsWith("@/")) {
      const path = new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url);
      return next(existsSync(path) ? path.href : `${path.href}x`, context);
    }
    return next(specifier, context);
  },
  // Node strips the types but does not read JSX.
  load(url, context, next) {
    if (!url.endsWith(".tsx")) return next(url, context);
    const { outputText } = ts.transpileModule(readFileSync(new URL(url), "utf8"), { compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } });
    return { format: "module", shortCircuit: true, source: outputText };
  },
});

const require = createRequire(import.meta.url);
const { createCanvas, loadImage } = createRequire(require.resolve("pdfjs-dist"))("@napi-rs/canvas");
const { XmlDocument } = createRequire(require.resolve("pdfmake"))("xmldoc");

const element = (node) => ({
  localName: node.name.split(":").pop(),
  textContent: node.val,
  children: node.children.filter((c) => c.type === "element").map(element),
});

Object.assign(globalThis, {
  localStorage: { getItem: (key) => (key === "pdf-toolkit:language" ? "it" : null), setItem() {} },
  document: { baseURI: new URL("../public/", import.meta.url).href, createElement: () => createCanvas(300, 150) },
  createImageBitmap: async (blob) => Object.assign(await loadImage(Buffer.from(await blob.arrayBuffer())), { close() {} }),
  DOMParser: class {
    parseFromString = (xml) => ({ documentElement: element(new XmlDocument(xml)) });
  },
});
