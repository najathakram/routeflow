"use client";

import * as React from "react";
import type { ChargeRow } from "@routeflow/types";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import { Button, useToast } from "@routeflow/ui/web";
import { useAddPoCharge, useVoidPoCharge } from "@/lib/api/inventory";
import { formatMoney } from "@/lib/format";
import { Cost, CostEye, useCostDisplay } from "@/components/cost/CostDisplay";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { MoneyInput } from "@/components/MoneyInput";
import { newKey } from "./receive-logic";

const FIELD =
  "min-h-[44px] w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500";

/**
 * W-1482 E1: the extra costs expected on this order (freight, duty), shown as "Expected" and never as paid. They are
 * estimates on the order; they do not change what the receipt posts. Void is admin-only (the route is). Each add carries
 * an Idempotency-Key that is kept after a failure (same input) and rotated after a success or when the input changes.
 */
export function ExpectedCharges({
  poId,
  charges: allCharges,
  canVoid,
  locked = false,
  onDraftChange,
}: {
  poId: string;
  charges: ChargeRow[];
  canVoid: boolean;
  /** The receipt is unconfirmed: read-only until it settles. */
  locked?: boolean;
  /** True while a cost is typed in the form but not added, so the page can warn before it confirms the receipt. */
  onDraftChange?: (draft: boolean) => void;
}) {
  // The PO read also carries bill-backed (ACTUAL) charges; this list is the expected ones only.
  const charges = allCharges.filter((c) => c.kind === "ESTIMATE");
  const { toast } = useToast();
  const { shown: costShown } = useCostDisplay();
  const add = useAddPoCharge();
  const voidCharge = useVoidPoCharge();
  const [open, setOpen] = React.useState(false);
  const [label, setLabel] = React.useState("");
  const [amount, setAmount] = React.useState<number | null>(null);
  const [basis, setBasis] = React.useState<"VALUE" | "QUANTITY">("VALUE");
  const [voiding, setVoiding] = React.useState<ChargeRow | null>(null);
  // One key per add attempt; `sig` is the input it was first sent with. Same input after a failure reuses the key.
  const keyRef = React.useRef<{ key: string; sig: string | null } | null>(null);
  const busyRef = React.useRef(false);
  const value = amount == null ? NaN : roundMoney(amount);
  const ready = Number.isFinite(value) && value > 0;
  const total = sumSignedMoney(charges.map((c) => c.amount));
  const draft = !locked && open && (label.trim() !== "" || amount != null);
  React.useEffect(() => {
    onDraftChange?.(draft);
  }, [draft, onDraftChange]);

  const submit = async () => {
    if (!ready || busyRef.current) return;
    busyRef.current = true;
    const sig = `${label.trim()}|${value}|${basis}`;
    if (!keyRef.current) keyRef.current = { key: newKey(), sig: null };
    // A changed body under the old key would be refused as a conflict: edited input gets a new key.
    if (keyRef.current.sig !== null && keyRef.current.sig !== sig) keyRef.current.key = newKey();
    keyRef.current.sig = sig;
    try {
      await add.mutateAsync({
        id: poId,
        amount: value,
        basis,
        ...(label.trim() ? { label: label.trim() } : {}),
        idempotencyKey: keyRef.current.key,
      });
      keyRef.current = null;
      setLabel("");
      setAmount(null);
      setOpen(false);
    } catch {
      toast({
        title: "Couldn't add that cost",
        description: "Nothing was changed, or it was already added. Check the list and try again.",
        variant: "error",
      });
    } finally {
      busyRef.current = false;
    }
  };
  const confirmVoid = async () => {
    const target = voiding;
    setVoiding(null);
    if (!target) return;
    try {
      await voidCharge.mutateAsync({ id: poId, chargeId: target.id });
    } catch {
      toast({
        title: "Couldn't void that cost",
        description: "Nothing was changed, or it was already voided. Check the list and try again.",
        variant: "error",
      });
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
              <span className="font-medium">
                <Cost>{formatMoney(c.amount)}</Cost>
              </span>
              {canVoid && !locked && (
                <Button
                  type="button"
                  size="sm"
                  variant="secondary"
                  className="min-h-[44px]"
                  aria-label={`Void ${c.label || "extra cost"}`}
                  disabled={voidCharge.isPending}
                  onClick={() => setVoiding(c)}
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
          Expected total <Cost>{formatMoney(total)}</Cost>
        </p>
      )}
      {!locked && !open && (
        <Button
          type="button"
          variant="secondary"
          className="min-h-[44px]"
          onClick={() => setOpen(true)}
        >
          Add cost
        </Button>
      )}
      {!locked && open && (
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
          <MoneyInput
            aria-label="Cost amount"
            className={FIELD}
            placeholder="Amount"
            value={amount}
            onChange={setAmount}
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
      <ConfirmDialog
        open={voiding !== null}
        variant="danger"
        title="Void this cost?"
        description={`${voiding?.label || "This extra cost"}${costShown ? ` (${formatMoney(voiding?.amount ?? 0)})` : ""} will no longer count toward the expected total.`}
        confirmLabel="Void cost"
        onClose={() => setVoiding(null)}
        onConfirm={() => void confirmVoid()}
      >
        <CostEye />
      </ConfirmDialog>
    </section>
  );
}
