import assert from "node:assert/strict";
import { test } from "node:test";
import { mayClose } from "./closing.ts";

/** Closes two unsaved documents answering the question with `answer`; `saves` is what the first save gives back. */
async function close(answer: string, saves: boolean) {
  const log: string[] = [];
  const invoke = async (command: string, args: { title: string }) => (log.push(`${command} ${args.title}`), answer);
  Object.assign(globalThis, { isTauri: true, window: { __TAURI_INTERNALS__: { invoke } } });
  const open = (name: string, saved: boolean) => () => ({ name, dirty: true, save: async () => (log.push(`save ${name}`), saved) });
  const closes = await mayClose([open("a.pdf", saves), () => ({ name: "pulito", dirty: false, save: async () => true }), open("b.pdf", true)]);
  return { closes, log };
}
const ask = (name: string) => `plugin:dialog|message Salvare le modifiche a «${name}»?`;

test("a save that fails keeps the document open", async () => {
  assert.deepEqual(await close("Salva", false), { closes: false, log: [ask("a.pdf"), "save a.pdf"] });
});

test("closing saves each document, or leaves the changes behind only when told to", async () => {
  assert.deepEqual(await close("Salva", true), { closes: true, log: [ask("a.pdf"), "save a.pdf", ask("b.pdf"), "save b.pdf"] });
  assert.deepEqual(await close("Non salvare", true), { closes: true, log: [ask("a.pdf"), ask("b.pdf")] });
  assert.deepEqual(await close("Annulla", true), { closes: false, log: [ask("a.pdf")] });
  assert.deepEqual(await close("Cancel", true), { closes: false, log: [ask("a.pdf")] });
});
