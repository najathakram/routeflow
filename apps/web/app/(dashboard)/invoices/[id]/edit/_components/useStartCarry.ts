import * as React from "react";

/**
 * W-1870 E6: changing the customer re-reads the invoice and re-seeds the form, which would drop the lines picked here and
 * not yet saved. A line that was STARTED at the last price (`startedFrom`) is carried across the move and re-priced for the
 * new customer (their tier price, or their own start); saved lines are never touched, and any OTHER unsaved edit still holds
 * the Change customer card shut (`dirtyBesidesStarts`), exactly as before.
 */
interface CarryLine {
  id?: string;
  key: string;
  productId?: string;
  description: string;
  unitPrice: number;
  offeredPrice?: number;
  startedFrom?: unknown;
}

const isUnsavedStart = (i: CarryLine) => !i.id && !!i.startedFrom;

export function useStartCarry<T extends CarryLine>(o: {
  initialized: boolean;
  formValue: { items: T[] } & Record<string, unknown>;
  setItems: (f: (prev: T[]) => T[]) => void;
  /** The new customer's prices and memory are settled (and the form is re-seeded). */
  ready: boolean;
  /** The line as it stands for the NEW customer: its tier price, or its own start. */
  reprice: (line: T) => Partial<T>;
}) {
  const seedSig = React.useRef<string | null>(null);
  const carried = React.useRef<T[] | null>(null);
  const sig = JSON.stringify({
    ...o.formValue,
    items: o.formValue.items.filter((i) => !isUnsavedStart(i)),
  });
  if (!o.initialized) seedSig.current = null;
  else if (seedSig.current === null) seedSig.current = sig;
  const { initialized, ready, setItems, reprice } = o;
  const repriceRef = React.useRef(reprice);
  repriceRef.current = reprice;
  React.useEffect(() => {
    const lines = carried.current;
    if (!lines || !initialized || !ready) return;
    carried.current = null;
    setItems((prev) => [
      ...prev.filter((i) => i.productId || i.description.trim()),
      ...lines.map((l) => ({ ...l, ...repriceRef.current(l) })),
    ]);
  }, [initialized, ready, setItems]);
  return {
    dirtyBesidesStarts: initialized && seedSig.current !== null && seedSig.current !== sig,
    /** Call just before the move re-seeds the form. */
    carryNow: () => {
      carried.current = o.formValue.items.filter(isUnsavedStart);
    },
  };
}
