import { useRef } from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { createAttemptKeyHolder, namesCommittedSale } from "@routeflow/types/sale-attempt";
import { apiClient } from "./api-client";
import { keyedErrors } from "./credit-note-error-copy";
import { CODED_COPY } from "./generic-toast-copy";

/**
 * W-3004: the Idempotency-Key of a create. One holder per thing being typed: the key is kept while the outcome is
 * unknown, so a second press cannot save twice.
 */
export const newCreateKeys = () => createAttemptKeyHolder();
export type CreateKeys = ReturnType<typeof newCreateKeys>;

/** W-3005: one holder per paid bill / supplier / received bill (W-3715: split order, copied invoice, memo) for the session, so Cancel -> reopen keeps an unknown key. */
const targetHolders = new Map<string, CreateKeys>();
export const targetKeys = (target: string): CreateKeys => {
  const keys = targetHolders.get(target) ?? newCreateKeys();
  targetHolders.set(target, keys);
  return keys;
};

/** Key answers that prove the first try landed: only a new key can record another. */
const KEY_SPENT = new Set<string | undefined>([
  API_ERROR_CODES.SUPPLIER_PAYMENT_KEY_CONFLICT,
  API_ERROR_CODES.SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.VENDOR_BILL_RECEIVE_KEY_CONFLICT,
  API_ERROR_CODES.CREATE_KEY_CONFLICT,
  API_ERROR_CODES.INLINE_RETURN_KEY_REUSED_WITH_DIFFERENT_ITEMS,
]);
type KeyAnswer = { code?: string; reason?: unknown; [k: string]: unknown };
const answerOf = (err: unknown) =>
  (err as { response?: { data?: KeyAnswer } } | null | undefined)?.response?.data;

/** The credit memo and purchase order creates' 409 for a used key: the shared code, with no `reason`. */
const isPlainKeyConflict = (data: KeyAnswer | undefined) =>
  data?.code === "IDEMPOTENCY_KEY_CONFLICT" && !data.reason;

/** `namesCommittedSale`: the invoice was saved and only its sending failed, so the next press is another invoice. */
export const isSpentKey = (err: unknown) =>
  KEY_SPENT.has(answerOf(err)?.code) ||
  isPlainKeyConflict(answerOf(err)) ||
  namesCommittedSale(err);

/** One form's or scanned invoice's holders. "anyway" ("Create anyway") is a second bill on purpose. */
export const newKeySet = () => ({
  bill: newCreateKeys(),
  anyway: newCreateKeys(),
  expense: newCreateKeys(),
});

/** The scan window's key sets, one per scanned invoice. */
export function useScanCreateKeys() {
  const sets = useRef(new Map<string, ReturnType<typeof newKeySet>>());
  return (id: string) => {
    const set = sets.current.get(id) ?? newKeySet();
    sets.current.set(id, set);
    return set;
  };
}

/** What the key says about the first try. `link`: it is saved, see it there. No link: it has since been removed. */
export interface SavedTry {
  text: string;
  link?: { href: string; text: string };
}

/** 410 codes: the row the key saved is gone, so only a new key can save. */
const ROW_GONE = new Set<string | undefined>([
  API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.VENDOR_BILL_RECEIVE_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.CREATE_REPLAY_TARGET_REMOVED,
]);

export const SAVED_EXPENSE = { href: "/vendor-bills?tab=other", text: "See your expenses" };

const FIRST_TRY_SAVED = "Your first try was saved, so these changes weren't saved.";

function savedTryOf(data: KeyAnswer): SavedTry | null {
  const { code } = data;
  if (isPlainKeyConflict(data))
    return {
      text: FIRST_TRY_SAVED,
      link: data.savedPurchaseOrderId
        ? { href: `/purchase-orders/${data.savedPurchaseOrderId}`, text: "Open the saved order" }
        : data.savedCreditNoteId
          ? { href: `/credit-notes/${data.savedCreditNoteId}`, text: "Open the saved credit memo" }
          : undefined,
    };
  const link =
    code === API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT
      ? { href: `/vendor-bills/${data.savedBillId}`, text: "Open the saved bill" }
      : code === API_ERROR_CODES.EXPENSE_KEY_CONFLICT
        ? SAVED_EXPENSE
        : undefined;
  return link || ROW_GONE.has(code) ? { text: CODED_COPY[code as string], link } : null;
}

export const savedTry = (err: unknown): SavedTry | null => {
  const data = answerOf(err);
  return data ? savedTryOf(data) : null;
};

/** For `meta.localErrorToast`: the page says this one itself. */
export const isSavedTry = (err: unknown) => savedTry(err) !== null;

export async function postWithKey<T>(
  url: string,
  body: unknown,
  /** A holder of its own: `answer` what it knows about this body (nothing is sent), `renew` a key whose row is gone. */
  keys: CreateKeys & { answer?: (body: string) => Promise<unknown>; renew?: () => void },
  again = false,
): Promise<T> {
  const sending = JSON.stringify(body);
  const known = keys.answer && (await keys.answer(sending));
  if (known) return known as T;
  const key = keys.keyFor(sending);
  // A resend may be saved from the start: a count typed while it is out sends its key, so only one books.
  if (again) keys.settle(key, { ok: false, error: null });
  try {
    const res = await apiClient.post(url, body, { headers: { "Idempotency-Key": key } });
    keys.settle(key, { ok: true });
    return res.data as T;
  } catch (error) {
    if (error && typeof error === "object") keyedErrors.add(error);
    const gone = ROW_GONE.has(answerOf(error)?.code);
    const mine = keys.peek() === key;
    keys.settle(key, gone || isSpentKey(error) ? { ok: true } : { ok: false, error });
    // The saved row is gone: send once more under a new key. Only the call whose key was still held does,
    // or a second late 410 would book it twice.
    if (gone && !again && mine) {
      keys.renew?.();
      return postWithKey<T>(url, body, keys, true);
    }
    throw error;
  }
}

/** What the "already recorded" sentences call the saved things: a batch may mix bills and expenses. */
export const savedRecordWord = (
  invoices: { savedTry?: SavedTry | null; createMode: string; createdBillId?: string | null }[],
  savedExpense = false,
) =>
  savedExpense ||
  invoices.some((x) => x.savedTry?.link && (x.createMode === "expense" || x.createdBillId))
    ? "record"
    : "bill";

/** A saved "Create anyway" bill: forget the tick, so only a new click records a further one. */
export function forgetAnyway(
  first: SavedTry | null,
  wasAnyway: boolean,
  keys: { anyway: CreateKeys },
) {
  if (!first?.link || !wasAnyway) return {};
  keys.anyway = newCreateKeys();
  return { allowDuplicate: false };
}
