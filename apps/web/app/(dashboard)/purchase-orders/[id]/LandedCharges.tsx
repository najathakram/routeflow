"use client";

import * as React from "react";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import { costHidden } from "@routeflow/types";
import { Button, useToast } from "@routeflow/ui/web";
import { useAddPoCharge } from "@/lib/api/inventory";
import { useHasAddon } from "@/lib/api/tobacco";
import { LANDED_COST_ADDON } from "@/lib/api/addons";
import { useVendorBills } from "@/lib/api/vendor-bills";
import { formatMoney } from "@/lib/format";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { WriteButton } from "@/lib/read-only-gate";
import { MoneyInput } from "@/components/MoneyInput";
import type { PurchaseOrder } from "../../inventory/_components/purchase-orders-shared";
import { newKey } from "./receive/receive-logic";

type Basis = "VALUE" | "QUANTITY" | "MANUAL";
const BASIS_WORDS: Record<string, string> = {
  VALUE: "Split by value",
  QUANTITY: "Split by quantity",
  MANUAL: "Split by hand",
};
const FIELD =
  "min-h-[44px] w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 md:min-h-0 max-md:min-h-11";

/** The server's own sentence for a refused add (400 and 409 are plain sentences), else null. */
const serverSentence = (e: unknown): string | null => {
  const r = (e as { response?: { status?: number; data?: { message?: unknown } } })?.response;
  if (r?.status !== 400 && r?.status !== 409) return null;
  const m = r.data?.message;
  return Array.isArray(m) ? m.join(" ") : typeof m === "string" ? m : null;
};

/**
 * W-1483 B1: the freight and duty card on the purchase order page. Hidden while the landed_cost feature is off (the
 * gate is dark for every tenant today). Lists the actual charges (backed by a supplier bill) and the expected ones
 * read-only, and adds an actual charge to the existing POST .../charges. The server rounds, splits and refuses; the web
 * sends the rounded amount and shows the server's sentence. Post and Void are B2.
 */
