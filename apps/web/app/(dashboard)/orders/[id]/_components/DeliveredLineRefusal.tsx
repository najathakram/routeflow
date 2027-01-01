"use client";

import { displayProductName } from "@/lib/product-display";
import Link from "next/link";
import { Button } from "@routeflow/ui/web";
import { DEAD_RETURN_STATUS_VALUES } from "@routeflow/pricing";
import { Lock, RotateCcw } from "lucide-react";
import { API_ERROR_CODES, type LineLockedReason } from "@routeflow/types";
import { lockedLineHint } from "@/lib/order-line-lock";
import { useHasAddon } from "@/lib/api/tobacco";
import { ORDERS_INLINE_RETURNS_ADDON } from "@/lib/api/addons";
import { RecordReturnAction } from "../../../returns/_components/RecordReturnAction";
import { useReturns } from "@/lib/api/returns";
import { useNoticeInView } from "./OrderOverpayNotice";
import { orderReturnsParams } from "./OrderReturnsPanel";

/** The refused delivered line, as the page keeps it until the edit ends or the order reopens. */
export interface DeliveredRefusal {
  name: string;
  /** The server's `lockedReason` for the line (REOPEN_FIRST means reopening the order is the step). */
  reason: LineLockedReason | null;
  /** The sentence for the line's server reason (the shared copy, never the raw response text). */
  message: string;
}

type RefusedLine = {
  id?: string;
  deliveredQty?: unknown;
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
  lines: ReadonlyArray<RefusedLine>,
  sent: ReadonlyArray<{ id?: string }>,
): DeliveredRefusal | null {
  const code = (err as { response?: { data?: { code?: string } } })?.response?.data?.code;
  if (code !== API_ERROR_CODES.LINE_ALREADY_DELIVERED) return null;
  const delivered = lines.filter((l) => Number(l.deliveredQty ?? 0) > 0);
  const line = delivered.find((l) => sent.some((u) => u.id === l.id)) ?? delivered[0];
  const p = line?.product;
  const name =
    (p?.name ? displayProductName({ ...p, name: p.name }) : null) ??
    line?.productName ??
    "This line";
  return {
    name,
    reason: line?.lockedReason ?? null,
    message: lockedLineHint(line ?? {}, name),
  };
}

/**
 * W-1762: the save of an edit that touched a DELIVERED line was refused. A toast fades, so the refusal stays here alone, above
 * the lines, naming the line and saying the server's reason. "Reopen order" (the page's existing reopen flow) is offered only
 * when the server's reason for that line is REOPEN_FIRST; ROUTE (a driver delivered it) offers "Record a return" where the
 * returns add-on is on; RETURN links to the order's live return; any other reason shows its own sentence and no button.
 */
export function DeliveredLineRefusal({
  refusal,
  onReopen,
  order,
}: {
  refusal: DeliveredRefusal;
  onReopen: () => void;
  /** The order a return is recorded on; left out for a person who can't record one. */
  order?: { id: string; customerId: string; customer?: { businessName?: string } };
}) {
  const reopen = refusal.reason === "REOPEN_FIRST";
  const hasReturns = useHasAddon(ORDERS_INLINE_RETURNS_ADDON);
  const returnOn = refusal.reason === "ROUTE" && hasReturns ? order : undefined;
  // What OrderReturnsPanel already loaded on this page: read from the cache, never asked again.
  const { data } = useReturns(orderReturnsParams(order?.id), { enabled: false });
  const dead: readonly string[] = DEAD_RETURN_STATUS_VALUES;
  const liveReturn =
    refusal.reason === "RETURN" ? data?.data?.find((r) => !dead.includes(r.status)) : undefined;
  const noticeRef = useNoticeInView(refusal);
  return (
    <div
      ref={noticeRef}
      role="alert"
      tabIndex={-1}
      data-testid="delivered-line-refusal"
      className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-surface-border bg-surface-raised p-3 focus:outline-none focus-visible:ring-2 focus-visible:ring-navy"
    >
      <p className="flex min-w-0 flex-1 items-start gap-1.5 text-sm text-navy">
        <Lock className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
        <span>
          {refusal.name}: {refusal.message} Nothing was saved.
          {reopen && " Then save again."} Undelivered lines can still be edited.
          {returnOn && " If items came back, record a return."}
        </span>
      </p>
      {reopen && (
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<RotateCcw className="h-4 w-4" />}
          onClick={onReopen}
        >
          Reopen order
        </Button>
      )}
      {liveReturn && (
        <Link
          href={`/returns/${liveReturn.id}`}
          className="inline-flex h-11 items-center rounded-md border px-3 text-sm"
        >
          Open the return
        </Link>
      )}
      {returnOn && (
        <RecordReturnAction
          customerId={returnOn.customerId}
          customerName={returnOn.customer?.businessName}
          orderId={returnOn.id}
          allowRefund
          label="Record a return"
        />
      )}
    </div>
  );
}
