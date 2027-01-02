// W-3627: the Summary's discount and how the office changes it: here while nothing is billed, on the invoice where that
// page opens for the whole order (the order follows). Every figure and limit is the server's.
import * as React from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import Link from "next/link";
import { API_ERROR_CODES } from "@routeflow/types";
import { Button, Modal, TAP_TARGET, cn, useToast } from "@routeflow/ui/web";
import { MoneyInput } from "@/components/MoneyInput";
import { fetchInvoice } from "@/lib/api/invoices";
import { usePriceEditAllowed } from "@/lib/api/my-permissions";
import { useOrderEditTotal } from "@/lib/api/order-edit-total";
import { askOrderEditTotal, useUpdateOrderItems, type Order } from "@/lib/api/orders";
import { outcomeUnknown, UNCONFIRMED_COPY } from "@/lib/credit-note-error-copy";
import { formatMoney } from "@/lib/format";
import { ownedErrorLine } from "@/lib/read-only-refusal";
import {
  mirrorLines,
  mirrorRefusalWords,
} from "../../../invoices/[id]/edit/_components/mirror-edit";

const LINK = cn(TAP_TARGET, "-my-3 text-xs text-brand-700 hover:underline");
const NOTE = "basis-full text-xs font-normal text-navy/70";
const NOT_YET = ", so the discount can't be changed here yet.";
const CANCELLED = "This order was cancelled, so its discount can't change.";
const SAID: Record<string, string> = {
  [API_ERROR_CODES.MONEY_INVARIANT]: "The discount can't be more than the order's goods.",
  [API_ERROR_CODES.ORDER_REVISION_STALE]:
    "This order changed since you opened it. Check the new total, then save again.",
};

function refusalOf(err: unknown): string | null {
  const code = (err as { response?: { data?: { code?: string } } }).response?.data?.code ?? "";
  const other = outcomeUnknown(err) ? UNCONFIRMED_COPY : "The discount was not saved. Try again.";
  return mirrorRefusalWords(err, false) ?? SAID[code] ?? ownedErrorLine(err, () => other);
}

export function OrderDiscountLine({ order, staff }: { order: Order; staff: boolean }) {
  const { toast } = useToast();
  const qc = useQueryClient();
  // closed while it saves: the app-wide message says what this dialog no longer can
  const dialog = React.useRef<HTMLDivElement>(null);
  const save = useUpdateOrderItems({ localErrorToast: () => !!dialog.current });
  const opener = React.useRef<HTMLButtonElement>(null);
  // The order as the dialog opened: the page reads it again behind it, and someone else's change is not one made here.
  const [opened, setOpened] = React.useState<Order | null>(null);
  const [typed, setTyped] = React.useState<number | null>(null);
  const [refusal, setRefusal] = React.useState<string | null>(null);
  const off = Number(order.discountAmount ?? 0);
  const live = (order.invoices ?? []).filter((i) => i.status !== "VOID");
  const unbilled = order.lineItems.some(
    (l) =>
      l.status !== "CANCELLED" && (l.toBill ?? Number(l.qty) - Number(l.invoicedQty ?? 0)) > 0.001,
  );
  const mayEdit = usePriceEditAllowed() && staff && order.status !== "CANCELLED";
  const reads = useQueries({
    queries: (mayEdit && !unbilled ? live : []).map(({ id }) => ({
      queryKey: ["invoices", id],
      queryFn: () => fetchInvoice(id),
    })),
  });
  const sale = reads.flatMap((q) => q.data ?? []);
  // the rule of the server's `isEditableSaleGroup`, and each invoice's own answer that its page opens
  const group = sale[0]?.invoiceGroupId;
  const opens =
    sale.length === live.length &&
    (live.length === 1 ||
      (!!group && sale.every((i) => i.invoiceGroupId === group && !i.deliveryBatchId))) &&
    sale.every((i) =>
      i.status === "DRAFT" ? mirrorLines(i) : i.issuedEditOn && i.editAction === "EDIT",
    );
  const stuck = mayEdit && live.length > 0 && !opens && !reads.some((q) => q.isLoading);
  const draft = live.length === 1 && live[0]?.status === "DRAFT";
  const billed = `${unbilled ? "Part of this order" : "This order"} is billed`;
  const changed = !!opened && (typed ?? 0) !== Number(opened.discountAmount ?? 0);
  const body = { id: order.id, items: [], replaceAll: false, discountAmount: typed ?? 0 };
  const asked = useOrderEditTotal(changed ? body : null, askOrderEditTotal, save.isPending);
  const total = changed ? (asked.pending ? null : asked.figures?.total) : opened?.total;
  const type = (value: number | null) => {
    setRefusal(null);
    setTyped(value);
  };
  const send = () => {
    setRefusal(null);
    save.mutate(
      { ...body, expectedRevisionNumber: opened?.revisionNumber },
      {
        onSuccess: () => {
          toast({ title: "Discount saved", variant: "success" });
          setOpened(null);
        },
        onError: async (err) => {
          setRefusal(refusalOf(err));
          // the next save goes against the order as it is now; what was typed stays
          await qc.invalidateQueries({ queryKey: ["orders", order.id] });
          const now = qc.getQueryData<Order>(["orders", order.id]);
          setOpened((was) => was && (now ?? was));
        },
      },
    );
  };
  return (
    <div className="flex items-center justify-between gap-3">
      <dt className="text-navy/70">Discount</dt>
      <dd className="flex flex-wrap items-center justify-end gap-x-2 text-right font-medium text-navy">
        {off > 0 ? <span className="money text-success">-{formatMoney(off)}</span> : "None"}
        {mayEdit && !live.length && (
          <button
            ref={opener}
            type="button"
            aria-label="Edit discount"
            className={LINK}
            onClick={() => {
              type(off || null);
              setOpened(order);
            }}
          >
            Edit
          </button>
        )}
        {(mayEdit && opens ? live : []).map((i) => (
          <Link key={i.id} href={`/invoices/${i.id}/edit`} className={LINK}>
            Edit on {i.invoiceNumber}
          </Link>
        ))}
        {stuck && (
          <span className={NOTE}>
            {draft && !unbilled ? "Its invoice is a draft" : billed}
            {NOT_YET}
          </span>
        )}
        <Modal
          open={!!opened}
          onClose={() => setOpened(null)}
          title="Order discount"
          className="max-w-sm"
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            opener.current?.focus();
          }}
          footer={
            <>
              <Button variant="ghost" onClick={() => setOpened(null)} disabled={save.isPending}>
                Cancel
              </Button>
              <Button loading={save.isPending} disabled={!changed} onClick={send}>
                Save
              </Button>
            </>
          }
        >
          <div ref={dialog} className="space-y-2 text-left text-sm font-normal text-navy">
            <label htmlFor="order-discount" className="font-medium">
              Discount in dollars
            </label>
            <MoneyInput
              id="order-discount"
              className="h-11"
              value={typed}
              onChange={type}
              aria-invalid={!!refusal}
              aria-describedby="order-discount-refusal"
            />
            <p id="order-discount-refusal" role="alert" className="font-medium text-danger">
              {refusal && order.status === "CANCELLED" ? CANCELLED : refusal}
            </p>
            <p role="status" className="flex justify-between font-semibold">
              New total <span className="money">{total == null ? "—" : formatMoney(total)}</span>
            </p>
          </div>
        </Modal>
      </dd>
    </div>
  );
}
