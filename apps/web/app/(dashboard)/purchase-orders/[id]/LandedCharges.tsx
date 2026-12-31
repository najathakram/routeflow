"use client";

import * as React from "react";
import { roundMoney, sumSignedMoney } from "@routeflow/pricing";
import {
  API_ERROR_CODES,
  costHidden,
  PURCHASE_ORDER_CHARGE_BASIS_VALUES,
  type PurchaseOrderChargeBasisValue,
} from "@routeflow/types";
import { Button, useToast } from "@routeflow/ui/web";
import { Cost, CostEye, useCostDisplay } from "@/components/cost/CostDisplay";
import type { ChargeRow } from "@routeflow/types";
import { useAddPoCharge, usePoChargeAction } from "@/lib/api/inventory";
import { getStoredUser, isAccountAdmin } from "@/lib/auth";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useHasAddon } from "@/lib/api/tobacco";
import { usePlanFlag } from "@/lib/api/plan-flags";
import { useDebounce } from "@/lib/hooks/useDebounce";
import { LANDED_COST_ADDON } from "@/lib/api/addons";
import { useVendorBills } from "@/lib/api/vendor-bills";
import { formatMoney } from "@/lib/format";
import { genericToastCopy } from "@/lib/generic-toast-copy";
import { ownedErrorToast } from "@/lib/read-only-refusal";
import { WriteButton } from "@/lib/read-only-gate";
import { MoneyInput } from "@/components/MoneyInput";
import type { PurchaseOrder } from "../../inventory/_components/purchase-orders-shared";
import { newKey } from "./receive/receive-logic";

type Basis = PurchaseOrderChargeBasisValue;
const BASIS_WORDS: Record<PurchaseOrderChargeBasisValue, string> = {
  VALUE: "Split by value",
  QUANTITY: "Split by quantity",
  MANUAL: "Split by hand",
};
const FIELD =
  "min-h-[44px] w-full rounded border border-surface-border px-2 py-1.5 text-sm text-navy focus:outline-none focus:ring-2 focus:ring-brand-500 md:min-h-0 max-md:min-h-11";

const LABEL = "mb-1 block text-xs font-medium text-navy";

// Fixed words for the refusals the add route gives (it sends no error code, only the status). 400: amount not above
// zero, a hand split that does not add up, a line not on the order, nothing received, a cancelled order. 409: the bill
// is voided, is the order's own bill, is booked as an expense, already backs a charge here, or is too small.
// Anything else goes through genericToastCopy.
const REFUSAL_COPY: Record<number, string> = {
  400: "That charge wasn't added. Check that the amount is above zero, that the split adds up to it, and that something has been received on this order.",
  404: "That bill wasn't found. Refresh the list and try again. Nothing was added.",
  409: "That bill can't back this charge. It may already be used here, voided, booked as an expense, or smaller than the charges on it. Nothing was added.",
};
const refusalCopy = (e: unknown): string | null => {
  const status = (e as { response?: { status?: number } } | null)?.response?.status;
  return status !== undefined && Object.hasOwn(REFUSAL_COPY, status) ? REFUSAL_COPY[status] : null;
};
// Post and Void 409s. A 409 with the filed-period code has fixed words; any other 409 gets one general line per action
// (the server has several code-less ones: voided, no pieces left, no bill), so no server sentence is matched here.
const FILED = API_ERROR_CODES.STOCK_DATE_IN_FILED_PERIOD;
const FILED_POST = "This period is already filed. Post this charge after midnight UTC.";
const FILED_VOID = "This period is already filed. This charge can't be voided in a filed period.";
const REFUSED_POST =
  "This charge can't be posted as it is. Refresh the list. If it still shows Not posted, ask an admin to void it and enter it again.";
const REFUSED_VOID = "This charge can't be voided. Refresh the list to see where it stands.";
const NOTHING_RECEIVED =
  "Nothing has been received on this order yet, so there is nothing to split.";

/**
 * W-1483 B1: the freight and duty card on the purchase order page. Hidden while the landed_cost feature is off (the
 * gate is dark for every tenant today). Lists the actual charges (backed by a supplier bill) and the expected ones
 * read-only, and adds an actual charge to the existing POST .../charges. The server rounds, splits and refuses; the web
 * sends the rounded amount and shows fixed words for a refusal. B2: Post puts a charge into stock cost (behind a
 * confirm; operators and admins), Void undoes it (admins; others are told to ask one). A post or void the server
 * refuses shows the server's own sentence. Nothing is computed here.
 */
