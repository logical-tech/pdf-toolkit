import assert from "node:assert/strict";
import { test } from "node:test";
import { installErrorText, requireGhostscript, setInstallOffer, stopInstallToClose, trackInstall } from "./ghostscript.ts";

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

test("closing the window waits for a clean stop and never abandons a system install", async () => {
  assert.equal(await stopInstallToClose(async () => assert.fail("nothing to ask")), true);

  let stop!: () => void;
  const log: string[] = [];
  const brew = trackInstall(new Promise((_, reject) => (stop = () => reject({ code: "cancelled" }))), true).catch(() => log.push("stopped"));
  assert.equal(await stopInstallToClose(async () => false), false, "the user keeps the window");
  const cancel = async () => void setTimeout(stop, 5);
  assert.equal(await stopInstallToClose(async (cancellable) => cancellable, cancel), true);
  await brew;
  assert.deepEqual(log, ["stopped"]);

  let finish!: () => void;
  const apt = trackInstall(new Promise<void>((resolve) => (finish = resolve)), false);
  assert.equal(await stopInstallToClose(async () => true, async () => assert.fail("cannot be stopped")), false);
  finish();
  await apt;
  assert.equal(await stopInstallToClose(async () => false), true);
});