export function LandedCharges({ po }: { po: PurchaseOrder }) {
  const on = useHasAddon(LANDED_COST_ADDON);
  const { toast } = useToast();
  const add = useAddPoCharge();
  const [open, setOpen] = React.useState(false);
  const [billId, setBillId] = React.useState("");
  const [search, setSearch] = React.useState("");
  const [label, setLabel] = React.useState("");
  const [amount, setAmount] = React.useState<number | null>(null);
  const [basis, setBasis] = React.useState<Basis>("VALUE");
  const [parts, setParts] = React.useState<Record<string, number | null>>({});
  const [error, setError] = React.useState<string | null>(null);
  // One key per attempt, kept after a failure with the same input and rotated when the input changes.
  const keyRef = React.useRef<{ key: string; sig: string } | null>(null);
  const busyRef = React.useRef(false);
  const { data: billData } = useVendorBills({
    supplierId: po.supplier?.id,
    search: search || undefined,
    limit: 50,
  });
  if (!on || costHidden(po)) return null;

  const bills = (billData?.data ?? []).filter((b) => b.status !== "VOID" && !b.purchaseOrderId);
  const billNo = (id?: string | null) => bills.find((b) => b.id === id)?.billNumber ?? "Bill";
  const charges = po.charges ?? [];
  const value = amount == null ? NaN : roundMoney(amount);
  const items = po.items ?? [];
  const shortfall =
    basis === "MANUAL" && Number.isFinite(value)
      ? roundMoney(value - sumSignedMoney(items.map((i) => parts[i.id] ?? 0)))
      : 0;
  const ready = !!billId && Number.isFinite(value) && value > 0 && shortfall === 0;

  const submit = async () => {
    if (!ready || busyRef.current) return;
    busyRef.current = true;
    setError(null);
    const lines =
      basis === "MANUAL"
        ? items.map((i) => ({ purchaseOrderItemId: i.id, amount: roundMoney(parts[i.id] ?? 0) }))
        : undefined;
    const sig = JSON.stringify([billId, value, basis, label.trim(), lines]);
    if (keyRef.current?.sig !== sig) keyRef.current = { key: newKey(), sig };
    try {
      await add.mutateAsync({
        id: po.id,
        amount: value,
        basis,
        vendorBillId: billId,
        ...(label.trim() ? { label: label.trim() } : {}),
        ...(lines ? { lines } : {}),
        idempotencyKey: keyRef.current.key,
      });
      keyRef.current = null;
      setOpen(false);
      setBillId("");
      setLabel("");
      setAmount(null);
      setBasis("VALUE");
      setParts({});
    } catch (e) {
      const plain = serverSentence(e);
      if (plain) setError(plain);
      else
        ownedErrorToast(toast, e, () => ({
          title: genericToastCopy(e, "Couldn't add that charge. Check the list and try again."),
          variant: "error",
        }));
    } finally {
      busyRef.current = false;
    }
  };

  return (
    <section aria-labelledby="po-charges-h" className="space-y-2">
      <h3 id="po-charges-h" className="text-base font-semibold text-navy">
        Freight and duty
      </h3>
      {charges.length === 0 ? (
        <p className="text-sm text-navy/70">No freight or duty added.</p>
      ) : (
        <ul className="divide-y divide-surface-border rounded border border-surface-border bg-white">
          {charges.map((c) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-navy"
            >
              <span className="min-w-0 flex-1 break-words">{c.label || "Freight and duty"}</span>
              {c.kind === "ACTUAL" ? (
                <>
                  <span className="text-xs text-navy/70">{billNo(c.vendorBillId)}</span>
                  <span className="text-xs text-navy/70">{BASIS_WORDS[c.basis] ?? c.basis}</span>
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                    Added
                  </span>
                </>
              ) : (
                <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                  Expected
                </span>
              )}
              <span className="font-medium">{formatMoney(c.amount)}</span>
            </li>
          ))}
        </ul>
      )}
      {!open && (
        <WriteButton
          type="button"
          variant="secondary"
          className="min-h-[44px]"
          onClick={() => setOpen(true)}
        >
          Add charge
        </WriteButton>
      )}
      {open && (
        <div className="grid gap-2 sm:grid-cols-2">
          <input
            aria-label="Search bills"
            className={FIELD}
            placeholder="Search this supplier's bills"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <select
            aria-label="Bill"
            className={FIELD}
            value={billId}
            onChange={(e) => setBillId(e.target.value)}
          >
            <option value="">Choose a bill</option>
            {bills.map((b) => (
              <option key={b.id} value={b.id}>
                {b.billNumber} ({formatMoney(b.totalOwed)})
              </option>
            ))}
          </select>
          <input
            aria-label="Charge label"
            className={FIELD}
            maxLength={120}
            placeholder="Label, e.g. Freight"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
          <MoneyInput
            aria-label="Charge amount"
            className={FIELD}
            placeholder="Amount"
            value={amount}
            onChange={setAmount}
          />
          <select
            aria-label="Split by"
            className={FIELD}
            value={basis}
            onChange={(e) => setBasis(e.target.value as Basis)}
          >
            {Object.entries(BASIS_WORDS).map(([k, w]) => (
              <option key={k} value={k}>
                {w}
              </option>
            ))}
          </select>
          {basis === "MANUAL" && (
            <div className="space-y-2 sm:col-span-2">
              {items.map((i) => (
                <label key={i.id} className="flex flex-wrap items-center gap-2 text-sm text-navy">
                  <span className="min-w-0 flex-1 break-words">{i.product?.name ?? "Item"}</span>
                  <MoneyInput
                    aria-label={`${i.product?.name ?? "Item"} amount`}
                    className={`${FIELD} sm:w-32`}
                    value={parts[i.id] ?? null}
                    onChange={(v) => setParts((p) => ({ ...p, [i.id]: v }))}
                  />
                </label>
              ))}
              {shortfall !== 0 && (
                <p role="status" className="text-xs font-medium text-navy">
                  {shortfall > 0
                    ? `${formatMoney(shortfall)} left to split.`
                    : `${formatMoney(-shortfall)} over the charge.`}
                </p>
              )}
            </div>
          )}
          {error && (
            <p role="alert" className="text-sm text-red-700 sm:col-span-2">
              {error}
            </p>
          )}
          <div className="flex flex-wrap gap-2 sm:col-span-2">
            <WriteButton
              type="button"
              className="min-h-[44px] max-md:min-h-11"
              disabled={!ready}
              loading={add.isPending}
              onClick={() => void submit()}
            >
              Add charge from bill
            </WriteButton>
            <Button
              type="button"
              variant="secondary"
              className="min-h-[44px] max-md:min-h-11"
              onClick={() => {
                setOpen(false);
                setError(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
    </section>
  );
}
