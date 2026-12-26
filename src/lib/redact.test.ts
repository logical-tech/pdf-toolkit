import assert from "node:assert/strict";
import { test } from "node:test";
import { findRanges, isRedacted, joinWords } from "./redact.ts";

const found = (text: string, query: string, ...p: Parameters<typeof findRanges>[2]) => findRanges(text, query, p).map(([a, b]) => text.slice(a, b));

test("finds Italian personal data by shape", () => {
  assert.deepEqual(found("CF: RSSMRA85T10A562S, nato a Roma", "", "cf"), ["RSSMRA85T10A562S"]);
  assert.deepEqual(found("P.IVA IT01234567890", "", "piva"), ["IT01234567890"]);
  assert.deepEqual(found("IBAN IT60 X054 2811 1010 0000 0123 456 grazie", "", "iban"), ["IT60 X054 2811 1010 0000 0123 456"]);
  assert.deepEqual(found("scrivi a mario.rossi+pdf@esempio.it.", "", "email"), ["mario.rossi+pdf@esempio.it"]);
  assert.deepEqual(found("tel. +39 333 123 4567 o 06 1234 5678", "", "phone"), ["+39 333 123 4567", "06 1234 5678"]);
});

test("free text matches any case and is not a regex", () => {
  assert.deepEqual(found("Mario Rossi e MARIO ROSSI", "mario rossi"), ["Mario Rossi", "MARIO ROSSI"]);
  assert.deepEqual(found("costo (a+b)", "(a+b)"), ["(a+b)"]);
  assert.deepEqual(found("niente", "  "), []);
});

test("ordinary words are not taken for an IBAN or a fiscal code", () => {
  assert.deepEqual(found("Il contratto è valido dal 2024 per ARTICOLO DODICESIMO", "", "iban", "cf"), []);
});

test("words read by OCR are matched together, with one box per line", () => {
  const word = (text: string, x: number, y: number) => ({ text, x, y, w: text.length * 10, h: 12 });
  const { text, boxes } = joinWords([word("Sig.ra", 0, 0), word("Anna", 70, 1), word("Verdi", 120, 0), word("Anna", 180, 0), word("Verdi", 0, 20)]);
  const [first, second] = findRanges(text, "anna verdi", []);
  assert.deepEqual(boxes(...first), [{ x: 70, y: 0, w: 100, h: 13 }]);
  assert.deepEqual(boxes(...second), [
    { x: 180, y: 0, w: 40, h: 12 },
    { x: 0, y: 20, w: 50, h: 12 },
  ]);
  assert.deepEqual(joinWords([]).boxes(0, 5), []);
});

test("a place already blacked out is recognised, so searching again adds nothing", () => {
  const box = { id: "a", page: "1", kind: "rect" as const, style: "redact" as const, x: 10, y: 10, w: 50, h: 12 };
  assert.ok(isRedacted([box], { ...box, id: "b" }));
  assert.ok(!isRedacted([box], { ...box, x: 40 }));
  assert.ok(!isRedacted([box], { ...box, page: "2" }));
  assert.ok(!isRedacted([{ ...box, style: "highlight" }], box));
});
