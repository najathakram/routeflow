"use client";

import * as React from "react";
import type { ChargeRow } from "@routeflow/types";
import { roundMoney } from "@routeflow/pricing";
import { Button, useToast } from "@routeflow/ui/web";
import { useAddPoCharge, useVoidPoCharge } from "@/lib/api/inventory";
import { formatMoney } from "@/lib/format";

const FIELD =
  "min-h-[44px] w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

/**
 * W-1482 E1: the extra costs expected on this order (freight, duty), shown as "Expected" and never as paid. They are
 * estimates on the order; they do not change what the receipt posts. Void is admin-only (the route is). Each add carries
 * an Idempotency-Key that is kept after a failure and rotated only after a success, so a retry never adds twice.
 */
export function ExpectedCharges({
  poId,
  charges,
  canVoid,
  locked = false,
}: {
  poId: string;
  charges: ChargeRow[];
  canVoid: boolean;
  /** The receipt is unconfirmed: read-only until it settles. */
  locked?: boolean;
}) {
  const { toast } = useToast();
  const add = useAddPoCharge();
  const voidCharge = useVoidPoCharge();
  const [label, setLabel] = React.useState("");
  const [amount, setAmount] = React.useState("");
  const [basis, setBasis] = React.useState<"VALUE" | "QUANTITY">("VALUE");
  const keyRef = React.useRef(crypto.randomUUID());
  const busyRef = React.useRef(false);
  const value = roundMoney(Number(amount));
  const ready = Number.isFinite(value) && value > 0;
  const total = roundMoney(charges.reduce((t, c) => t + c.amount, 0));

  const submit = async () => {
    if (!ready || busyRef.current) return;
    busyRef.current = true;
    try {
      await add.mutateAsync({
        id: poId,
        amount: value,
        basis,
        ...(label.trim() ? { label: label.trim() } : {}),
        idempotencyKey: keyRef.current,
      });
      keyRef.current = crypto.randomUUID();
      setLabel("");
      setAmount("");
    } catch {
      toast({
        title: "Couldn't add that cost",
        description: "Nothing was changed, or it was already added. Check the list and try again.",
        variant: "destructive",
      });
    } finally {
      busyRef.current = false;
    }
  };
  const onEnter = (e: React.KeyboardEvent) => {
    if (e.key !== "Enter") return;
    e.preventDefault(); // never submits the receipt
    void submit();
  };

  return (
    <section aria-labelledby="expected-costs-h" className="space-y-2">
      <h3 id="expected-costs-h" className="text-sm font-semibold text-navy">
        Expected extra costs
      </h3>
      <p className="text-xs text-navy/70">
        Estimates for this order, like freight or duty. They are not paid and do not change what you
        receive.
      </p>
      {charges.length === 0 ? (
        <p className="text-xs text-navy/70">No extra costs added.</p>
      ) : (
        <ul className="divide-y divide-surface-border rounded border border-surface-border">
          {charges.map((c) => (
            <li
              key={c.id}
              className="flex flex-wrap items-center gap-2 px-3 py-2 text-sm text-navy"
            >
              <span className="min-w-0 flex-1 break-words">{c.label || "Extra cost"}</span>
              <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                Expected
              </span>
              <span className="font-medium">{formatMoney(c.amount)}</span>
              {canVoid && !locked && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="min-h-[44px]"
                  aria-label={`Void ${c.label || "extra cost"}`}
                  disabled={voidCharge.isPending}
                  onClick={() => void voidCharge.mutateAsync({ id: poId, chargeId: c.id })}
                >
                  Void
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
      {charges.length > 0 && (
        <p data-testid="expected-total" className="text-right text-xs font-medium text-navy">
          Expected total {formatMoney(total)}
        </p>
      )}
      {!locked && (
        <div className="grid gap-2 sm:grid-cols-[1fr_8rem_9rem_auto] sm:items-end">
          <input
            aria-label="Cost label"
            className={FIELD}
            maxLength={120}
            placeholder="Label, e.g. Freight"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            onKeyDown={onEnter}
          />
          <input
            aria-label="Cost amount"
            className={FIELD}
            inputMode="decimal"
            placeholder="Amount"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            onKeyDown={onEnter}
          />
          <select
            aria-label="Split by"
            className={FIELD}
            value={basis}
            onChange={(e) => setBasis(e.target.value as "VALUE" | "QUANTITY")}
          >
            <option value="VALUE">Split by value</option>
            <option value="QUANTITY">Split by quantity</option>
          </select>
          <Button
            type="button"
            variant="secondary"
            className="min-h-[44px]"
            disabled={!ready}
            loading={add.isPending}
            onClick={() => void submit()}
          >
            Add expected cost
          </Button>
        </div>
      )}
    </section>
  );
}
