import * as React from "react";
import { useAuth } from "@/lib/auth-context";
import { apiClient } from "@/lib/api-client";
import { newCreateKeys, type CreateKeys } from "@/lib/create-key";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { pickLineUpdate, toPieces } from "@/lib/bill-case-prefill";
import { impersonating, INVOICE_DRAFT_MAX_AGE_MS } from "@/lib/invoice-draft-storage";
import { useInvoiceDraft, type DraftKind } from "../../invoices/new/use-invoice-draft";
import { nextLineKey } from "./bill-scan";
import { getDaysForBillTerms, type LineItemRow } from "./bill-line";
import { addDaysIso } from "@/lib/invoice-terms";

/**
 * W-2995: what a half-filled New supplier bill keeps, for `useInvoiceDraft`: the bill as shown, plus which fields the
 * person typed. A support session keeps nothing, as on New invoice.
 */
export function billDraftKey(tenant?: string | null, userId?: string | null): string | null {
  return tenant && userId ? `routeflow:supplier-bill-draft:v1:${tenant}:${userId}` : null;
}

/** The server forgets a create key after 24 h: past this a sent copy is not offered. */
const SENT_MAX_AGE_MS = 23 * 60 * 60 * 1000;

export interface KeptBill {
  supplierId: string;
  po: { id: string; poNumber: string; supplierId: string } | null;
  billDate: string;
  dueDate: string;
  terms: string;
  /** Which of the three the person set: the others may follow the supplier's answer. */
  billDateTyped: boolean;
  dueDateTyped: boolean;
  termsPicked: boolean;
  /** The supplier's own terms then: only terms that were those may follow a changed one. */
  supplierTerms?: string;
  invoiceNumber: string;
  notes: string;
  lines: Omit<LineItemRow, "key" | "scanning">[];
  submitKey?: string;
  /** "Create anyway" is a second bill, under a key of its own. */
  anywayKey?: string;
  /** When a send got no answer: it may be a saved bill. 0: the server answered. */
  sentAt?: number;
}

type BillForm = Omit<KeptBill, "lines"> & { standardSupplierId: string; lines: LineItemRow[] };

interface Stored {
  savedAt: number;
  submitKey?: string;
  sentAt?: number;
  /** The last bill was saved: nothing to offer. */
  saved?: boolean;
  /** Keys of saved bills: no tab may bring their copy back. */
  done?: string[];
  data?: KeptBill;
}

function raw(key: string): Stored | null {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null") as Stored | null;
  } catch {
    return null;
  }
}

/** What is left of a copy that is no longer offered. */
const marker = (submitKey?: string, done?: string[]): Stored | null =>
  done?.length ? { savedAt: Date.now(), submitKey, saved: true, done } : null;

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
    !f.billDateTyped &&
    !f.dueDateTyped &&
    !f.termsPicked &&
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
      put(key, marker(s?.submitKey, s?.done));
      return null;
    }
    return { savedAt: s.savedAt, snapshot: { ...d, submitKey: s.submitKey, sentAt: s.sentAt } };
  },
  write(key, form) {
    if (!key || impersonating() || isEmpty(form)) return;
    const { standardSupplierId: _standard, submitKey, sentAt, lines, ...rest } = form as BillForm;
    const old = raw(key);
    // A saved bill's copy never comes back, and another bill's copy stays.
    if (old?.done?.includes(submitKey!) || (old && !old.saved && old.submitKey !== submitKey))
      return;
    put(key, {
      savedAt: Date.now(),
      submitKey,
      sentAt: sentAt === 0 ? undefined : ((old?.saved ? undefined : old?.sentAt) ?? sentAt),
      done: old?.done,
      data: {
        ...rest,
        // Another tab's "Create anyway" key stays until it is spent ("").
        anywayKey:
          rest.anywayKey ?? (old?.submitKey === submitKey ? old?.data?.anywayKey : undefined),
        lines: lines.map(({ key: _key, scanning: _scanning, ...line }) => line),
      },
    });
  },
  clear(key, held, saved) {
    if (!key || impersonating()) return;
    const old = raw(key);
    const mine = !old || old.saved || old.submitKey === held;
    if (saved && held) {
      const done = [...(old?.done ?? []), held].slice(-20);
      put(key, mine ? marker(held, done) : { ...old!, done });
    } else if (old && !old.saved && old.submitKey === held) put(key, marker(held, old.done));
  },
};

