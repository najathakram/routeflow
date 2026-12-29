import * as React from "react";
import { act } from "@testing-library/react";

/**
 * The app's router as a page sees it: while the next page loads, the old one stays on screen, and a new address takes its
 * place. Wrap the page in it and let the mocked `push` call `holdOpening`; `pressNewInvoice` is /invoices/new again.
 */
let go: (to: Promise<void> | null) => void;

export function OpeningRouter({ children }: { children: React.ReactNode }) {
  const [to, setTo] = React.useState<Promise<void> | null>(null);
  go = setTo;
  if (to) React.use(to);
  return children;
}

export const holdOpening = () => go(new Promise(() => {}));
export const pressNewInvoice = () => act(async () => React.startTransition(() => go(null)));
