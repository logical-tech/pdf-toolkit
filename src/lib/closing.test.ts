import assert from "node:assert/strict";
import { test } from "node:test";
import { mayClose, openInTurn } from "./closing.ts";

/** Closes two unsaved documents answering the question with `answer`; `saves` is what the first save gives back. */
async function close(answer: string, saves: boolean) {
  const log: string[] = [];
  const invoke = async (command: string, args: { title: string }) => (log.push(`${command} ${args.title}`), answer);
  Object.assign(globalThis, { isTauri: true, window: { __TAURI_INTERNALS__: { invoke } } });
  const open = (name: string, saved: boolean) => () => ({ key: name, name, dirty: true, save: async () => (log.push(`save ${name}`), saved) });
  const closes = await mayClose([open("a.pdf", saves), () => ({ key: "pulito", name: "pulito", dirty: false, save: async () => true }), open("b.pdf", true)], () => {});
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

/** One unsaved document and a dialog that waits: `answer` replies to the question on screen. */
function desk() {
  const asked: string[] = [];
  const saved: string[] = [];
  const replies: ((a: string) => void)[] = [];
  const invoke = (_: string, args: { title: string }) => (asked.push(args.title.match(/«(.*)»/)![1]), new Promise((r) => replies.push(r)));
  Object.assign(globalThis, { isTauri: true, window: { __TAURI_INTERNALS__: { invoke } } });
  const file = (name: string, dirty: boolean) => ({ key: {}, name, dirty, save: async () => (saved.push(name), (on.screen.dirty = false), true) });
  const on = { screen: file("uno.pdf", true) };
  const answer = async (a: string) => (replies.shift()!(a), await new Promise((r) => setTimeout(r)));
  return { asked, saved, file, on, answer };
}

test("a second question never opens over the first", async () => {
  const d = desk();
  let told = 0;
  const [first, second] = [mayClose([() => d.on.screen], () => told++), mayClose([() => d.on.screen], () => told++)];
  assert.equal(await second, false);
  assert.equal(told, 1);
  await d.answer("Salva");
  assert.equal(await first, true);
  assert.deepEqual([d.asked, d.saved], [["uno.pdf"], ["uno.pdf"]]);
});

test("an answer about a document no longer there leaves the one in its place alone", async () => {
  const d = desk();
  const clean = mayClose([() => d.on.screen], () => {});
  d.on.screen = d.file("due.pdf", false);
  await d.answer("Salva");
  assert.equal(await clean, true);
  d.on.screen = d.file("tre.pdf", true);
  const changed = mayClose([() => d.on.screen], () => {});
  d.on.screen = d.file("quattro.pdf", true);
  await d.answer("Non salvare");
  await d.answer("Annulla");
  assert.equal(await changed, false);
  assert.deepEqual([d.asked, d.saved], [["uno.pdf", "tre.pdf", "quattro.pdf"], []]);
});

for (const [answer, screen, saved, skipped] of [
  ["Salva", "tre.pdf", ["uno.pdf"], []],
  ["Non salvare", "tre.pdf", [], []],
  ["Annulla", "uno.pdf", [], ["tre.pdf"]],
] as const)
  test(`two files opened over unsaved changes ask once: ${answer}`, async () => {
    const d = desk();
    const left: string[] = [];
    const open = openInTurn(
      async (path) => (await mayClose([() => d.on.screen], () => assert.fail())) && ((d.on.screen = d.file(path, false)), true),
      (path) => left.push(path),
    );
    const done = open("due.pdf");
    await open("tre.pdf");
    await d.answer(answer);
    await done;
    assert.deepEqual({ asked: d.asked, saved: d.saved, screen: d.on.screen.name, left }, { asked: ["uno.pdf"], saved, screen, left: skipped });
  });
