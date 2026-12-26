import assert from "node:assert/strict";
import { test } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CommentText } from "@/components/PageText";
import { commentsOf } from "./comments.ts";

const note = (id: string, text: string, inReplyTo?: string) => ({ id, subtype: "Text", rect: [0, 0, 20, 20], hasAppearance: false, titleObj: { str: "Anna" }, contentsObj: { str: text }, inReplyTo });
const texts = (...a: unknown[]) => commentsOf(a).map((c) => c.text);

test("a comment comes with its replies and the replies to those", () => {
  assert.deepEqual(texts(note("1", "Domanda"), note("2", "Prima risposta", "1"), note("3", "Seconda risposta", "1"), note("4", "Replica alla prima", "2")), [
    "Anna\nDomanda\n\nAnna\nPrima risposta\n\nAnna\nReplica alla prima\n\nAnna\nSeconda risposta",
  ]);
});

test("a blank comment is left out, unless it has replies", () => {
  assert.deepEqual(texts(note("1", " \n "), { subtype: "Link", id: "2" }), []);
  assert.deepEqual(texts(note("1", " \n "), note("2", "Risposta", "1")), ["Anna\nRisposta"]);
});

test("replies that point at each other do not hang the page", () => {
  assert.deepEqual(texts(note("1", "a", "2"), note("2", "b", "1"), note("3", "c")), ["Anna\nc"]);
});

test("the text of a comment is shown as written, not as HTML", () => {
  const html = renderToStaticMarkup(createElement(CommentText, { text: "<img src=x onerror=alert(1)> & <b>saldo</b>", className: "" }));
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt; &amp; &lt;b&gt;saldo&lt;\/b&gt;/);
  assert.doesNotMatch(html, /<img|<b>/);
});
