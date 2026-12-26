// Writes licenses/npm.txt and licenses/rust.txt: every package that ends up in the app, with its license text.
// Run it after `pnpm build` whenever dependencies change; CI fails when the committed files are out of date.
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

const licenseTexts = (dir) =>
  readdirSync(dir, { withFileTypes: true })
    .filter((f) => f.isFile() && /^(licen[cs]e|copying|copyright|notice|unlicense)/i.test(f.name))
    .map((f) => f.name)
    .sort()
    .map((name) => readFileSync(join(dir, name), 'utf8'));

function write(file, title, packages) {
  const sorted = [...packages.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  const byText = new Map();
  for (const p of sorted) {
    for (const raw of p.texts) {
      const text = raw.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '').trim();
      if (text) byText.set(text, [...(byText.get(text) ?? []), p.id]);
    }
  }
  const rule = '='.repeat(80);
  const list = sorted.map((p) => `${p.id}\n  License: ${p.license}${p.texts.length ? '' : ' (the package ships no license file)'}\n  Source: ${p.source}`);
  const texts = [...byText].map(([text, ids]) => `${rule}\n${ids.join(', ')}\n${rule}\n\n${text}`);
  writeFileSync(join(root, 'licenses', file), `${title}\n\n${list.join('\n')}\n\n${texts.join('\n\n')}\n`);
  console.log(`licenses/${file}: ${sorted.length} packages`);
}

// npm: what Vite bundled, plus what it cannot see: CSS imports, prebuilt bundles and the OCR files in public/.
const npm = new Map();
const addNpm = (name, version, license, texts) => {
  const id = `${name} ${version}`;
  npm.set(id, { id, license: license ?? 'UNKNOWN', texts, source: `https://www.npmjs.com/package/${name}/v/${version}` });
};
for (const p of readJson(join(root, 'dist/.vite/license.json'))) {
  // The image decoders copied into public/pdfjs keep their licenses next to them.
  const decoders = p.name === 'pdfjs-dist' ? licenseTexts(join(root, 'node_modules/pdfjs-dist/wasm')) : [];
  addNpm(p.name, p.version, p.identifier, [p.text, ...decoders].filter(Boolean));
}

function addInstalled(name, from, withDependencies) {
  const path = realpathSync(findPackageJSON(name, from)); // pnpm links a package's dependencies next to its real folder
  const pkg = readJson(path);
  if (withDependencies === 'seen' && npm.has(`${name} ${pkg.version}`)) return;
  addNpm(name, pkg.version, pkg.license, licenseTexts(dirname(path)));
  if (withDependencies) for (const dep of Object.keys(pkg.dependencies ?? {})) addInstalled(dep, path, 'seen');
}
for (const name of ['pdfmake', 'tesseract.js']) addInstalled(name, join(root, 'package.json'), true);
for (const name of ['@tesseract.js-data/eng', '@tesseract.js-data/ita', 'shadcn', 'tailwindcss', 'tw-animate-css']) addInstalled(name, join(root, 'package.json'), false);
write('npm.txt', 'JavaScript, CSS, font and OCR packages included in PDF Toolkit', npm);

// Rust: crates linked into the binary on any released platform. Build scripts and proc macros only run at compile time.
const crates = new Map();
for (const target of ['aarch64-apple-darwin', 'x86_64-apple-darwin', 'x86_64-pc-windows-msvc', 'x86_64-unknown-linux-gnu']) {
  const args = ['metadata', '--locked', '--format-version', '1', '--filter-platform', target];
  const meta = JSON.parse(execFileSync('cargo', args, { cwd: join(root, 'src-tauri'), maxBuffer: 2 ** 28, stdio: ['ignore', 'pipe', 'inherit'] }));
  const packages = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const queue = [meta.resolve.root];
  const seen = new Set(queue);
  for (const current of queue) {
    for (const dep of nodes.get(current).deps) {
      const p = packages.get(dep.pkg);
      if (seen.has(dep.pkg) || !dep.dep_kinds.some((k) => k.kind === null) || p.targets.some((t) => t.kind.includes('proc-macro'))) continue;
      seen.add(dep.pkg);
      queue.push(dep.pkg);
      const id = `${p.name} ${p.version}`;
      crates.set(id, { id, license: p.license ?? 'UNKNOWN', texts: licenseTexts(dirname(p.manifest_path)), source: `https://crates.io/crates/${p.name}/${p.version}` });
    }
  }
}
write('rust.txt', 'Rust crates linked into PDF Toolkit (macOS, Windows and Linux together)', crates);
