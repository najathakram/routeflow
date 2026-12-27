import * as React from "react";
import { createAttemptKeyHolder, mintSaleKey } from "@routeflow/types/sale-attempt";
import { userDraftKey } from "@/components/product-create/product-create-draft";

/**
 * W-2995: a half-filled New supplier bill is kept on this device, per business and person. Only what a
 * person entered counts as input; the same storage rules as the New product draft.
 */
const KEY_BASE = "routeflow:supplier-bill-draft:v1";

export interface KeptLine {
  productId: string;
  description: string;
  unit: string;
  qty: string;
  unitCost: string;
  packSize?: number | string;
  key?: string;
  scanning?: number;
}

export interface KeptBill<L extends KeptLine = KeptLine> {
  supplierId: string;
  po: { id: string; poNumber: string } | null;
  /** Both dates are kept only when typed: an untouched date is worked out again. */
  billDate?: string;
  dueDate?: string;
  termsLabel: string;
  termsPicked: boolean;
  invoiceNumber: string;
  notes: string;
  lines: L[];
  /** The Idempotency-Key last sent, so a reload during a save cannot record the bill twice. */
  sentKey?: string;
}

const hasInput = (b: KeptBill, standardSupplierId: string) =>
  b.supplierId !== standardSupplierId ||
  !!b.po ||
  b.billDate !== undefined ||
  b.dueDate !== undefined ||
  b.termsPicked ||
  !!b.invoiceNumber ||
  !!b.notes ||
  b.lines.length > 1 ||
  b.lines.some(
    (l) => l.productId || l.description || l.unitCost || l.packSize != null || l.qty !== "1",
  );

function read<L extends KeptLine>(key: string): KeptBill<L> | null {
  try {
    const b = JSON.parse(localStorage.getItem(key) ?? "null") as KeptBill<L> | null;
    const texts = [b?.supplierId, b?.termsLabel, b?.invoiceNumber, b?.notes];
    const ok =
      texts.every((t) => typeof t === "string") &&
      Array.isArray(b?.lines) &&
      b.lines.length > 0 &&
      b.lines.every((l) =>
        [l?.productId, l?.description, l?.qty, l?.unitCost].every((t) => typeof t === "string"),
      );
    return ok ? b : null;
  } catch {
    return null;
  }
}

function write(key: string, bill: KeptBill | null) {
  try {
    if (bill) localStorage.setItem(key, JSON.stringify(bill));
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable: keeping is a convenience, never a requirement */
  }
}

export function useKeptBill<L extends KeptLine>(
  on: boolean,
  now: KeptBill<L>,
  standardSupplierId: string,
) {
  const [keeping, setKeeping] = React.useState<string | null>(null);
  const [restored, setRestored] = React.useState<KeptBill<L> | null>(null);
  const wrote = React.useRef(false);
  const sentKey = React.useRef<string | undefined>(undefined);
  const standard = React.useRef(standardSupplierId);
  // Screen-only row fields stay out: a lookup still running is nothing to keep.
  const json = JSON.stringify({
    ...now,
    lines: now.lines.map(({ key: _key, scanning: _scanning, ...line }) => line),
  });

  React.useEffect(() => {
    if (on) return;
    setKeeping(null);
    setRestored(null);
  }, [on]);

  React.useEffect(() => {
    if (!on || !keeping) return;
    const bill = JSON.parse(json) as KeptBill;
    // A blank form never wipes the kept bill of another tab: only one that wrote may clear.
    if (hasInput(bill, standard.current)) {
      wrote.current = true;
      write(keeping, { ...bill, sentKey: sentKey.current });
    } else if (wrote.current) {
      wrote.current = false;
      write(keeping, null);
    }
  }, [json, on, keeping]);

  const storageKey = React.useRef<string | null>(null);

  return {
    restored,
    /** Start a form: read what was kept and begin keeping. `keys.bill` reuses a key already sent. */
    open(standardSupplier: string) {
      const key = userDraftKey(KEY_BASE);
      const kept = key ? read<L>(key) : null;
      storageKey.current = key;
      standard.current = standardSupplier;
      wrote.current = !!kept;
      sentKey.current = kept?.sentKey;
      setKeeping(key);
      setRestored(kept);
      let first = kept?.sentKey;
      const bill = createAttemptKeyHolder(() => {
        const next = first ?? mintSaleKey();
        first = undefined;
        sentKey.current = next;
        const held = key ? read(key) : null;
        if (key && held) write(key, { ...held, sentKey: next });
        return next;
      });
      return { kept, bill };
    },
    /** The bill is saved, or the person starts empty. */
    forget() {
      wrote.current = false;
      sentKey.current = undefined;
      setRestored(null);
      if (storageKey.current) write(storageKey.current, null);
    },
  };
}

export function KeptBillNotice({ onStartEmpty }: { onStartEmpty: () => void }) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-1 text-sm text-navy/80"
    >
      <span>Kept from before you closed it.</span>
      <button
        type="button"
        onClick={onStartEmpty}
        className="min-h-11 shrink-0 px-2 font-medium underline"
      >
        Start empty
      </button>
    </div>
  );
}

/** W-3048: say what moves the stock. A bill on a purchase order never does it itself. */
export const billSavedToast = (
  onPurchaseOrder: boolean,
  billId: string | undefined,
  go: (href: string) => void,
) => ({
  title: onPurchaseOrder
    ? "Bill saved. Its purchase order moves the stock, not this bill."
    : "Bill saved. Stock goes up when you mark it received.",
  variant: "success" as const,
  action: billId ? { label: "View bill", onClick: () => go(`/vendor-bills/${billId}`) } : undefined,
});
