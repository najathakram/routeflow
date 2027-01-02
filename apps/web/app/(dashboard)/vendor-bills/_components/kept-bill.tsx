import * as React from "react";
import { useAuth } from "@/lib/auth-context";
import { apiClient } from "@/lib/api-client";
import { newCreateKeys, type CreateKeys } from "@/lib/create-key";
import { getTenantCookie } from "@/lib/tenant-cookie";
import { API_ERROR_CODES } from "@routeflow/types";
import { payloadHash } from "@/lib/order-draft/payload-hash";
import { impersonating, INVOICE_DRAFT_MAX_AGE_MS } from "@/lib/invoice-draft-storage";
import { useInvoiceDraft, type DraftKind } from "../../invoices/new/use-invoice-draft";
import { getDaysForBillTerms, type LineItemRow } from "./bill-line";
import type { HeldPrices } from "./last-prices";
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
  /** Which of the three the person set: a reopened bill keeps all of them. */
  billDateTyped: boolean;
  dueDateTyped: boolean;
  termsPicked: boolean;
  invoiceNumber: string;
  notes: string;
  /** "Raise a purchase order" as left (W-2994). */
  raisePo?: boolean;
  lines: LineItemRow[];
  submitKey?: string;
  /** "Create anyway" is a second bill, under a key of its own. */
  anywayKey?: string;
  /** The last prices it was sent or closed with (W-3053). */
  held?: HeldPrices;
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
  /** Saved bills, by key: no tab may bring their copy back, or send the same one again. */
  done?: { key: string; id?: string; sent?: string }[];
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
const marker = (submitKey?: string, done?: Stored["done"]): Stored | null =>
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
    if (
      old?.done?.some((d) => d.key === submitKey) ||
      (old && !old.saved && old.submitKey !== submitKey)
    )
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
        lines,
      },
    });
  },
  clear(key, held, saved) {
    if (!key || impersonating()) return;
    const old = raw(key);
    const mine = !old || old.saved || old.submitKey === held;
    if (saved && held) {
      const done = [...(old?.done ?? []).filter((d) => d.key !== held), { key: held }].slice(-20);
      put(key, mine ? marker(held, done) : { ...old!, done });
    } else if (old && !old.saved && old.submitKey === held) put(key, marker(held, old.done));
  },
};

/** The terms and dates a form opens with: a kept bill's are the ones it was shown with. */
export function keptDates(was: KeptBill | null, preset: string | undefined, today: string) {
  if (was) return { terms: was.terms, date: was.billDate, due: was.dueDate };
  const terms = preset && getDaysForBillTerms(preset) !== null ? preset : "";
  const days = getDaysForBillTerms(terms);
  return { terms, date: today, due: days === null ? "" : addDaysIso(today, days) };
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
    keep,
    ...form
  }: Omit<BillForm, "standardSupplierId" | "submitKey" | "sentAt" | "anywayKey" | "po" | "held"> & {
    poId: string;
    setPoId: (id: string) => void;
    orders: ReadonlyArray<{ id: string; poNumber: string }>;
    /** Every order of the supplier, billable or not. */
    allOrders: ReadonlyArray<{ id: string }>;
    suppliers: ReadonlyArray<{ id: string }>;
    /** What the copy holds of the last prices, asked at each write. */
    keep: () => HeldPrices;
  },
  open: (was: KeptBill | null) => void,
) {
  const { user } = useAuth();
  const standard = React.useRef(standardSupplierId);
  const sentAt = React.useRef<number | undefined>(undefined);
  const anyway = React.useRef<string | undefined>(undefined);
  const sent = React.useRef<{ storage: string | null; key: string; body?: string } | undefined>(
    undefined,
  );
  const [restored, setRestored] = React.useState<KeptBill | null>(null);
  const known =
    orders.find((o) => o.id === poId) ?? (restored?.po?.id === poId ? restored.po : undefined);
  const storage = on ? billDraftKey(user?.tenantSlug ?? getTenantCookie(), user?.id) : null;
  const draft = useInvoiceDraft(
    storage,
    {
      ...form,
      po: poId ? { id: poId, poNumber: known?.poNumber ?? "", supplierId: form.supplierId } : null,
      standardSupplierId: standard.current,
      get sentAt() {
        return sentAt.current;
      },
      get anywayKey() {
        return anyway.current;
      },
      get held() {
        return keep();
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
      keyFor: (body) => {
        // Another tab may have sent "Create anyway" since this one opened: use its key.
        const old = storage ? raw(storage) : null;
        if (old && old.submitKey === draft.heldKey()) anyway.current ||= old.data?.anywayKey;
        const key = next();
        sent.current = { storage, key: draft.submitKey.current(), body };
        unanswered = !!sentAt.current;
        sentAt.current ||= Date.now();
        draft.flush();
        return key;
      },
      // A refusal saved nothing: only a send with no answer starts the 23 h.
      settle: (_key, outcome) => {
        const res = !outcome.ok && (outcome.error as any)?.response;
        const status = res && res.status;
        if (!status || status >= 500 || unanswered) return;
        // "Saved already" answers for a bill that exists: keep its 23 h.
        if (res.data?.code === API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT) return;
        sentAt.current = 0;
        draft.flush();
      },
      peek: () => draft.heldKey() ?? null,
    };
  };
  /** The bill this key saved is gone: what is on screen is a new bill. */
  const renew = () => {
    draft.discard();
    sentAt.current = 0;
    draft.flush();
  };
  /** Another tab saved this bill: the same one again is that bill, a changed one is told so. */
  const answer = async (body: string) => {
    const key = draft.submitKey.current();
    const was = storage ? raw(storage)?.done?.find((d) => d.key === key) : undefined;
    if (!was?.id) return;
    const bill = await apiClient.get(`/vendor-bills/${was.id}`).then(
      (res) => res.data,
      (error) => {
        if (error?.response?.status !== 404) throw error;
      },
    );
    // Deleted or voided since: entered again, it is a new bill.
    if (!bill || bill.status === "VOID") return renew();
    sent.current = { storage, key, body };
    if (was.sent === payloadHash(body)) return bill;
    const code = API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT;
    throw { response: { status: 409, data: { code, savedBillId: was.id } } };
  };
  /** "Create anyway" saved a bill, or its bill is gone: the next one is new. */
  const anywaySpent = () => {
    anyway.current = "";
    draft.flush();
  };
  const keys = {
    bill: { ...holder(() => draft.submitKey.current()), answer, renew },
    anyway: {
      ...holder(() => (anyway.current ||= newCreateKeys().keyFor("anyway"))),
      renew: anywaySpent,
      // Its own key, so a 410 for it is resent once, as on master.
      peek: () => anyway.current || null,
    },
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
    /** A send has no answer yet: it may be a saved bill. */
    unanswered: () => !!sentAt.current,
    /** A kept purchase order that can still be picked, and the number of one that can't. */
    order: !closed && restored?.po?.supplierId === form.supplierId ? restored.po : null,
    lostOrder: gone || closed ? restored!.po!.poNumber : undefined,
    anywaySpent,
    renew,
    /** The bill is saved, whether or not its window is still open. */
    clear: (bill?: { id?: string }) => {
      const s = sent.current;
      if (!s || draft.heldKey() === s.key) draft.clear();
      else BILL_DRAFT.clear(s.storage, s.key, true);
      const now = s?.storage ? raw(s.storage) : null;
      const mark = { id: bill?.id, sent: payloadHash(s?.body) };
      if (now)
        put(s!.storage!, {
          ...now,
          done: now.done?.map((d) => (d.key === s!.key ? { ...d, ...mark } : d)),
        });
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
