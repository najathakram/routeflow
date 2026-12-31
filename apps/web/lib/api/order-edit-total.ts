import * as React from "react";
import type { OrderEditTotal } from "@routeflow/types";

/**
 * W-3683: the server's figures for an edit that isn't saved. `body` is what the save would send, null when there is nothing
 * to ask. After 350 ms of quiet one request goes, one at a time; an answer for an older body, or one that comes back while
 * `saving` or after the edit has ended, is dropped. A busy server (429, 503) is asked once more after 2 s, unless the body
 * has changed. While `pending`, `figures` are the last ones; null when none came back.
 */
export function useOrderEditTotal<B>(
  body: B | null,
  ask: (body: B) => Promise<OrderEditTotal>,
  saving: boolean,
): { figures?: OrderEditTotal | null; pending: boolean } {
  const key = body && JSON.stringify(body);
  const [answer, setAnswer] = React.useState<{ key: string; figures: OrderEditTotal | null }>();
  const [asking, setAsking] = React.useState(false);
  const [busyKey, setBusyKey] = React.useState<string>();
  const wanted = React.useRef<string | null>(null);
  wanted.current = saving ? null : key;
  React.useEffect(() => {
    if (!key) setAnswer(undefined);
    if (!body || !key || saving || asking || answer?.key === key) return;
    const again = busyKey === key;
    const wait = again ? 2_000 : 350;
    const timer = window.setTimeout(async () => {
      setAsking(true);
      let busy = false;
      let figures: OrderEditTotal | null = null;
      try {
        const got = await ask(body);
        if (Array.isArray(got?.lines)) figures = got;
      } catch (err) {
        const status = (err as { response?: { status?: number } })?.response?.status;
        busy = !again && (status === 429 || status === 503);
        // refused or failed: a dash, and the save is still there to say why
      }
      setBusyKey(busy ? key : undefined);
      if (!busy && wanted.current === key) setAnswer({ key, figures });
      setAsking(false);
    }, wait);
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
export function figuresLine(figures: OrderEditTotal | null, rows: Row[], row: Row) {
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