export const keptRows = (was: KeptBill): LineItemRow[] =>
  was.lines.map((line) => ({ ...line, key: nextLineKey() }));

/**
 * The terms and dates a form opens with. A kept bill is shown as it was; terms still the supplier's own, with no
 * due date typed on them, follow the supplier's.
 */
export function keptDates(was: KeptBill | null, preset: string | undefined, today: string) {
  const follows =
    !was || (!was.termsPicked && !was.dueDateTyped && was.terms === (was.supplierTerms ?? ""));
  const filled = preset && getDaysForBillTerms(preset) !== null ? preset : undefined;
  const terms = (follows ? filled : undefined) ?? was?.terms ?? "";
  const date = was?.billDate ?? today;
  const days = getDaysForBillTerms(terms);
  const due =
    was && terms === was.terms ? was.dueDate : days !== null && date ? addDaysIso(date, days) : "";
  return { follows, terms, date, due };
}

/** A line with its filled-in cost and case size as the product has them now, both together or neither. */
function refreshed(row: LineItemRow, product: Parameters<typeof pickLineUpdate>[0]): LineItemRow {
  if (row.touched || row.costTyped || row.packTapped) return row;
  const fill = pickLineUpdate(product, {});
  if (!fill.unitCost) return row;
  // A piece line of a product sold by the case (a piece code was scanned) stays a piece line.
  if (fill.packSize && !(Number(row.packSize) > 1))
    return { ...row, unit: fill.unit, unitCost: toPieces(fill, product).unitCost };
  const { unit, unitCost, packSize, suspectCost } = fill;
  return { ...row, unit, unitCost, packSize, suspectCost };
}

