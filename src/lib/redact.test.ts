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

test("phones written in pairs are found, amounts, dates and codes are not", () => {
  const phones = ["06 12 34 56 78", "+39 340 12 34 567", "340 12 34 567", "347 123 45 67", "02 123 45 67", "0521 12 34 56", "011 12 34 567", "333/1234567", "0373 123456", "(06) 1234 5678", "+39 (02) 12 34 56 78", "+393331234567", "0039 333 1234567", "333.12.34.567", "333.123.45.67", "333.1234567", "800 123 456", "800123456", "0123 456 789", "0612345678", "0521450 799"];
  for (const p of phones) assert.deepEqual(found(`tel. ${p}, grazie`, "", "phone"), [p]);
  const others = ["350 1200 3400", "350 12 34", "347 123 45 67,50", "€ 1.350,00", "3 500 000", "03 12 2024", "01 12 24 10 30", "02 12 24 10", "03/12/2024 10:30", "12.03.24", "02.03.01.05", "12 34 56 78 90", "00184 Roma", "300 12 34 56 78 90", "01234567890", "0012345678", "1234567", "€ 800 123 456", "800 123 456 789", "800.123.456", "ordine 0123 456 789", "Ordine cliente n. 0123 456 789", "Fattura n° 0123456789", "P. IVA 0123456789", "cod. 350.10.20.100", "IT60 X054 2811 1010 0000 0123 456", "IT60X0542811101000000123456", "01/2024 1234 567"];
  for (const o of others) assert.deepEqual(found(`voce ${o} fine`, "", "phone"), [], o);
});

test("a phone next to a code or to another phone is still found", () => {
  assert.deepEqual(found("ordine 0123 456 789, tel. 06 1234 5678 333 1234567", "", "phone"), ["06 1234 5678", "333 1234567"]);
  assert.deepEqual(found("IBAN IT60 X054 2811 1010 0000 0123 456 tel. 06 1234 5678", "", "phone"), ["06 1234 5678"]);
});

test("in words read by OCR a pattern stops at the end of a line and at a column gap", () => {
  const row = (y: number, ...cells: [string, number][]) => cells.flatMap(([text, x]) => text.split(" ").map((s, i, all) => ({ text: s, x: x + all.slice(0, i).join(" ").length * 10 + (i && 10), y, w: s.length * 10, h: 14 })));
  const words = [...row(0, ["IBAN IT60 X054 2811 1010 0000 0123 456", 0]), ...row(20, ["IBAN 1T60 X054", 0]), ...row(40, ["340", 0], ["120", 100], ["7800", 200]), ...row(60, ["340 12 34 567", 0])];
  const { text, lines, boxes } = joinWords(words);
  const ranges = findRanges(text, "", ["iban", "phone"], lines);
  assert.deepEqual(ranges.map(([a, b]) => text.slice(a, b)), ["IT60 X054 2811 1010 0000 0123 456", "340 12 34 567"]);
  assert.deepEqual(ranges.map((r) => boxes(...r).length), [1, 1]);
});

test("a stretch found twice counts once", () => {
  assert.deepEqual(found("scrivi a mario.rossi@esempio.it", "rossi", "email"), ["mario.rossi@esempio.it"]);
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
