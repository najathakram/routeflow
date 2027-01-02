"use client";

import * as React from "react";
import { ArrowLeft, ChevronRight, FileText, Receipt, ShoppingCart } from "lucide-react";
import { startsOnSale } from "@routeflow/types";
import { useInvoiceStartMode } from "@/lib/api/invoice-start-mode";
import { useFulfilmentCaps } from "@/lib/fulfilment-caps";
import { useInvoiceFirstBusiness } from "@/lib/invoice-first-business";

export type InvoiceBasis = "existing" | "newSale" | "standalone";

/**
 * IF-1b: a business in `sale` start mode opens /invoices/new straight on the New sale form, once per visit (a restored
 * draft's own basis wins, and the "Bill an order / Fee or correction" link can still reach the chooser). Every
 * other business, and any failed read, keeps the chooser. `startLoading` holds the chooser back until the answer is
 * in, so a sale business never sees it swap away.
 */
export function useInvoiceStartBasis(
  setBasis: React.Dispatch<React.SetStateAction<InvoiceBasis | null>>,
): { saleStart: boolean; startLoading: boolean } {
  const { data: startMode, isLoading } = useInvoiceStartMode();
  const startApplied = React.useRef(false);
  React.useEffect(() => {
    if (!startMode || startApplied.current) return;
    startApplied.current = true;
    if (startsOnSale(startMode)) setBasis((cur) => cur ?? "newSale");
  }, [startMode, setBasis]);
  const saleStart = startsOnSale(startMode);
  return { saleStart, startLoading: isLoading || (saleStart && !startApplied.current) };
}

/** Invoice-first and pickup only: "Going out today?" has one answer, so it isn't asked. */
export function useHandedOverOnly(): boolean {
  const invoiceFirst = useInvoiceFirstBusiness() === true;
  const { methods } = useFulfilmentCaps();
  return invoiceFirst && methods.length === 1 && methods[0] === "PICKUP";
}

/** Back to the basis chooser (IF-1b: in sale start mode it names the other two ways in). */
export function ChangeBasisButton(props: {
  onClick: () => void;
  startsOnSale: boolean;
  invoiceFirst: boolean;
}) {
  return (
    <button
      onClick={props.onClick}
      className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
    >
      <ArrowLeft className="h-4 w-4" />
      {!props.startsOnSale
        ? "Change"
        : props.invoiceFirst
          ? "Fee or correction"
          : "Bill an order / Fee or correction"}
    </button>
  );
}

// ─── Basis chooser ────────────────────────────────────────────────────────────
// Every invoice should sit on top of an order, so the basis is picked up front (the fee or correction is the
// one exception). An invoice-first business takes no orders first, so it is not offered one to bill.

export function InvoiceBasisChooser({
  onPick,
  loading = false,
}: {
  onPick: (basis: "existing" | "newSale" | "standalone") => void;
  loading?: boolean;
}) {
  const invoiceFirst = useInvoiceFirstBusiness() === true;
  const handedOverOnly = useHandedOverOnly();
  const options = [
    {
      key: "existing" as const,
      icon: FileText,
      title: "Bill an order",
      desc: "Pick an order you already took for this customer.",
    },
    {
      key: "newSale" as const,
      icon: ShoppingCart,
      title: "New invoice",
      desc: handedOverOnly
        ? "Add products and charges. Stock goes out when you issue it."
        : "Add products and charges — delivered today, or billed before delivery.",
    },
  ].filter((o) => !(invoiceFirst && o.key === "existing"));
  return (
    <div className="pb-24">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <div>
          <h1 className="text-2xl font-bold text-navy">Create an invoice</h1>
          <p className="mt-1 text-sm text-navy/70">What is this invoice for?</p>
        </div>
        <div className="space-y-3" aria-busy={loading}>
          {(loading ? [] : options).map((o) => (
            <button
              key={o.key}
              type="button"
              onClick={() => onPick(o.key)}
              data-skip-target={o.key === "newSale" ? true : undefined}
              className="flex w-full items-center gap-4 rounded-xl border border-surface-border bg-white p-4 text-left transition-colors hover:border-brand-400 hover:bg-brand-50/40"
            >
              <span className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg bg-brand-50 text-brand-600">
                <o.icon className="h-5 w-5" />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-sm font-semibold text-navy">{o.title}</span>
                <span className="block text-sm text-navy/70">{o.desc}</span>
              </span>
              <ChevronRight className="h-5 w-5 shrink-0 text-navy/40" />
            </button>
          ))}
        </div>
        {loading ? null : (
          <button
            type="button"
            onClick={() => onPick("standalone")}
            className="flex items-center gap-2 pt-1 text-sm text-navy/70 hover:text-navy transition-colors"
          >
            <Receipt className="h-4 w-4" />
            Fee or correction (no products)
          </button>
        )}
      </div>
    </div>
  );
}