/** What was filled in follows the product's answer; no answer changes nothing. */
export function refillKept(
  rows: LineItemRow[],
  setRows: React.Dispatch<React.SetStateAction<LineItemRow[]>>,
) {
  rows.forEach(({ key, productId }) => {
    if (!productId) return;
    apiClient.get(`/products/${productId}`).then(
      ({ data }) => {
        if (data?.id !== productId) return;
        setRows((prev) =>
          prev.map((r) => (r.key === key && r.productId === productId ? refreshed(r, data) : r)),
        );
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
    setPoId,
    orders,
    allOrders,
    suppliers,
    ...form
  }: Omit<
    BillForm,
    "standardSupplierId" | "submitKey" | "sentAt" | "anywayKey" | "po" | "supplierTerms"
  > & {
    poId: string;
    setPoId: (id: string) => void;
    orders: ReadonlyArray<{ id: string; poNumber: string }>;
    /** Every order of the supplier, billable or not. */
    allOrders: ReadonlyArray<{ id: string }>;
    suppliers: ReadonlyArray<{ id: string; defaultTerms?: string }>;
  },
  open: (was: KeptBill | null) => void,
) {
  const { user } = useAuth();
  const standard = React.useRef(standardSupplierId);
  const sentAt = React.useRef<number | undefined>(undefined);
  const anyway = React.useRef<string | undefined>(undefined);
  const sent = React.useRef<{ storage: string | null; key: string } | undefined>(undefined);
  const [restored, setRestored] = React.useState<KeptBill | null>(null);
  const known =
    orders.find((o) => o.id === poId) ?? (restored?.po?.id === poId ? restored.po : undefined);
  const storage = on ? billDraftKey(user?.tenantSlug ?? getTenantCookie(), user?.id) : null;
  const draft = useInvoiceDraft(
    storage,
    {
      ...form,
      po: poId ? { id: poId, poNumber: known?.poNumber ?? "", supplierId: form.supplierId } : null,
      supplierTerms: suppliers.length
        ? suppliers.find((x) => x.id === form.supplierId)?.defaultTerms
        : restored?.supplierTerms,
      standardSupplierId: standard.current,
      get sentAt() {
        return sentAt.current;
      },
      get anywayKey() {
        return anyway.current;
      },
    },
    BILL_DRAFT,
  );
  const reset = () => {
    standard.current = standardSupplierId;
    sentAt.current = undefined;
    anyway.current = undefined;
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
    anyway.current = draft.offer.snapshot.anywayKey;
    setRestored(draft.offer.snapshot);
    draft.resolveOffer();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draft.offer]);
  // The bill's keys live with its kept copy, so a reload or a second tab cannot save it twice.
  const holder = (next: () => string): CreateKeys => {
    let unanswered = false;
    return {
      keyFor: () => {
        // Another tab may have sent "Create anyway" since this one opened: use its key.
        const old = storage ? raw(storage) : null;
        if (old && old.submitKey === draft.heldKey()) anyway.current ||= old.data?.anywayKey;
        const key = next();
        sent.current = { storage, key: draft.submitKey.current() };
        unanswered = !!sentAt.current;
        sentAt.current ||= Date.now();
        draft.flush();
        return key;
      },
      // A refusal saved nothing: only a send with no answer starts the 23 h.
      settle: (_key, outcome) => {
        const status = !outcome.ok && (outcome.error as any)?.response?.status;
        if (!status || status >= 500 || unanswered) return;
        sentAt.current = 0;
        draft.flush();
      },
      peek: () => draft.heldKey() ?? null,
    };
  };
  const keys = {
    bill: holder(() => draft.submitKey.current()),
    anyway: holder(() => (anyway.current ||= newCreateKeys().keyFor("anyway"))),
  };
  const gone =
    !!restored?.po &&
    suppliers.length > 0 &&
    !suppliers.some((x) => x.id === restored.po!.supplierId);
  const closed =
    !!restored?.po &&
    allOrders.some((o) => o.id === restored.po!.id) &&
    !orders.some((o) => o.id === restored.po!.id);
  React.useEffect(() => {
    if (closed && poId === restored!.po!.id) setPoId("");
  }, [closed, poId, restored, setPoId]);
  return {
    restored,
    keys,
    /** A kept purchase order that can still be picked, and the number of one that can't. */
    order: !closed && restored?.po?.supplierId === form.supplierId ? restored.po : null,
    lostOrder: gone || closed ? restored!.po!.poNumber : undefined,
    /** "Create anyway" saved a bill, or its bill is gone: the next one is new. */
    anywaySpent: () => {
      anyway.current = "";
      draft.flush();
    },
    /** The bill this key saved is gone: what is on screen is a new bill. */
    renew: () => {
      draft.discard();
      sentAt.current = 0;
      draft.flush();
    },
    /** The bill is saved, whether or not its window is still open. */
    clear: () => {
      const s = sent.current;
      if (!s || draft.heldKey() === s.key) draft.clear();
      else BILL_DRAFT.clear(s.storage, s.key, true);
    },
    /** Start empty. */
    discard: () => {
      draft.discard();
      reset();
    },
  };
}

/** The kept order joins the list even when the list has not (yet) returned it. */
export const withOrders = (
  orders: ReadonlyArray<{ id: string; poNumber: string }>,
  extra: ReadonlyArray<{ id: string; poNumber: string } | null | undefined>,
) => [...extra.filter((e) => e && !orders.some((o) => o.id === e.id)), ...orders] as typeof orders;

export function KeptBillNotice({
  lostOrder,
  onStartEmpty,
}: {
  lostOrder?: string;
  onStartEmpty: () => void;
}) {
  return (
    <div
      role="status"
      className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-surface-border bg-surface-raised px-3 py-1 text-sm text-navy/80"
    >
      <span>
        Kept from before you closed it.
        {lostOrder && ` Purchase order ${lostOrder} couldn't be put back.`}
      </span>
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
