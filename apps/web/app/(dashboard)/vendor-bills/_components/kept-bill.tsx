import * as React from "react";
import { useAuth } from "@/lib/auth-context";
import { apiClient } from "@/lib/api-client";
import type { CreateKeys } from "@/lib/create-key";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { pickLineUpdate, toPieces } from "@/lib/bill-case-prefill";
import { impersonating, INVOICE_DRAFT_MAX_AGE_MS } from "@/lib/invoice-draft-storage";
import { useInvoiceDraft, type DraftKind } from "../../invoices/new/use-invoice-draft";
import { nextLineKey } from "./bill-scan";
import type { LineItemRow } from "./bill-line";

/**
 * W-2995: what a half-filled New supplier bill keeps, for `useInvoiceDraft`. Only what a person entered: a filled cost,
 * pack or supplier term is filled in again. A support session keeps nothing, as on New invoice.
 */
export function billDraftKey(tenant?: string | null, userId?: string | null): string | null {
  return tenant && userId ? `routeflow:supplier-bill-draft:v1:${tenant}:${userId}` : null;
}

/** The server forgets a create key after 24 h: past this a sent copy is not offered. */
const SENT_MAX_AGE_MS = 23 * 60 * 60 * 1000;

export type KeptLine = Pick<
  LineItemRow,
  "productId" | "description" | "unit" | "qty" | "touched" | "costTyped" | "packTapped" | "casesWas"
> & { unitCost: string; packSize?: LineItemRow["packSize"]; packTyped?: boolean; byCase?: boolean };

export interface KeptBill {
  supplierId: string;
  po: { id: string; poNumber: string; supplierId: string } | null;
  /** Dates and terms are present only when the person set them. */
  billDate?: string;
  dueDate?: string;
  terms?: string;
  invoiceNumber: string;
  notes: string;
  lines: KeptLine[];
  submitKey?: string;
  /** When the key was first sent: the outcome may be a saved bill. */
  sentAt?: number;
}

type BillForm = Omit<KeptBill, "lines"> & { standardSupplierId: string; lines: LineItemRow[] };

interface Stored {
  savedAt: number;
  submitKey?: string;
  sentAt?: number;
  /** The bill was saved: nothing to offer, and no tab may bring this key's copy back. */
  saved?: boolean;
  data?: KeptBill;
}

/** Kept as they are; cost and pack only when the person set them. */
const AS_IS =
  "productId description unit qty touched costTyped packTapped packTyped casesWas".split(
    " ",
  ) as (keyof LineItemRow)[];

const typed = (l: LineItemRow) =>
  ({
    ...Object.fromEntries(AS_IS.map((k) => [k, l[k]])),
    byCase: Number(l.packSize) > 1,
    unitCost: l.costTyped || !l.productId ? l.unitCost : "",
    packSize: l.packTyped || l.packTapped || !l.productId ? l.packSize : undefined,
  }) as KeptLine;

function raw(key: string): Stored | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as Stored | null;
  } catch {
    return null;
  }
}

function put(key: string, value: Stored | null) {
  try {
    if (value) localStorage.setItem(key, JSON.stringify(value));
    else localStorage.removeItem(key);
  } catch {
    /* storage unavailable: keeping is a convenience, never a requirement */
  }
}

const isEmpty = (form: unknown) => {
  const f = form as BillForm;
  return (
    f.supplierId === f.standardSupplierId &&
    !f.po &&
    f.billDate === undefined &&
    f.dueDate === undefined &&
    f.terms === undefined &&
    !f.invoiceNumber &&
    !f.notes &&
    f.lines.length <= 1 &&
    !f.lines.some(
      (l) => l.productId || l.description || l.unitCost || l.packSize != null || l.qty !== "1",
    )
  );
};

export const BILL_DRAFT: DraftKind<KeptBill> = {
  reopens: true,
  isEmpty,
  read(key) {
    if (!key || impersonating()) return null;
    const s = raw(key);
    if (s?.saved) return null;
    const d = s?.data;
    const now = Date.now();
    const ok =
      !!s &&
      !!d &&
      [d.supplierId, d.invoiceNumber, d.notes].every((t) => typeof t === "string") &&
      Array.isArray(d.lines) &&
      d.lines.length > 0 &&
      d.lines.every((l) =>
        [l?.productId, l?.description, l?.qty, l?.unitCost].every((t) => typeof t === "string"),
      ) &&
      now - s.savedAt <= INVOICE_DRAFT_MAX_AGE_MS &&
      !(s.sentAt && now - s.sentAt > SENT_MAX_AGE_MS);
    if (!ok) {
      put(key, null);
      return null;
    }
    return { savedAt: s.savedAt, snapshot: { ...d, submitKey: s.submitKey, sentAt: s.sentAt } };
  },
  write(key, form) {
    if (!key || impersonating() || isEmpty(form)) return;
    const { standardSupplierId: _standard, submitKey, sentAt, lines, ...rest } = form as BillForm;
    const old = raw(key);
    // Another bill's copy stays; a saved one gives way only to a new bill.
    if (old && (old.saved ? old.submitKey === submitKey : old.submitKey !== submitKey)) return;
    put(key, {
      savedAt: Date.now(),
      submitKey,
      sentAt: old?.saved ? sentAt : (old?.sentAt ?? sentAt),
      data: { ...rest, lines: lines.map(typed) },
    });
  },
  clear(key, held, saved) {
    if (!key || impersonating()) return;
    const old = raw(key);
    if (saved) {
      if (!old || old.submitKey === held)
        put(key, { savedAt: Date.now(), submitKey: held, saved: true });
    } else if (old && !old.saved && old.submitKey === held) put(key, null);
  },
};

