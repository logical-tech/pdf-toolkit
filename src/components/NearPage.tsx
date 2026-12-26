import { useEffect, useRef, useState, type ReactNode } from "react";

// Mounts a page only near the viewport: a drawn A4 page holds about 12 MB on a Retina screen, so a long document would
// otherwise fill the memory while scrolling. The empty sheet keeps the same size, so the scroll position never moves.
export function NearPage({ id, number, width, height, children }: { id: string; number: number; width: number; height: number; children: () => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  useEffect(() => {
    const el = ref.current!;
    // Text being typed or selected must stay, or it would be lost.
    const inUse = () => el.contains(document.activeElement) || !!getSelection()?.containsNode(el, true);
    const io = new IntersectionObserver((entries) => setNear(entries.at(-1)!.isIntersecting || inUse()), { root: el.closest("main"), rootMargin: "800px" });
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className="flex flex-col items-center gap-3" data-page-id={id}>
      {near ? children() : <div className="paper shrink-0" style={{ width, height }} />}
      <span className="text-xs text-muted-foreground tabular-nums">{number}</span>
    </div>
  );
}
