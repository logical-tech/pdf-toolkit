import assert from "node:assert/strict";
import { test } from "node:test";
import { change, redo, start, undo } from "./history.ts";

const to = (value: string) => () => value;

test("undo goes back one action at a time and redo returns, without losing any", () => {
  let h = start("a");
  h = change(h, to("b"), "text", 0);
  h = change(h, to("c"), "move", 10);
  h = undo(h);
  assert.equal(h.present, "b");
  h = undo(h);
  assert.equal(h.present, "a");
  assert.equal(undo(h), h, "nothing left to undo");
  h = redo(redo(h));
  assert.equal(h.present, "c");
  assert.equal(redo(h), h);
});

test("a drag is one step, two drags are two", () => {
  let h = start(0);
  for (let i = 1; i <= 50; i++) h = change(h, () => i, "item:1", i * 100);
  h = change(h, () => 60, "item:2", 5010);
  h = change(h, () => 70, "item:2", 7000);
  assert.deepEqual([h.present, (h = undo(h)).present, (h = undo(h)).present, (h = undo(h)).present], [70, 60, 50, 0]);
});

test("an edit after an undo starts its own step and drops what was undone", () => {
  let h = change(change(start("a"), to("b"), "text", 0), to("c"), "other", 1);
  h = change(undo(h), to("d"), "other", 2);
  assert.equal(redo(h).present, "d");
  assert.equal(undo(h).present, "b");
});

test("unrecorded changes and no-ops add no steps, and the oldest steps go after 100", () => {
  let h = change(change(start("a"), to("b"), "x", 0), to("c"), null, 5000);
  assert.equal(h.present, "c");
  assert.equal(undo(h).present, "a");
  assert.equal(change(h, (v) => v, "y", 6000), h);
  for (let i = 0; i < 150; i++) h = change(h, to(`${i}`), `${i}`, 7000);
  assert.equal(h.past.length, 100);
});
