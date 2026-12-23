import * as React from "react";
import type { useToast } from "@routeflow/ui/web";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { serverDidNotJudge } from "@/lib/refresh-no-answer";

/** W-2762 / W-2754: what the composer says about a create whose answer was lost, or that was answered by a replay. */
const UNCONFIRMED_COPY =
  "We couldn't confirm that your invoice was saved. Press Save again. It won't be made twice.";
const REPLAYED_COPY = "Your earlier invoice had already been saved. No second invoice was made.";

// The toast viewport's own bottom offset reads it (B1182): the message stays up, so it must not cover the Save it asks for.
const TOAST_INSET = "--toast-bottom-inset";

export function useInvoiceCreateAnswer(
  { toast, dismiss }: ReturnType<typeof useToast>,
  barHeight: number,
) {
  const bar = React.useRef(barHeight);
  bar.current = barHeight;
  const api = React.useRef({ toast, dismiss });
  api.current = { toast, dismiss };
  const [answer] = React.useState(() => {
    let shown: string | undefined;
    let failed: unknown;
    const close = () => {
      if (shown) api.current.dismiss(shown);
      shown = undefined;
    };
    /** True when the answer is a replay, and then it was said. */
    const replayed = (invoice: { replayed?: boolean } | undefined) => {
      if (!invoice?.replayed) return false;
      api.current.toast({ title: REPLAYED_COPY, variant: "info", duration: LONG_TOAST_MS });
      return true;
    };
    /** For an error of the CREATE call only. True when nobody judged it, and then it was said. */
    const unconfirmed = (err: unknown) => {
      if (!serverDidNotJudge(err)) return false;
      close();
      const root = document.documentElement.style;
      root.setProperty(TOAST_INSET, `${bar.current + 12}px`);
      shown = api.current.toast({
        title: UNCONFIRMED_COPY,
        variant: "warning",
        duration: Infinity,
        onDismiss: () => root.removeProperty(TOAST_INSET),
      });
      return true;
    };
    return {
      close,
      replayed,
      unconfirmed,
      /** Wraps an awaited create, remembering its error so a later catch knows where it came from. */
      async create<T extends { replayed?: boolean }>(call: Promise<T>): Promise<T> {
        try {
          const invoice = await call;
          replayed(invoice);
          return invoice;
        } catch (err) {
          failed = err;
          throw err;
        }
      },
      unconfirmedCreate: (err: unknown) => err === failed && unconfirmed(err),
    };
  });
  React.useEffect(() => answer.close, [answer]);
  return answer;
}
