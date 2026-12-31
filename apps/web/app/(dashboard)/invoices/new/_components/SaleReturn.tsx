"use client";

import * as React from "react";
import { API_ERROR_CODES, type InlineReturnLinesRequest } from "@routeflow/types";
import type { Customer } from "@/lib/api/customers";
import { useDeniedGroups } from "@/lib/api/my-permissions";
import { fmt } from "@/lib/formatting";
import { useStaffAccess } from "@/lib/staff-access";
import {
  OrderInlineReturnsSection,
  type OrderInlineReturnsSectionHandle,
} from "../../../orders/_components/OrderInlineReturnsSection";
import { netOfReturn } from "../../../orders/_components/net-of-return";
import {
  isGuardHandledRefusal,
  useOrderInlineReturnSave,
} from "../../../orders/_components/use-order-inline-return-save";

export const DRAFT_WITH_RETURN_COPY = "Save the sale to record the return.";

/** A return already sent with a sale whose answer was lost, put back after a reload (its form fields are gone). */
interface SentReturn {
  customerId: string;
  lines: InlineReturnLinesRequest;
  credit: number;
}

/** W-3736: goods taken back in New sale. The section, its keys and its credit are Create Order's own. */
export function useSaleReturn(customer: Customer | null, onBlocked: (message: string) => void) {
  const { limited } = useStaffAccess();
  const mayTakeBack = !useDeniedGroups().includes("ORDERS") && !limited;
  const customerId = mayTakeBack && customer?.isWalkIn !== true ? customer?.id : undefined;
  const ref = React.useRef<OrderInlineReturnsSectionHandle>(null);
  const save = useOrderInlineReturnSave(ref, (_why, message) => onBlocked(message));
  const [quoted, setQuoted] = React.useState(0);
  const [sentReturn, setSentReturn] = React.useState<SentReturn | null>(null);
  const sent = sentReturn?.customerId === customer?.id ? sentReturn : null;
  return {
    ref,
    customerId,
    sent,
    setSentReturn,
    setQuoted,
    credit: sent ? sent.credit : quoted,
    refusalMessage: save.refusalMessage,
    refusalReturn: save.refusalReturn,
    typed: () => !!(sent ?? ref.current?.getDraft()),
    /** The return to send: `undefined` = none, `null` = blocked (the reason went to `onBlocked`). */
    prepare: () => sent?.lines ?? (customerId ? save.prepare(customerId, "") : undefined),
    saved() {
      save.onSuccess();
      setSentReturn(null);
    },
    /** Nothing was written. A return the server already holds keeps its key, so it can never be credited twice. */
    refused(err: unknown) {
      const { response } = err as { response?: { data?: { code?: string } } };
      if (response?.data?.code === API_ERROR_CODES.INLINE_RETURN_KEY_TAKEN) return;
      save.onError(err, isGuardHandledRefusal(err));
    },
  };
}

type SaleReturn = ReturnType<typeof useSaleReturn>;

export function SaleReturnSection({ ret }: { ret: SaleReturn }) {
  if (ret.sent)
    return (
      <div className="space-y-1 rounded-lg border border-surface-border p-3 text-sm text-navy">
        <p>{`This sale includes a return worth ${fmt(ret.credit)}.`}</p>
        {ret.refusalMessage && <p className="text-danger">{ret.refusalMessage}</p>}
        <button
          type="button"
          className="min-h-11 font-semibold text-danger"
          onClick={() => ret.setSentReturn(null)}
        >
          Remove return
        </button>
      </div>
    );
  if (!ret.customerId) return null;
  return (
    <OrderInlineReturnsSection
      key={ret.customerId}
      ref={ret.ref}
      customerId={ret.customerId}
      refusalMessage={ret.refusalMessage}
      refusalReturn={ret.refusalReturn}
      onQuoteTotalChange={ret.setQuoted}
    />
  );
}

/** The sale's Total and, with a return on it, what the return takes off: the summary card's rows, or the bottom bar's. */
export function SaleTotal({ total, credit, bar }: { total: number; credit: number; bar?: true }) {
  const { payTotal, storeCredit, returned } = netOfReturn(total, credit);
  const back = returned > 0;
  const rows = [
    ...(back ? [["Total", fmt(total)] as const, ["Return", `−${fmt(returned)}`] as const] : []),
    [back ? "Amount due" : bar ? "Total amount" : "Total", fmt(back ? payTotal : total)] as const,
    ...(storeCredit > 0 ? [["Credit left", fmt(storeCredit)] as const] : []),
  ];
  const main = back ? 2 : 0;
  if (bar)
    return (
      <div className="shrink-0 text-right xl:hidden">
        {rows.map(([label, amount], i) =>
          i === main ? (
            <React.Fragment key={label}>
              <p className={`text-xs text-navy/70 ${back ? "" : "max-[480px]:sr-only"}`}>{label}</p>
              <p className="text-lg font-bold text-navy max-[480px]:text-base">{amount}</p>
            </React.Fragment>
          ) : (
            <p key={label} className="text-xs text-navy/70">{`${label} ${amount}`}</p>
          ),
        )}
      </div>
    );
  return rows.map(([label, amount], i) => (
    <div
      key={label}
      className={`flex justify-between ${i === 0 || i === main ? "border-t border-surface-border pt-2" : ""}`}
    >
      <dt className={i === main ? "font-semibold text-navy" : "text-navy/70"}>{label}</dt>
      <dd className={i === main ? "text-base font-bold text-navy" : "font-medium text-navy"}>
        {amount}
      </dd>
    </div>
  ));
}
