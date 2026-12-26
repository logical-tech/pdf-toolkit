import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { TextLayer, type PageViewport, type PDFPageProxy } from "pdfjs-dist";
import { MessageSquareText } from "lucide-react";
import { cn } from "@/lib/utils";
import type { OcrWords } from "@/lib/document";
import { joinWords } from "@/lib/redact";
import { t } from "@/lib/i18n";

// Occurrences of `query` in a page's text items, in reading order; shared with the search counter so indexes line up.
export function findInItems(items: string[], query: string): { item: number; start: number }[] {
  const q = query.toLocaleLowerCase();
  const out: { item: number; start: number }[] = [];
  if (!q) return out;
  items.forEach((s, item) => {
    const lc = s.toLocaleLowerCase();
    for (let i = lc.indexOf(q); i !== -1; i = lc.indexOf(q, i + q.length)) out.push({ item, start: i });
  });
  return out;
}

type Props = { page: PDFPageProxy; viewport: PageViewport; words?: OcrWords; selectable: boolean; query: string; active: number | null };

// pdf.js text layer: invisible, selectable text over the canvas, plus search highlights.
export function PageText({ page, viewport, words, selectable, query, active }: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const marksRef = useRef<HTMLDivElement>(null);
  const [layer, setLayer] = useState<{ divs: HTMLElement[]; strs: string[] } | null>(null);
  const [marks, setMarks] = useState<{ x: number; y: number; w: number; h: number; active: boolean }[]>([]);

  useEffect(() => {
    const container = ref.current!;
    container.replaceChildren();
    setLayer(null);
    const tl = new TextLayer({ textContentSource: page.streamTextContent(), container, viewport });
    tl.render()
      .then(() => setLayer({ divs: tl.textDivs, strs: tl.textContentItemsStr }))
      .catch(() => {});
    return () => tl.cancel();
  }, [page, viewport.scale, viewport.rotation]);

  useLayoutEffect(() => {
    if (!layer || !query) return setMarks([]);
    const box = ref.current!.getBoundingClientRect();
    const found = findInItems(layer.strs, query);
    const next: typeof marks = [];
    found.forEach((f, k) => {
      const node = layer.divs[f.item]?.firstChild;
      if (!node) return;
      const range = document.createRange();
      range.setStart(node, Math.min(f.start, node.textContent!.length));
      range.setEnd(node, Math.min(f.start + query.length, node.textContent!.length));
      for (const r of range.getClientRects()) next.push({ x: r.left - box.left, y: r.top - box.top, w: r.width, h: r.height, active: k === active });
    });
    // Text just read by OCR is not in the file yet: its matches come after the file's own.
    const read = joinWords(words ?? []);
    const { scale } = viewport;
    findInItems([read.text], query).forEach((f, i) => {
      for (const b of read.boxes(f.start, f.start + query.length)) next.push({ x: b.x * scale, y: b.y * scale, w: b.w * scale, h: b.h * scale, active: found.length + i === active });
    });
    setMarks(next);
  }, [layer, words, query, active]);
  useEffect(() => {
    if (active !== null) marksRef.current!.querySelector("[data-active]")?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [marks]);

  return (
    <>
      <div ref={marksRef} aria-hidden className="pointer-events-none absolute inset-0">
        {marks.map((m, i) => (
          <span
            key={i}
            data-active={m.active || undefined}
            className={m.active ? "absolute rounded-[2px] bg-[oklch(0.75_0.18_60/0.55)] outline-2 outline-[oklch(0.65_0.2_50)]" : "absolute rounded-[2px] bg-[oklch(0.9_0.17_100/0.6)] mix-blend-multiply"}
            style={{ left: m.x, top: m.y, width: m.w, height: m.h }}
          />
        ))}
      </div>
      <div
        ref={ref}
        className="textLayer"
        data-text-layer
        style={{ pointerEvents: selectable ? "auto" : "none", ["--total-scale-factor" as string]: viewport.scale, ["--scale-round-x" as string]: "1px", ["--scale-round-y" as string]: "1px" }}
      />
    </>
  );
}

type Rect = [number, number, number, number];
type Link = { rect: Rect; url?: string; dest?: unknown };
type Comment = { rect: Rect; text: string; drawn: boolean };

function boxOf(viewport: PageViewport, rect: Rect) {
  const [x1, y1] = viewport.convertToViewportPoint(rect[0], rect[1]);
  const [x2, y2] = viewport.convertToViewportPoint(rect[2], rect[3]);
  return { left: Math.min(x1, x2), top: Math.min(y1, y2), width: Math.abs(x2 - x1), height: Math.abs(y2 - y1) };
}

// A comment already in the file, to read only. pdf.js draws its icon only when the file brings one, and never its text.
function CommentMark({ comment, viewport }: { comment: Comment; viewport: PageViewport }) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const box = boxOf(viewport, comment.rect);
  useEffect(() => {
    if (!open) return;
    const away = (e: Event) => (e instanceof KeyboardEvent ? e.key === "Escape" : !ref.current!.contains(e.target as Node)) && setOpen(false);
    window.addEventListener("pointerdown", away, true);
    window.addEventListener("keydown", away);
    return () => {
      window.removeEventListener("pointerdown", away, true);
      window.removeEventListener("keydown", away);
    };
  }, [open]);
  const right = box.left > viewport.width / 2;
  return (
    <div ref={ref} className={cn("absolute", open ? "z-10" : "z-[1]")} style={box} onPointerDown={(e) => e.stopPropagation()}>
      <button
        title={comment.text}
        aria-label={t("Commento")}
        aria-expanded={open}
        onClick={() => setOpen(!open)}
        className={cn("flex size-full cursor-pointer items-center justify-center rounded-[4px] text-black/70 outline-none focus-visible:ring-2 focus-visible:ring-ring", !comment.drawn && "bg-[#ffd23f] shadow-[0_1px_3px_oklch(0_0_0/0.3)]")}
      >
        {!comment.drawn && <MessageSquareText className="size-[65%]" strokeWidth={1.75} />}
      </button>
      {open && (
        <p role="note" className={cn("float-panel absolute top-full mt-1.5 max-h-60 w-64 overflow-y-auto rounded-[10px] px-3 py-2 text-[13px] break-words whitespace-pre-wrap select-text", right ? "right-0" : "left-0")}>
          {comment.text}
        </p>
      )}
    </div>
  );
}

