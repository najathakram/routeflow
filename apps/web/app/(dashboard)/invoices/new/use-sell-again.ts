"use client";

import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import type { OrderSuggestionProduct } from "@routeflow/types";
import type { useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import { usePricesV2Pending } from "@/lib/api/units-v2";
import { useSaleActiveCustomersOnly } from "@/lib/client-switches";
import { useTenantFeatures } from "@/lib/tenant-features";
import { useOrderSuggestions } from "@/lib/api/order-suggestions";
import type { Customer } from "@/lib/api/customers";
import {
  mergeOrderedIntoLine,
  ORDER_AGAIN_COPY,
  type OrderedAdd,
} from "../../orders/_components/order-again";
import { useOrderSuggestionActions } from "../../orders/_components/use-order-suggestion-actions";
import { useLastGivenStart } from "../_components/useLastGivenStart";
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
type Line = LineItemState & { held?: string };

/** The customer read, with the two fields that say whether a sale may still be made to them. */
type Wanted = Customer & { user?: { status?: string }; deletedAt?: string | null };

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
 * adds that sale's lines, once per opening, through the page's own add path, so a line starts exactly as a hand pick would
 * ("last given" start and note included) and never at the old invoice's price. Nothing is saved.
 * The address is read from `window.location` after mount (no `useSearchParams`, so no Suspense boundary).
 */
export function useSellAgain(d: Deps) {
  const [ask, setAsk] = React.useState<{ customerId: string; orderId: string | null } | null>(null);
  const picked = React.useRef(false);
  const added = React.useRef(false);
  // The customer on the page now: the adds wait for unit ladders, and the page may move on meanwhile.
  const onPage = React.useRef(d.customer?.id);
  onPage.current = d.customer?.id;

  React.useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const customerId = q.get("customerId");
    if (!customerId) return;
    const orderId = q.get("orderId");
    setAsk({ customerId, orderId });
    if (orderId) d.setBasis("newSale");
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the address is read once per opening
  }, []);

  // Both reads must be fresh ones: a kept answer may hold an old price or a customer since held back.
  const customer = useQuery<Wanted>({
    queryKey: ["customers", ask?.customerId],
    queryFn: () => apiClient.get(`/customers/${ask!.customerId}`).then((r) => r.data),
    enabled: !!ask,
    staleTime: 0,
    refetchOnMount: "always",
  });
  const sale = useOrderSuggestions(ask?.orderId ? ask.customerId : null, ask?.orderId);
  const suggestions = sale.data;
  // The waits a hand pick has: the customer's price memory, and whether price layers are on.
  const memory = useLastGivenStart({ customerId: ask?.orderId ? ask.customerId : null });
  const layersUnknown = usePricesV2Pending();
  const features = useTenantFeatures();
  const activeOnly = useSaleActiveCustomersOnly();

  const wanted = customer.isFetchedAfterMount && !customer.isFetching ? customer.data : undefined;
  React.useEffect(() => {
    if (!wanted?.id || picked.current || customer.isError || features.isPending) return;
    picked.current = true;
    // The customer picker's own rule for who a sale may start with (useSellableCustomers, walk-in excluded).
    const status = wanted.user?.status;
    if (
      wanted.isWalkIn ||
      wanted.deletedAt ||
      status === "SUSPENDED" ||
      (status === "INACTIVE" && activeOnly)
    ) {
      d.toast({ title: CANT_SELL_COPY, variant: "info" });
    } else if (!d.customer) d.setCustomer(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the customer and the switch are read
  }, [wanted, features.isPending]);

  const failed = customer.isError || sale.isError;
  React.useEffect(() => {
    if (failed) d.toast({ title: ORDER_AGAIN_COPY.addFailed, variant: "error" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the failure alone
  }, [failed]);

  const addOrdered = (product: OrderSuggestionProduct, { qty, unit }: OrderedAdd) => {
    d.add(product);
    d.setItems((prev) => {
      const fresh = prev.find((l) => l.productId === product.id) as Line | undefined;
      if (!fresh) return prev;
      const next = unit ? chooseUnit(prev, fresh.key, unit, false, d.tierFor) : prev;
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
      // Never one customer's prices on another: stop as soon as the page's customer changes.
      if (onPage.current !== ask?.customerId) return { created: false, refused: true };
      addOrdered(product, ordered!);
      return { created: true };
    },
  });

  const order =
    sale.isFetchedAfterMount && !sale.isFetching && !sale.isError ? suggestions?.order : undefined;
  const waiting = d.blocked || layersUnknown || !(memory.settled || memory.failed);
  React.useEffect(() => {
    if (added.current || !order || waiting || d.basis !== "newSale") return;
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
      if (onPage.current !== ask?.customerId) return;
      if (order.charges) d.toast({ title: chargesMessage(order.charges), variant: "info" });
      if (order.mixes) d.toast({ title: mixesMessage(order.mixes), variant: "info" });
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the sale, the customer and the prices are in
  }, [order, waiting, d.basis, d.customer?.id]);
}
