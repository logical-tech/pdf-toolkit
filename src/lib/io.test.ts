import assert from "node:assert/strict";
import { test } from "node:test";
import { overwritablePath, saveFiles } from "./io.ts";

// The desktop side of the app, answering like the user would.
function desktop({ folder = "/out" as string | null, existing = [] as string[], overwrite = true }) {
  const written: Record<string, string> = {};
  const asked: string[] = [];
  Object.assign(globalThis, {
    isTauri: true,
    window: {
      __TAURI_INTERNALS__: {
        invoke: async (command: string, args: any, options: any) => {
          if (command === "plugin:dialog|open") return folder;
          if (command === "plugin:path|join") return args.paths.join("/");
          if (command === "plugin:fs|exists") return existing.includes(args.path);
          if (command.startsWith("plugin:dialog|")) return asked.push(args.message), command.endsWith("message") ? (overwrite ? "Yes" : "No") : overwrite;
          if (command === "plugin:fs|write_file") return void (written[decodeURIComponent(options.headers.path)] = new TextDecoder().decode(args));
          throw new Error(command);
        },
      },
    },
  });
  return { written, asked };
}
const files = [
  { name: "a-1.pdf", bytes: new TextEncoder().encode("uno") },
  { name: "a-2.pdf", bytes: new TextEncoder().encode("due") },
];

test("several files go to the chosen folder, and existing ones are overwritten only after a yes", async () => {
  const fresh = desktop({});
  assert.equal(await saveFiles(files), true);
  assert.deepEqual(fresh.written, { "/out/a-1.pdf": "uno", "/out/a-2.pdf": "due" });
  assert.equal(fresh.asked.length, 0);

  const refused = desktop({ existing: ["/out/a-2.pdf"], overwrite: false });
  assert.equal(await saveFiles(files), false);
  assert.deepEqual([refused.written, refused.asked.length], [{}, 1]);

  const accepted = desktop({ existing: ["/out/a-2.pdf"] });
  assert.equal(await saveFiles(files), true);
  assert.equal(accepted.written["/out/a-2.pdf"], "due");

  const cancelled = desktop({ folder: null });
  assert.equal(await saveFiles(files), false);
  assert.deepEqual(cancelled.written, {});
});

test("saving never overwrites a signed file or an e-invoice with a PDF", () => {
  const target = (name: string) => overwritablePath({ name, bytes: new Uint8Array(), path: `/in/${name}` });
  assert.deepEqual(["a.pdf", "a.pdf.p7m", "IT01_1.XML"].map(target), ["/in/a.pdf", undefined, undefined]);
});
