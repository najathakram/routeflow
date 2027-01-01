import { useRef } from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { createAttemptKeyHolder } from "@routeflow/types/sale-attempt";
import { apiClient } from "./api-client";
import { formatMoney } from "./format";
import { CODED_COPY } from "./generic-toast-copy";

/**
 * W-3004: the Idempotency-Key of a create. One holder per thing being typed: the key is kept while the outcome is
 * unknown, so a second press cannot save twice.
 */
export const newCreateKeys = () => createAttemptKeyHolder();
export type CreateKeys = ReturnType<typeof newCreateKeys>;

/** W-3005: one holder per paid bill / supplier / received bill for the session, so Cancel -> reopen keeps an unknown key. */
const targetHolders = new Map<string, { keys: CreateKeys; at: number }>();
export const targetKeys = (target: string): CreateKeys => {
  const held = targetHolders.get(target) ?? { keys: newCreateKeys(), at: 0 };
  if (!held.keys.peek()) held.at = Date.now(); // no key is held, so the next one is made now
  targetHolders.set(target, held);
  return held.keys;
};

/** W-3715: the server forgets a key after a day, so an older one no longer stops a second save. */
export function keyIsOld(target: string): boolean {
  const held = targetHolders.get(target);
  return !!held?.keys.peek() && Date.now() - held.at > 24 * 60 * 60 * 1000;
}
export const forgetKey = (target: string) => void targetHolders.delete(target);

/** Key answers that prove the first try landed: only a new key can record another. */
const KEY_SPENT = new Set<string | undefined>([
  API_ERROR_CODES.SUPPLIER_PAYMENT_KEY_CONFLICT,
  API_ERROR_CODES.SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.VENDOR_BILL_RECEIVE_KEY_CONFLICT,
  API_ERROR_CODES.CREATE_KEY_CONFLICT,
  API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
]);
export const isSpentKey = (err: unknown) =>
  KEY_SPENT.has((err as { response?: { data?: { code?: string } } })?.response?.data?.code);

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
  API_ERROR_CODES.CREATE_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.INVOICE_REPLAY_TARGET_REMOVED,
]);

const SAVED_EXPENSE = { href: "/vendor-bills?tab=other", text: "See your expenses" };

function savedTryOf(data: { code?: string; [k: string]: unknown }): SavedTry | null {
  const { code } = data;
  const link =
    code === API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT
      ? { href: `/vendor-bills/${data.savedBillId}`, text: "Open the saved bill" }
      : code === API_ERROR_CODES.EXPENSE_KEY_CONFLICT
        ? SAVED_EXPENSE
        : undefined;
  return link || ROW_GONE.has(code) ? { text: CODED_COPY[code as string], link } : null;
}

export const savedTry = (err: unknown): SavedTry | null => {
  const data = (err as { response?: { data?: { code?: string } } } | null)?.response?.data;
  return data ? savedTryOf(data) : null;
};

/** For `meta.localErrorToast`: the page says this one itself. */
export const isSavedTry = (err: unknown) => savedTry(err) !== null;

/** W-3715: the answer was lost; the key makes another press safe. */
export const pressAgainCopy = (button: string) =>
  `We couldn't confirm whether this was saved. Press ${button} again: it can't be saved twice.`;

/**
 * W-3715: the form was changed while the first answer was lost. What was saved, what wasn't, and the saved paper.
 * `amountOf` reads that paper: the page can't know which of its tries landed. Null: another refusal.
 */
export async function changedTry(
  err: unknown,
  now: number,
  link: (id: string) => NonNullable<SavedTry["link"]>,
  amountOf: (id: string) => Promise<number>,
): Promise<SavedTry | null> {
  if (!isSpentKey(err)) return null;
  const { savedInvoiceId, savedPayoutId } = (err as { response: { data: Record<string, string> } })
    .response.data;
  const id = savedInvoiceId ?? savedPayoutId;
  const was = await amountOf(id).catch(() => NaN);
  const text = Number.isNaN(was)
    ? "The first try was saved. Your changes aren't in it."
    : `The first try was saved: ${formatMoney(was)}. ${
        was === now ? "Your changes aren't" : `Your change to ${formatMoney(now)} isn't`
      } in it.`;
  return { text, link: link(id) };
}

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
    const data = (error as { response?: { data?: { code?: string } } })?.response?.data;
    const gone = ROW_GONE.has(data?.code);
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
