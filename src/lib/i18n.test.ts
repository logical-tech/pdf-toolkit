import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { DICTS } from "./i18n.ts";

const SRC = join(import.meta.dirname, "..");

/** Every Italian key passed to the translator. Writer files that also use model.ts's `t` import it as `tr`. */
export function sourceKeys(): Set<string> {
  const keys = new Set<string>();
  const files = readdirSync(SRC, { recursive: true, encoding: "utf8" }).filter((f) => /\.tsx?$/.test(f) && !/\.test\.ts$|^locales|i18n\.ts$/.test(f));
  for (const f of files) {
    const code = readFileSync(join(SRC, f), "utf8");
    if (!/from "[^"]*i18n(\.ts)?"/.test(code)) continue;
    const fn = /\bt as tr\b/.test(code) ? "tr" : "t";
    for (const m of code.matchAll(new RegExp(`\\b${fn}\\(\\s*"((?:[^"\\\\]|\\\\.)*)"`, "g"))) keys.add(JSON.parse(`"${m[1]}"`));
  }
  return keys;
}

const placeholders = (s: string) => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();

test("every language translates every string, keeping its placeholders", async () => {
  const keys = sourceKeys();
  assert.ok(keys.size > 100, `only ${keys.size} keys found`);
  for (const [lang, load] of Object.entries(DICTS)) {
    const { default: dict } = await load();
    const missing = [...keys].filter((k) => !(k in dict));
    assert.deepEqual(missing, [], `${lang}: missing translations`);
    for (const k of keys) assert.deepEqual(placeholders(dict[k]), placeholders(k), `${lang}: placeholders differ for "${k}"`);
  }
});

test("the chosen language is on screen once its dictionary has loaded", async () => {
  const saved = globalThis.localStorage;
  Object.assign(globalThis, { localStorage: { getItem: () => "de" } });
  try {
    const fresh = "./i18n.ts?de"; // the language is read once, when the module loads
    const { loadLanguage, t } = (await import(fresh)) as typeof import("./i18n.ts");
    await loadLanguage();
    assert.equal(t("Operazione non riuscita: {error}", { error: "x" }), "Vorgang fehlgeschlagen: x");
  } finally {
    Object.assign(globalThis, { localStorage: saved });
  }
});
