import assert from "node:assert/strict";
import { test } from "node:test";
import { installErrorText, requireGhostscript, setInstallOffer } from "./ghostscript.ts";

const convert = async (steps: string[]) => {
  await requireGhostscript();
  steps.push("convert");
};

test("the requested operation resumes after the install and stops if the user declines", async () => {
  const steps: string[] = [];
  setInstallOffer(async () => (steps.push("install"), true));
  await convert(steps);
  assert.deepEqual(steps, ["install", "convert"]);

  setInstallOffer(async () => false);
  await assert.rejects(convert(steps), /Ghostscript non è installato/);
  assert.deepEqual(steps, ["install", "convert"]);
});

test("every failure has a message, cancelling has none", () => {
  assert.equal(installErrorText({ code: "cancelled" }), null);
  assert.match(installErrorText({ code: "network", detail: "timed out" })!, /connessione.*timed out/);
  assert.match(installErrorText({ code: "failed", detail: "" })!, /non risulta installato/);
  assert.match(installErrorText("no bridge")!, /no bridge/);
});
