"use client";

import * as React from "react";
import { displayProductName } from "@/lib/product-display";
import { Lock } from "lucide-react";
import { useToast } from "@routeflow/ui/web";
import { API_ERROR_CODES, type LineEditMode, type LineLockedReason } from "@routeflow/types";
import { lockedLineHint } from "@/lib/order-line-lock";

/** The refused delivered line, as the page keeps it until the edit ends. */
export interface DeliveredRefusal {
  name: string;
  /** The sentence for the line's server reason (the shared copy); a line that may be corrected names the return beside it. */
  message: string;
}

type RefusedLine = {
  id?: string;
  deliveredQty?: unknown;
  lineEditMode?: LineEditMode;
  lockedReason?: LineLockedReason | null;
  product?: {
    name?: string | null;
    variantName?: string | null;
    parentProductId?: string | null;
    parent?: { name: string } | null;
  } | null;
  productName?: string | null;
};

/**
 * W-1762: reads a 409 LINE_ALREADY_DELIVERED against the lines the save sent. The line is the first one in the payload that
 * has something delivered (the server refuses before any write); its reason and sentence are the server's, never re-derived.
 */
export function deliveredRefusalOf(
  err: unknown,
  { status, lineItems }: { status: string; lineItems: ReadonlyArray<RefusedLine> },
  sent: ReadonlyArray<{ id?: string }>,
  withReturn = false,
): DeliveredRefusal | null {
  const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
  if (code !== API_ERROR_CODES.LINE_ALREADY_DELIVERED) return null;
  const delivered = lineItems.filter((l) => Number(l.deliveredQty ?? 0) > 0);
  const line = delivered.find((l) => sent.some((u) => u.id === l.id)) ?? delivered[0];
  const p = line?.product;
  const name =
    (p?.name ? displayProductName({ ...p, name: p.name }) : null) ??
    line?.productName ??
    "This line";
  return {
    name,
    message:
      withReturn && line?.lineEditMode === "CORRECT"
        ? "Save the delivered-item changes first, then add the return."
        : lockedLineHint(line ?? {}, name, status),
  };
}

/** The toast beside the note: the same reason, so the two never disagree. */
export const deliveredRefusalToast = ({ message }: DeliveredRefusal) => ({
  title: "That line wasn't changed",
  description: `${message} Nothing was saved.`,
  variant: "error" as const,
});

/** Save and Publish say the same: Reload when the line was delivered after the editor opened (`capture` shows it), else its own reason. */
export function useDeliveredRefusal(
  order: Parameters<typeof deliveredRefusalOf>[1] | undefined,
  capture: (err: unknown, sent: ReadonlyArray<{ id?: string }>) => boolean,
) {
  const { toast } = useToast();
  const [refusal, setRefusal] = React.useState<DeliveredRefusal | null>(null);
  const refuse = (err: unknown, sent: ReadonlyArray<{ id?: string }>, withReturn: boolean) => {
    const r = order ? deliveredRefusalOf(err, order, sent, withReturn) : null;
    const own = r && !capture(err, sent) ? r : null;
    setRefusal(own);
    if (own) toast(deliveredRefusalToast(own));
  };
  return { refusal, refuse, clear: () => setRefusal(null) };
}

/**
 * W-1762: the save of an edit that touched a DELIVERED line was refused. A toast fades, so the refusal also stays here, above
 * the lines, naming the line and saying the server's reason. It offers no "Reopen order": that never opened a line (W-3175).
 */
export function DeliveredLineRefusal({ refusal }: { refusal: DeliveredRefusal }) {
  return (
    <div
      role="alert"
      data-testid="delivered-line-refusal"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-surface-border bg-surface-raised p-3"
    >
      <p className="flex min-w-0 flex-1 items-start gap-1.5 text-sm text-navy">
        <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {refusal.name}: {refusal.message} Nothing was saved.
        </span>
      </p>
    </div>
  );
}
