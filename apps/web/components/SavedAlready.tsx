import * as React from "react";
import type { StockRepeat } from "@routeflow/types";
import { mintSaleKey } from "@routeflow/types/sale-attempt";
import { Button } from "@routeflow/ui/web";

export const change = new Intl.NumberFormat("en-US", { signDisplay: "exceptZero" });
const at = (iso?: string) =>
  iso
    ? ` at ${new Date(iso).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}`
    : "";

/** The "already saved" answer, until the form is changed after it; `same` = the form holds the entry it is about. */
export function useRepeat<T extends StockRepeat>(
  data: T | undefined,
  sent: unknown,
  entry: unknown,
) {
  const now = JSON.stringify(entry);
  const same = now === JSON.stringify(sent);
  const [held, setHeld] = React.useState({ data, now });
  if (held.data !== data) setHeld({ data, now });
  else if (held.now && held.now !== now) setHeld({ data, now: "" });
  return { same, repeat: data?.replayed && (same || held.now === now) ? data : null };
}

/** W-3412: what a press that changed nothing says; `stock` words pieces in the window's own units. */
export const savedAlready = (
  answer: StockRepeat & { stockAfter: unknown },
  [entry, did]: [string, string],
  stock: (n: number) => string,
) =>
  `This ${entry} was already saved${at(answer.savedAt)}, so this press ${did} nothing. Stock after it: ${stock(Number(answer.stockAfter))}. Stock when you pressed again: ${stock(answer.stockNow ?? 0)}.` +
  (answer.correctedAt
    ? ` Corrections and counts since then: ${change.format(answer.correctedSince ?? 0)}, the last${at(answer.correctedAt)}.`
    : "");

/** Makes the entry again, on purpose. Dead for its first second, so a double press on Save can't hit it. */
export function AgainButton({ label, onPress }: { label: string; onPress: (key: string) => void }) {
  const [key] = React.useState(mintSaleKey);
  const [ready, setReady] = React.useState(false);
  React.useEffect(() => {
    const timer = setTimeout(() => setReady(true), 1000);
    return () => clearTimeout(timer);
  }, []);
  const look = "mt-2 flex min-h-[44px] whitespace-normal sm:min-h-0";
  const press = { type: "button", disabled: !ready, onClick: () => onPress(key) } as const;
  return (
    <Button {...press} variant="secondary" className={look}>
      {label}
    </Button>
  );
}
