import assert from "node:assert/strict";
import { test } from "node:test";
import { PDFDocument } from "@cantoo/pdf-lib";
import { getDocument } from "pdfjs-dist";
import { compressWithGhostscript } from "./desktop.ts";
import { loadSource, NO_STAMPS } from "./document.ts";
import { overwritePdf } from "./save.ts";

/** Answers the app's calls to the backend with an empty file, and keeps them. */
function backend() {
  const calls: { command: string; body: Uint8Array; headers: Record<string, string> }[] = [];
  const invoke = async (command: string, body: Uint8Array, options: { headers: Record<string, string> }) => (calls.push({ command, body, headers: options.headers }), new ArrayBuffer(0));
  Object.assign(globalThis, { window: { __TAURI_INTERNALS__: { invoke } } });
  return calls;
}

test("saving over the open file keeps the password it has", async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage();
  const source = (await loadSource("a.pdf", await pdf.save(), async () => null))!;
  const work = { pages: [{ id: "1", source: source.id, index: 0, rotation: 0 as const }], items: [], edits: {}, stamps: NO_STAMPS, bookmarks: null, attachments: [], ocr: {} };
  const calls = backend();
  await overwritePdf("/in/però.pdf", { name: "a.pdf", sources: [source], protection: { password: "scelta", restrict: null, pdfa: false } }, work);
  assert.deepEqual(calls.map((c) => [c.command, c.headers.path]), [["save_file", encodeURIComponent("/in/però.pdf")]]);
  await assert.rejects(getDocument({ data: calls[0].body.slice(), verbosity: 0 }).promise, { name: "PasswordException" });
  assert.equal((await getDocument({ data: calls[0].body.slice(), password: "scelta", verbosity: 0 }).promise).numPages, 1);
});

test("the strong compression reaches the backend, and only when chosen", async () => {
  const calls = backend();
  await compressWithGhostscript(new Uint8Array(1), false);
  await compressWithGhostscript(new Uint8Array(1), true);
  assert.deepEqual(calls.map((c) => [c.command, "strong" in c.headers]), [["compress_pdf", false], ["compress_pdf", true]]);
});