// The PDF's own links and comments: web links open in the browser, internal ones jump to their page, comments show their text.
export function PageAnnotations({ page, viewport, active, onOpen }: { page: PDFPageProxy; viewport: PageViewport; active: boolean; onOpen: (l: { url?: string; dest?: unknown }) => void }) {
  const [links, setLinks] = useState<Link[]>([]);
  const [comments, setComments] = useState<Comment[]>([]);
  useEffect(() => {
    let alive = true;
    // pdf.js annotation objects are untyped
    page.getAnnotations().then((anns: any[]) => {
      if (!alive) return;
      setLinks(anns.filter((a) => a.subtype === "Link" && (a.url || a.dest)).map((a) => ({ rect: a.rect, url: a.url, dest: a.dest })));
      const said = (a: any) => [a.titleObj?.str, a.contentsObj?.str].filter(Boolean).join("\n");
      const texts = anns.filter((a) => a.subtype === "Text" && a.contentsObj?.str);
      setComments(
        texts
          .filter((a) => !a.inReplyTo)
          .map((a) => ({ rect: a.rect, drawn: a.hasAppearance, text: [a, ...texts.filter((r) => r.inReplyTo === a.id)].map(said).join("\n\n") })),
      );
    });
    return () => {
      alive = false;
    };
  }, [page]);
  return (
    <div className={cn(!active && "pointer-events-none")}>
      {links.map((l, i) => (
        <button
          key={i}
          title={l.url ?? t("Vai alla pagina")}
          aria-label={l.url ? t("Apri {url}", { url: l.url }) : t("Vai alla pagina collegata")}
          className="absolute z-[1] cursor-pointer rounded-[2px] hover:bg-ink/10"
          style={boxOf(viewport, l.rect)}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => onOpen(l)}
        />
      ))}
      {comments.map((c, i) => (
        <CommentMark key={i} comment={c} viewport={viewport} />
      ))}
    </div>
  );
}
