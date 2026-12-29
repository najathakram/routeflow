"use client";

import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { OrderSuggestionProduct } from "@routeflow/types";
import type { useToast } from "@routeflow/ui/web";
import { useStaffAccess } from "@/lib/staff-access";
import { apiClient } from "@/lib/api-client";
import { useDeniedGroupsState } from "@/lib/api/my-permissions";
import { customerPriceHistoryOptions } from "@/lib/api/orders";
import { usePricesV2Pending } from "@/lib/api/units-v2";
import { useSaleActiveCustomersOnly } from "@/lib/client-switches";
import { useTenantFeatures } from "@/lib/tenant-features";
import { useOrderSuggestions } from "@/lib/api/order-suggestions";
import { customerPricesOptions, type Customer } from "@/lib/api/customers";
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
const LOADING_COPY = "Loading the earlier sale's lines…";
const HAS_LINES_COPY = "Nothing was added: the invoice already has lines";
const chargesMessage = (n: number) =>
  n === 1 ? "1 charge typed by hand wasn't copied" : `${n} charges typed by hand weren't copied`;
const mixesMessage = (n: number) =>
  n === 1 ? "1 mix line wasn't copied" : `${n} mix lines weren't copied`;

/** `held`: a line's product, hidden so the next add of it can't merge into it. `fromSale`: a line added here. */
type Line = LineItemState & { held?: string; fromSale?: boolean };

/** The customer read, with the two fields that say whether a sale may still be made to them. */
type Wanted = Customer & { user?: { status?: string }; deletedAt?: string | null };

interface Deps {
  basis: InvoiceBasis | null;
  setBasis: (b: InvoiceBasis) => void;
  customer: Customer | null;
  setCustomer: (c: Customer) => void;
  /** The page's price gate: nothing may be added while it blocks; `failed` = no read is on its way. */
  gate: { blockPick: boolean; failed: boolean };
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
  const { limited } = useStaffAccess();
  const [ask, setAsk] = React.useState<{ customerId: string; orderId: string | null } | null>(null);
  const picked = React.useRef(false);
  const added = React.useRef(false);
  const [over, setOver] = React.useState(false); // nothing more is coming
  // What happened, said on the form: a toast would sit on the buttons at phone width.
  const [notes, setNotes] = React.useState<string[]>([]);
  const note = (text: string) => setNotes((n) => [...n, text]);
  const [reread, setReread] = React.useState(false);
  const queryClient = useQueryClient();
  // The customer on the page now: the adds wait for unit ladders, and the page may move on meanwhile.
  const onPage = React.useRef(d.customer?.id);
  onPage.current = d.customer?.id;

  React.useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    const customerId = q.get("customerId");
    if (!customerId) return;
    const orderId = limited ? null : q.get("orderId"); // W-3531: a ready-made access reads no order
    setAsk({ customerId, orderId });
    if (orderId) {
      d.setBasis("newSale");
      // Kept prices may be old: read both again. A failed read goes on, as a hand pick does.
      void Promise.allSettled([
        queryClient.fetchQuery({ ...customerPricesOptions(customerId), staleTime: 0 }),
        queryClient.fetchQuery({ ...customerPriceHistoryOptions(customerId), staleTime: 0 }),
      ]).then(() => setReread(true));
    }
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
  const { pending: rightUnknown } = useDeniedGroupsState(); // "last given" needs the price right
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
      setOver(true);
    } else if (!d.customer) d.setCustomer(wanted);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when the customer and the switch are read
  }, [wanted, features.isPending]);

  const failed = customer.isError || sale.isError;
  React.useEffect(() => {
    if (failed) d.toast({ title: ORDER_AGAIN_COPY.addFailed, variant: "error" });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the failure alone
  }, [failed]);

  const addOrdered = (product: OrderSuggestionProduct, { qty, unit }: OrderedAdd) => {
    // Hide what is on the page for this product, so the pick makes a line of its own to size.
    d.setItems((prev) =>
      prev.map((l) =>
        l.productId === product.id ? { ...l, productId: undefined, held: product.id } : l,
      ),
    );
    d.add(product);
    d.setItems((prev) => {
      const fresh = prev.find((l) => l.productId === product.id) as Line | undefined;
      if (!fresh) return prev;
      const next = unit ? chooseUnit(prev, fresh.key, unit, false, d.tierFor) : prev;
      const made = next.find((l) => l.key === fresh.key)!;
      // Typed by hand in the same unit while we were loading: add to that line, as a second pick does.
      const typed = (next as Line[]).find(
        (l) =>
          l.held === product.id &&
          !l.fromSale &&
          l.unitLabel === made.unitLabel &&
          // Still waiting for its default unit: its count is set from its taps, which would drop ours.
          !l.startOnDefaultUnit,
      );
      if (typed)
        return next
          .filter((l) => l !== made)
          .map((l) => (l === typed ? mergeOrderedIntoLine(l, qty) : l));
      return next.map((l) => {
        if (l !== made) return l;
        const empty = { ...l, qty: 0, boxes: l.boxes && 0, pieces: l.pieces && 0 };
        const sized = mergeOrderedIntoLine(empty, qty);
        return { ...sized, productId: undefined, held: product.id, fromSale: true };
      });
    });
  };

  const { orderAgain } = useOrderSuggestionActions({
    suggestions,
    tierFor: d.tierFor,
    toast: (t) => (t.variant === "error" ? d.toast(t) : note(t.title)),
    addLine: (product, _level, { ordered }) => {
      // Never one customer's prices on another: stop as soon as the page's customer changes.
      if (onPage.current !== ask?.customerId) return { created: false, refused: true };
      addOrdered(product, ordered!);
      return { created: true };
    },
  });

  const order =
    sale.isFetchedAfterMount && !sale.isFetching && !sale.isError ? suggestions?.order : undefined;
  const forThem = !!ask && d.customer?.id === ask.customerId;
  // Everything a hand pick waits for, plus the re-read of kept prices.
  const ready =
    forThem &&
    d.basis === "newSale" &&
    !!order &&
    reread &&
    !d.gate.blockPick &&
    !layersUnknown &&
    !rightUnknown &&
    (memory.settled || memory.failed);
  React.useEffect(() => {
    if (added.current || !ready || !order) return;
    added.current = true;
    if (d.items.some((i) => i.productId || i.description)) {
      note(HAS_LINES_COPY);
      setOver(true);
      return;
    }
    void orderAgain({ ...order, orderNumber: "the earlier sale" }).then(() => {
      d.setItems((prev) =>
        prev.map(({ held, fromSale, ...l }: Line) => (held ? { ...l, productId: held } : l)),
      );
      setOver(true);
      if (onPage.current !== ask?.customerId) return;
      if (order.charges) note(chargesMessage(order.charges));
      if (order.mixes) note(mixesMessage(order.mixes));
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, when everything is ready
  }, [ready]);

  // Loading only while something is really on its way, on a sale, for the customer picked.
  const coming = !over && !failed && !d.gate.failed;
  const onSale = !!ask?.orderId && d.basis === "newSale" && forThem;
  const line = !onSale ? "" : coming ? LOADING_COPY : notes.join(". ");
  return line
    ? React.createElement("p", { role: "status", className: "text-sm text-navy/70" }, line)
    : null;
}
