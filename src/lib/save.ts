import { convertPdfa } from "@/lib/desktop";
import { DEFAULT_OPTIONS, expandStamps, type ExportOptions, type PageRef, type Source, type Work } from "@/lib/document";
import { writeFile } from "@/lib/io";

// What "Salva" must reproduce when it rewrites the file: the protection it had, or the one "Salva come" gave it.
export type Protection = Pick<ExportOptions, "password" | "restrict" | "pdfa">;
/** Whether to show the options before saving a copy: the file had a protection, or something is set. */
export const needsOptions = (protection: Protection, options: ExportOptions) =>
  !!protection.password || !!protection.restrict || JSON.stringify({ ...options, title: "", author: "" }) !== JSON.stringify(DEFAULT_OPTIONS);

type Doc = { name: string; sources: Source[]; protection: Protection };

// Every output goes through exportPdf so edits, stamps and options are applied the same way.
export const build = async (d: Doc, w: Work, pages: PageRef[], opts: Partial<ExportOptions>) =>
  (await import("@/lib/export")).exportPdf(d.sources, { ...w, pages, items: [...w.items, ...expandStamps(w.stamps, pages, d.sources, d.name)] }, opts);

export const buildAll = async (d: Doc, w: Work, opts: Partial<ExportOptions>) => {
  const bytes = await build(d, w, w.pages, opts);
  return opts.pdfa ? convertPdfa(bytes) : bytes;
};

// "Salva" rewrites the open file as it is, keeping its open password; the export options belong to "Salva come".
export const overwritePdf = async (path: string, d: Doc, w: Work) => writeFile(path, await buildAll(d, w, d.protection));