export function LandedCharges({ po }: { po: PurchaseOrder }) {
  const on = useHasAddon(LANDED_COST_ADDON);
  const { toast } = useToast();
  const add = useAddPoCharge();
  const postCharge = usePoChargeAction("post");
  const voidCharge = usePoChargeAction("void");
  const canVoid = isAccountAdmin(getStoredUser());
  const [posting, setPosting] = React.useState<ChargeRow | null>(null);
  const [voiding, setVoiding] = React.useState<ChargeRow | null>(null);
  const [actionError, setActionError] = React.useState<string | null>(null);
  const actionBusy = React.useRef(false);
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
  const uid = React.useId();
  // Bills are an AP feature: a plan without flag.ap_bills sends nothing (GET /vendor-bills would 403 with an upgrade
  // toast), the same rule PoReconciliation follows. Nothing is shown or sent until the flag resolves.
  const billsFlag = usePlanFlag("flag.ap_bills");
  const { shown: costShown } = useCostDisplay();
  const shown = on && billsFlag.resolved && billsFlag.enabled && !costHidden(po);
  const debouncedSearch = useDebounce(search.trim(), 300);
  // The bills are read only while the form is open on a card that shows at all.
  const { data: billData } = useVendorBills(
    { supplierId: po.supplier?.id, search: debouncedSearch || undefined, limit: 50 },
    { enabled: shown && open },
  );
  const bills = (billData?.data ?? []).filter((b) => b.status !== "VOID" && !b.purchaseOrderId);
  // A search that drops the chosen bill from the list clears the choice (never post a bill the picker no longer shows).
  const billListed = bills.some((b) => b.id === billId);
  React.useEffect(() => {
    if (billData && billId && !billListed) setBillId("");
  }, [billData, billId, billListed]);
  if (!shown) return null;

  const charges = po.charges ?? [];
  const value = amount == null ? NaN : roundMoney(amount);
  // Only lines with something received can carry a share (the server splits over received pieces).
  const items = (po.items ?? []).filter((i) => Number(i.qtyReceived) > 0);
  const shortfall =
    basis === "MANUAL" && items.length > 0 && Number.isFinite(value)
      ? roundMoney(value - sumSignedMoney(items.map((i) => parts[i.id] ?? 0)))
      : 0;
  const ready =
    !!billId &&
    Number.isFinite(value) &&
    value > 0 &&
    shortfall === 0 &&
    !(basis === "MANUAL" && items.length === 0);
  const hintIds =
    [shortfall !== 0 ? `${uid}-short` : "", error ? `${uid}-err` : ""].filter(Boolean).join(" ") ||
    undefined;

  // One request in flight for Post or Void; a second press while it runs is dropped.
  const act = async (
    target: ChargeRow | null,
    run: (chargeId: string) => Promise<unknown>,
    fallback: string,
    refused: (code: unknown) => string | null,
  ) => {
    if (!target || actionBusy.current) return;
    actionBusy.current = true;
    setActionError(null);
    try {
      await run(target.id);
    } catch (e) {
      const err = e as { response?: { status?: number; data?: { code?: unknown } } } | null;
      const sentence = err?.response?.status === 409 ? refused(err.response.data?.code) : null;
      if (sentence) {
        setActionError(sentence);
      } else {
        ownedErrorToast(toast, e, () => ({
          title: genericToastCopy(e, fallback),
          variant: "error",
        }));
      }
    } finally {
      actionBusy.current = false;
    }
  };
  const confirmPost = () => {
    const target = posting;
    setPosting(null);
    void act(
      target,
      (chargeId) => postCharge.mutateAsync({ id: po.id, chargeId }),
      "Couldn't post that charge. Check the list and try again.",
      (code) => (code === FILED ? FILED_POST : REFUSED_POST),
    );
  };
  const confirmVoid = () => {
    const target = voiding;
    setVoiding(null);
    void act(
      target,
      (chargeId) => voidCharge.mutateAsync({ id: po.id, chargeId }),
      "Couldn't void that charge. Check the list and try again.",
      (code) => (code === FILED ? FILED_VOID : REFUSED_VOID),
    );
  };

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
      const plain = refusalCopy(e);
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
                  <span className="text-xs text-navy/70">{c.vendorBillNumber ?? "Bill"}</span>
                  <span className="text-xs text-navy/70">
                    {(BASIS_WORDS as Record<string, string>)[c.basis] ?? c.basis}
                  </span>
                  <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                    {c.postedAt
                      ? "Posted"
                      : c.postRequestedAt
                        ? "Partly posted. Press Post again."
                        : "Not posted"}
                  </span>
                  {!c.postedAt && (
                    <WriteButton
                      type="button"
                      variant="secondary"
                      className="min-h-[44px] max-md:min-h-11"
                      disabled={postCharge.isPending}
                      onClick={() => setPosting(c)}
                    >
                      Post
                    </WriteButton>
                  )}
                  {canVoid ? (
                    <WriteButton
                      type="button"
                      variant="secondary"
                      className="min-h-[44px] max-md:min-h-11"
                      disabled={voidCharge.isPending}
                      onClick={() => setVoiding(c)}
                    >
                      Void
                    </WriteButton>
                  ) : (
                    <span className="basis-full text-xs text-navy/70">
                      Ask an admin to void this charge.
                    </span>
                  )}
                </>
              ) : (
                <span className="rounded bg-surface-muted px-1.5 py-0.5 text-[11px] font-medium">
                  Expected
                </span>
              )}
              <span className="font-medium">
                <Cost>{formatMoney(c.amount)}</Cost>
              </span>
            </li>
          ))}
        </ul>
      )}
      {actionError && (
        <p role="alert" className="text-sm text-red-700">
          {actionError}
        </p>
      )}
      <ConfirmDialog
        open={posting !== null}
        onClose={() => setPosting(null)}
        onConfirm={confirmPost}
        title="Post this charge?"
        description={`Add ${costShown ? formatMoney(posting?.amount ?? 0) : "this charge"} from bill ${posting?.vendorBillNumber ?? "this bill"} to the cost of the stock it covers. Stock cost changes now. Invoices dated today use the new cost.`}
        confirmLabel="Post charge"
        variant="warning"
      >
        <CostEye />
      </ConfirmDialog>
      <ConfirmDialog
        open={voiding !== null}
        onClose={() => setVoiding(null)}
        onConfirm={confirmVoid}
        title="Void this charge?"
        description={
          voiding?.postRequestedAt
            ? "The stock cost it added is reversed."
            : "Remove this charge? Stock cost doesn't change."
        }
        confirmLabel="Void charge"
      />
      {!open && po.status !== "CANCELLED" && (
        <WriteButton
          type="button"
          variant="secondary"
          className="min-h-[44px]"
          onClick={() => setOpen(true)}
        >
          Add charge
        </WriteButton>
      )}
      {open && po.status !== "CANCELLED" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <label htmlFor={`${uid}-search`} className={LABEL}>
              Search bills
            </label>
            <input
              id={`${uid}-search`}
              className={FIELD}
              placeholder="Bill number"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${uid}-bill`} className={LABEL}>
              Bill
            </label>
            <select
              id={`${uid}-bill`}
              className={FIELD}
              value={billId}
              onChange={(e) => setBillId(e.target.value)}
            >
              <option value="">Choose a bill</option>
              {bills.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.billNumber}
                  {costShown && ` (${formatMoney(b.totalOwed)})`}
                </option>
              ))}
            </select>
          </div>
          <div>
            <label htmlFor={`${uid}-label`} className={LABEL}>
              Label (optional)
            </label>
            <input
              id={`${uid}-label`}
              className={FIELD}
              maxLength={120}
              placeholder="e.g. Freight"
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </div>
          <div>
            <label htmlFor={`${uid}-amount`} className={LABEL}>
              Amount
            </label>
            <MoneyInput
              id={`${uid}-amount`}
              aria-describedby={hintIds}
              className={FIELD}
              value={amount}
              onChange={setAmount}
            />
          </div>
          <div>
            <label htmlFor={`${uid}-basis`} className={LABEL}>
              Split by
            </label>
            <select
              id={`${uid}-basis`}
              className={FIELD}
              value={basis}
              onChange={(e) => setBasis(e.target.value as Basis)}
            >
              {PURCHASE_ORDER_CHARGE_BASIS_VALUES.map((k) => (
                <option key={k} value={k}>
                  {BASIS_WORDS[k]}
                </option>
              ))}
            </select>
          </div>
          {basis === "MANUAL" && (
            <div className="space-y-2 sm:col-span-2">
              {items.length === 0 && <p className="text-xs text-navy/70">{NOTHING_RECEIVED}</p>}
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
                <p id={`${uid}-short`} role="status" className="text-xs font-medium text-navy">
                  {!costShown
                    ? "The amounts don't add up to the charge."
                    : shortfall > 0
                      ? `${formatMoney(shortfall)} left to split.`
                      : `${formatMoney(-shortfall)} over the charge.`}
                </p>
              )}
            </div>
          )}
          {error && (
            <p id={`${uid}-err`} role="alert" className="text-sm text-red-700 sm:col-span-2">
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
