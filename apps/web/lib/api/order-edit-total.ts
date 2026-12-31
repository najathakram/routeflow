import * as React from "react";

/** What `POST …/items/total` answers: the order as its save would store it. */
export interface OrderEditFigures {
  subtotal: number;
  tax: number;
  categoryTax: number;
  shippingFee: number;
  discount: number;
  total: number;
  lines: {
    id: string;
    productId: string | null;
    qty: number;
    freeUnits: number;
    subtotal: number;
  }[];
}

/**
 * W-3683: the server's figures for an edit that isn't saved. `body` is what the save would send, null when there is nothing
 * to ask. After 350 ms of quiet one request goes, one at a time; an answer for an older body, or one that comes back while
 * `saving` or after the edit has ended, is dropped. While `pending`, `figures` are the last ones; null when none came back.
 */
export function useOrderEditTotal<B>(
  body: B | null,
  ask: (body: B) => Promise<OrderEditFigures>,
  saving: boolean,
): { figures?: OrderEditFigures | null; pending: boolean } {
  const key = body && JSON.stringify(body);
  const [answer, setAnswer] = React.useState<{ key: string; figures: OrderEditFigures | null }>();
  const [asking, setAsking] = React.useState(false);
  const wanted = React.useRef<string | null>(null);
  wanted.current = saving ? null : key;
  React.useEffect(() => {
    if (!key) setAnswer(undefined);
    if (!body || !key || saving || asking || answer?.key === key) return;
    const timer = window.setTimeout(async () => {
      setAsking(true);
      let figures: OrderEditFigures | null = null;
      try {
        const got = await ask(body);
        if (Array.isArray(got?.lines)) figures = got;
      } catch {
        // refused or failed: a dash, and the save is still there to say why
      }
      if (wanted.current === key) setAnswer({ key, figures });
      setAsking(false);
    }, 350);
    return () => window.clearTimeout(timer);
    // keyed on the body's text: it is built anew on every render
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, saving, asking, answer]);
  return key
    ? { figures: answer?.figures, pending: answer?.key !== key }
    : { figures: undefined, pending: false };
}

type Row = {
  id: string;
  productId: string | null;
  qty?: number;
  isNew?: boolean;
  cancelled?: boolean;
};

/**
 * The answer's line for a row: by id, else (an added line; on the portal every line) by product and place. A row the save
 * leaves out, taken off or added with 0, takes no place. None when the numbers differ.
 */
export function figuresLine(figures: OrderEditFigures | null, rows: Row[], row: Row) {
  const own = figures?.lines.find((l) => l.id === row.id);
  if (own || !figures) return own;
  const rest = <T extends Row>(of: T[], other: Row[]) =>
    of.filter(
      (a) => (a.productId || null) === (row.productId || null) && !other.some((b) => b.id === a.id),
    );
  const added = rest(rows, figures.lines).filter((r) => !r.cancelled && !(r.isNew && !r.qty));
  const lines = rest(figures.lines, rows);
  return lines.length === added.length ? lines[added.indexOf(row)] : undefined;
}
