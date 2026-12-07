"use client";

import * as React from "react";
import Link from "next/link";
import { ArrowLeft, ChevronRight, FileText, Receipt, ShoppingCart } from "lucide-react";
import { useToast } from "@routeflow/ui/web";
import { isAccountAdmin } from "@/lib/auth";
import { useAuth } from "@/lib/auth-context";
import { useInvoiceStartMode, useSaveInvoiceStartMode } from "@/lib/api/invoice-start-mode";

export type InvoiceBasis = "existing" | "newSale" | "standalone";

/**
 * IF-1b: a business in `sale` start mode opens /invoices/new straight on the New sale form, once per visit (a restored
 * draft's own basis wins, and the "Bill an existing order / Other charge" link can still reach the chooser). Every
 * other business, and any failed read, keeps the chooser. Returns whether the business starts on a sale.
 */
export function useInvoiceStartBasis(
  setBasis: React.Dispatch<React.SetStateAction<InvoiceBasis | null>>,
): boolean {
  const startMode = useInvoiceStartMode().data;
  const startApplied = React.useRef(false);
  React.useEffect(() => {
    if (!startMode || startApplied.current) return;
    startApplied.current = true;
    if (startMode === "sale") setBasis((cur) => cur ?? "newSale");
  }, [startMode, setBasis]);
  return startMode === "sale";
}

// ─── Basis chooser ────────────────────────────────────────────────────────────
// Every invoice should sit on top of an order. The chooser makes the operator
// pick the basis up front so an order always exists (except the explicit "other
// charge" exception).

export function InvoiceBasisChooser({
  onPick,
}: {
  onPick: (basis: "existing" | "newSale" | "standalone") => void;
}) {
  const options = [
    {
      key: "existing" as const,
      icon: FileText,
      title: "Bill an existing order",
      desc: "Pick an order you already took for this customer.",
    },
    {
      key: "newSale" as const,
      icon: ShoppingCart,
      title: "New sale",
      desc: "Add products now — delivered today, or billed before delivery.",
    },
  ];
  const { toast } = useToast();
  // I-214 RF-INV-02: an account admin on "Ask each time" is told the setting exists, and can turn it on here.
  const isAdmin = isAccountAdmin(useAuth().user);
  const startMode = useInvoiceStartMode().data;
  const save = useSaveInvoiceStartMode();
  const showHint = isAdmin && startMode === "chooser";
  const turnOn = () =>
    save.mutate("sale", {
      onSuccess: () => {
        toast({ variant: "success", title: "New invoice setting saved" });
        onPick("newSale");
      },
      onError: () => toast({ variant: "error", title: "Couldn't save the New invoice setting" }),
    });
  return (
    <div className="pb-24">
      <div className="mx-auto max-w-2xl space-y-5 p-6">
        <Link
          href="/invoices"
          className="flex items-center gap-1.5 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <ArrowLeft className="h-4 w-4" /> Invoices
        </Link>
        <div>
          <h1 className="text-2xl font-bold text-navy">Create an invoice</h1>
          <p className="mt-1 text-sm text-navy/70">What is this invoice for?</p>
        </div>
        <div className="space-y-3">
          {options.map((o) => (
            <button
              key={o.key}
              type="button"
              onClick={() => onPick(o.key)}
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
        <button
          type="button"
          onClick={() => onPick("standalone")}
          className="flex items-center gap-2 pt-1 text-sm text-navy/70 hover:text-navy transition-colors"
        >
          <Receipt className="h-4 w-4" />
          Other charge (a fee or correction with no order)
        </button>
        {showHint && (
          <p className="flex flex-wrap items-center gap-x-3 gap-y-1 border-t border-surface-border pt-4 text-sm text-navy/70">
            <span>Always start new invoices on the sale form?</span>
            <button
              type="button"
              onClick={turnOn}
              disabled={save.isPending}
              className="font-medium text-brand-600 hover:underline disabled:opacity-50"
            >
              Turn on
            </button>
            <Link href="/settings#invoice-start-mode" className="hover:text-navy hover:underline">
              Change in Settings
            </Link>
          </p>
        )}
      </div>
    </div>
  );
}
