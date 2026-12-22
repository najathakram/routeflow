"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { OrderSuggestionProduct } from "@routeflow/types";
import type { useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { useOrderSuggestions } from "@/lib/api/order-suggestions";
import type { Customer } from "@/lib/api/customers";
import {
  mergeOrderedIntoLine,
  ORDER_AGAIN_COPY,
  type OrderedAdd,
} from "../../orders/_components/order-again";
import { useOrderSuggestionActions } from "../../orders/_components/use-order-suggestion-actions";
import type { StartedFrom } from "../_components/invoice-line-start";
import { chooseUnit } from "./invoice-line-unit-adapter";
import type { InvoiceBasis } from "./_components/InvoiceBasisChooser";
import type { LineItemState } from "./_components/use-sale-submit";

const CANT_SELL_COPY = "That customer can't be sold to here. Pick another customer.";
const HAS_LINES_COPY = "Nothing was added: the invoice already has lines.";
const chargesMessage = (n: number) =>
  n === 1 ? "1 charge typed by hand wasn't copied" : `${n} charges typed by hand weren't copied`;
const mixesMessage = (n: number) =>
  n === 1 ? "1 mix line wasn't copied" : `${n} mix lines weren't copied`;

/** `held`: the product of a line already added, hidden so the next add of it can't merge into it. */
type Line = LineItemState & { startedFrom?: StartedFrom; held?: string };

interface Deps {
  basis: InvoiceBasis | null;
  setBasis: (b: InvoiceBasis) => void;
  customer: Customer | null;
  setCustomer: (c: Customer) => void;
  /** The customer's prices aren't in yet: nothing may be added. */
  blocked: boolean;
  items: LineItemState[];
  setItems: React.Dispatch<React.SetStateAction<LineItemState[]>>;
  /** The page's own "pick a product". */
  add: (product: OrderSuggestionProduct) => void;
  tierFor: (productId: string) => number;
  toast: ReturnType<typeof useToast>["toast"];
}

/**
 * W-2605: what `/invoices/new` was opened with. `?customerId=` picks the customer; with `&orderId=` (Sell again) it also
 * adds that sale's lines, once per opening, through the page's own add path, so every price is today's. Nothing is saved.
 * The address is read from `window.location` after mount (no `useSearchParams`, so no Suspense boundary).
 */
export function useSellAgain(d: Deps) {
  const [ask, setAsk] = React.useState<{ customerId: string; orderId: string | null } | null>(null);
  const picked = React.useRef(false);
  const added = React.useRef(false);

  React.useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const customerId = q.get("customerId");
    if (!customerId) return;
    const orderId = q.get("orderId");
    setAsk({ customerId, orderId });
    if (orderId) d.setBasis("newSale");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the address is read once per opening
  }, []);

  const { data: wanted } = useQuery<Customer & { user?: { status?: string } }>({
    queryKey: ["customers", ask?.customerId],
    queryFn: () => apiClient.get(`/customers/${ask!.customerId}`).then((r) => r.data),
    enabled: !!ask,
  });
  const { data: suggestions, isError } = useOrderSuggestions(
    ask?.orderId ? ask.customerId : null,
    ask?.orderId,
  );

  React.useEffect(() => {
    if (!wanted?.id || picked.current) return;
    picked.current = true;
    // The walk-in and a suspended customer are never offered on a sale.
    if (wanted.isWalkIn || wanted.user?.status === "SUSPENDED") {
      d.toast({ title: CANT_SELL_COPY, variant: "info" });
    } else if (!d.customer) d.setCustomer(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the customer is read
  }, [wanted]);

  React.useEffect(() => {
    if (isError) d.toast({ title: ORDER_AGAIN_COPY.addFailed, variant: "error" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the failure alone
  }, [isError]);

  const addOrdered = (product: OrderSuggestionProduct, { qty, unit }: OrderedAdd) => {
    d.add(product);
    d.setItems((prev) => {
      const fresh = prev.find((l) => l.productId === product.id) as Line | undefined;
      if (!fresh) return prev;
      // A remembered ("last given") price is never carried over: today's price only.
      const today: Line = fresh.startedFrom
        ? {
            ...fresh,
            unitPrice: fresh.startedFrom.tierPrice,
            priceType: "STANDARD",
            startedFrom: undefined,
          }
        : fresh;
      let next = prev.map((l) => (l === fresh ? today : l));
      if (unit) next = chooseUnit(next, fresh.key, unit, false, d.tierFor);
      return next.map((l) => {
        if (l.key !== fresh.key) return l;
        const empty = { ...l, qty: 0, boxes: l.boxes && 0, pieces: l.pieces && 0 };
        return { ...mergeOrderedIntoLine(empty, qty), productId: undefined, held: product.id };
      });
    });
  };

  const { orderAgain } = useOrderSuggestionActions({
    suggestions,
    tierFor: d.tierFor,
    toast: d.toast,
    addLine: (product, _level, { ordered }) => {
      addOrdered(product, ordered!);
      return { created: true };
    },
  });

  const order = suggestions?.order;
  React.useEffect(() => {
    if (added.current || !order || d.blocked || d.basis !== "newSale") return;
    if (d.customer?.id !== ask?.customerId) return;
    added.current = true;
    if (d.items.some((i) => i.productId || i.description)) {
      d.toast({ title: HAS_LINES_COPY, variant: "info" });
      return;
    }
    void orderAgain({ ...order, orderNumber: "the earlier sale" }).then(() => {
      d.setItems((prev) =>
        prev.map((l: Line) => (l.held ? { ...l, productId: l.held, held: undefined } : l)),
      );
      if (order.charges) d.toast({ title: chargesMessage(order.charges), variant: "info" });
      if (order.mixes) d.toast({ title: mixesMessage(order.mixes), variant: "info" });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the sale, the customer and the prices are in
  }, [order, d.blocked, d.basis, d.customer?.id]);
}
