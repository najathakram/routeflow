import * as React from "react";

/**
 * W-3766: a form over a record the page may read again while the form is open. Opening fills every field from `stored`;
 * a later read changes a field only while it still holds the value it was last filled with, so what was typed stays.
 * A layout effect: no frame shows a new record beside the old figures.
 */
export function useKeepTyped<T extends object>(open: boolean, stored: T) {
  const [values, setValues] = React.useState(stored);
  const filled = React.useRef<Partial<T> | null>(null); // null = closed
  React.useLayoutEffect(() => {
    const last = filled.current;
    if (!open) {
      filled.current = null;
      return;
    }
    const fresh = Object.fromEntries(
      Object.entries(stored).filter(
        ([k]) => !last || Object.is(values[k as keyof T], last[k as keyof T]),
      ),
    ) as Partial<T>;
    filled.current = { ...last, ...fresh };
    setValues((v) => (last ? { ...v, ...fresh } : stored));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- a caller builds `stored` on every draw: only its content counts
  }, [open, JSON.stringify(stored)]);
  const change = (patch: Partial<T>) => setValues((v) => ({ ...v, ...patch }));
  return [values, change] as const;
}