/** A restored line with what was filled in worked out again from the product as it is now. */
export function refilled(
  row: LineItemRow,
  kept: KeptLine,
  product: Parameters<typeof pickLineUpdate>[0],
): LineItemRow {
  const fill = pickLineUpdate(product, {});
  const pieceTap = !!kept.packTapped && Number(kept.packSize) === 1 && !!kept.casesWas;
  // Booked by the piece (a piece code was scanned) on a product sold by the case.
  const byPiece = !kept.byCase && !kept.packTyped && !kept.packTapped && !!fill.packSize;
  const piece = pieceTap || byPiece ? toPieces(fill, product) : null;
  return {
    ...row,
    unit: fill.unit,
    unitCost: kept.costTyped ? row.unitCost : (piece?.unitCost ?? fill.unitCost ?? ""),
    packSize: kept.packTyped || kept.packTapped ? row.packSize : piece ? undefined : fill.packSize,
    suspectCost: piece ? false : fill.suspectCost,
    ...(pieceTap && !kept.costTyped ? { casesWas: piece!.casesWas } : {}),
  };
}

export const keptRows = (was: KeptBill): LineItemRow[] =>
  was.lines.map(({ byCase: _byCase, ...l }) => ({
    ...l,
    packSize: l.packSize as number | undefined,
    key: nextLineKey(),
  }));

/** Fill in again what the person had not typed, on each line nobody has changed since it came back. */
export function refillKept(
  was: KeptBill,
  rows: LineItemRow[],
  setRows: React.Dispatch<React.SetStateAction<LineItemRow[]>>,
) {
  was.lines.forEach((line, i) => {
    if (!line.productId || (line.costTyped && line.packTyped)) return;
    apiClient.get(`/products/${line.productId}`).then(
      ({ data }) => {
        if (data?.id !== line.productId) return;
        setRows((prev) => prev.map((r) => (r === rows[i] ? refilled(r, line, data) : r)));
      },
      () => {},
    );
  });
}

/** The New supplier bill's kept copy, held by the New invoice's own draft hook. */
export function useBillDraft(
  on: boolean,
  standardSupplierId: string,
  {
    poId,
    orders,
    ...form
  }: Omit<BillForm, "standardSupplierId" | "submitKey" | "sentAt" | "po"> & {
    poId: string;
    orders: ReadonlyArray<{ id: string; poNumber: string }>;
  },
  open: (was: KeptBill | null) => void,
) {
  const { user } = useAuth();
  const standard = React.useRef(standardSupplierId);
  const sentAt = React.useRef<number | undefined>(undefined);
  const [restored, setRestored] = React.useState<KeptBill | null>(null);
  const known =
    orders.find((o) => o.id === poId) ?? (restored?.po?.id === poId ? restored.po : undefined);
  const draft = useInvoiceDraft(
    on ? billDraftKey(user?.tenantSlug ?? getTenantCookie(), user?.id) : null,
    {
      ...form,
      po: poId ? { id: poId, poNumber: known?.poNumber ?? "", supplierId: form.supplierId } : null,
      standardSupplierId: standard.current,
      get sentAt() {
        return sentAt.current;
      },
    },
    BILL_DRAFT,
  );
  const reset = () => {
    standard.current = standardSupplierId;
    sentAt.current = undefined;
    setRestored(null);
  };
  React.useEffect(() => {
    if (on) reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on]);
  // Everything typed comes back by itself; nothing is asked.
  React.useEffect(() => {
    if (!draft.offer) return;
    open(draft.offer.snapshot);
    sentAt.current = draft.offer.snapshot.sentAt;
    setRestored(draft.offer.snapshot);
    draft.resolveOffer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.offer]);
  // The bill's one key lives with its kept copy, so a reload or a second tab cannot save it twice.
  // "Create anyway" is a second bill: its key follows from the first one, so it survives the same way.
  const extra = React.useRef(0);
  const send = () => {
    const key = draft.submitKey.current();
    sentAt.current ??= Date.now();
    draft.flush();
    return key;
  };
  const holder = (keyFor: () => string): CreateKeys => ({
    keyFor,
    settle: () => {},
    peek: () => draft.heldKey() ?? null,
  });
  const keys = {
    bill: holder(send),
    anyway: holder(() => `${send()}.anyway${extra.current || ""}`),
  };
  return {
    restored,
    keys,
    /** An "anyway" key is spent on a saved bill: the next one is new. */
    anywaySaved: () => {
      extra.current += 1;
    },
    /** The bill is saved. */
    clear: draft.clear,
    /** Start empty, or the saved bill was removed: the next thing typed is another bill. */
    discard: () => {
      draft.discard();
      reset();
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

/** W-3048: the stock sentence only when receiving this bill would move stock. */
export const billSavedToast = (
  purchaseOrderId: string,
  items: ReadonlyArray<{ productId?: string }>,
  bill: { id?: string; status?: string; receivedDate?: string | null } | undefined,
  go: (href: string) => void,
) => ({
  title: purchaseOrderId
    ? "Bill saved. Its purchase order moves the stock, not this bill."
    : items.some((i) => !!i.productId) && bill && !bill.receivedDate && bill.status !== "RECEIVED"
      ? "Bill saved. Stock goes up when you mark it received."
      : "Bill saved.",
  variant: "success" as const,
  action: bill?.id
    ? { label: "View bill", onClick: () => go(`/vendor-bills/${bill.id}`) }
    : undefined,
});
