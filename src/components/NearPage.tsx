import { useEffect, useRef, useState, type ReactNode } from "react";

// Draws a page only near the viewport: its bitmap holds about 12 MB for an A4 on a Retina screen, so a long document would
// otherwise fill the memory while scrolling. Once seen, a page keeps its text, or selections, searches and typing would
// lose it. The empty sheet keeps the same size, so the scroll position never moves.
export function NearPage({ id, number, width, height, children }: { id: string; number: number; width: number; height: number; children: (near: boolean) => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [near, setNear] = useState(false);
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current!;
    const io = new IntersectionObserver(
      (entries) => {
        const now = entries.at(-1)!.isIntersecting;
        setNear(now);
        if (now) setSeen(true);
      },
      { root: el.closest("main"), rootMargin: "800px" },
    );
    io.observe(el);
    return () => io.disconnect();
  }, []);
  return (
    <div ref={ref} className="flex flex-col items-center gap-3" data-page-id={id}>
      {seen ? children(near) : <div className="paper shrink-0" style={{ width, height }} />}
      <span className="text-xs text-muted-foreground tabular-nums">{number}</span>
    </div>
  );
}
