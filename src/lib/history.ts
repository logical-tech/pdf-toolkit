import { useCallback, useState } from "react";

const LIMIT = 100;
const MERGE_MS = 1000;

type History<T> = { present: T; past: T[]; future: T[]; group: string; time: number };

export const start = <T>(present: T): History<T> => ({ present, past: [], future: [], group: "", time: 0 });

// Changes that share a `group` within a second fold into one step, so a drag or a run of keystrokes undoes as a whole;
// `null` as the group applies a change without recording it.
export function change<T>(h: History<T>, f: (prev: T) => T, group: string | null, now: number): History<T> {
  const present = f(h.present);
  if (present === h.present) return h;
  if (group === null) return { ...h, present };
  if (group === h.group && now - h.time < MERGE_MS) return { ...h, present, time: now };
  return { present, past: [...h.past.slice(-(LIMIT - 1)), h.present], future: [], group, time: now };
}

export const undo = <T>(h: History<T>): History<T> => (h.past.length ? { ...start(h.past.at(-1)!), past: h.past.slice(0, -1), future: [h.present, ...h.future] } : h);
export const redo = <T>(h: History<T>): History<T> => (h.future.length ? { ...start(h.future[0]), past: [...h.past, h.present], future: h.future.slice(1) } : h);

export function useHistory<T>(initial: T) {
  const [h, setH] = useState(() => start(initial));
  const set = useCallback((f: (prev: T) => T, group: string | null = "edit") => {
    const now = Date.now();
    setH((s) => change(s, f, group, now));
  }, []);
  return {
    state: h.present,
    set,
    undo: useCallback(() => setH(undo), []),
    redo: useCallback(() => setH(redo), []),
    reset: useCallback((value: T) => setH(start(value)), []),
    canUndo: h.past.length > 0,
    canRedo: h.future.length > 0,
  };
}
