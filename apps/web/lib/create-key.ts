import { useEffect, useRef, useState } from "react";
import { API_ERROR_CODES } from "@routeflow/types";
import { createAttemptKeyHolder, mintSaleKey } from "@routeflow/types/sale-attempt";
import { useToast } from "@routeflow/ui/web";
import { apiClient } from "./api-client";
import { outcomeUnknown } from "./credit-note-error-copy";
import { formatMoney } from "./format";
import { CODED_COPY } from "./generic-toast-copy";
import { keptDraftInvoiceId } from "./kept-draft-invoice";

/**
 * W-3004: the Idempotency-Key of a create. One holder per thing being typed: the key is kept while the outcome is
 * unknown, so a second press cannot save twice.
 */
export const newCreateKeys = () => createAttemptKeyHolder();
export type CreateKeys = ReturnType<typeof newCreateKeys>;

/** W-3005: one holder per paid bill / supplier / received bill for the session, so Cancel -> reopen keeps an unknown key. */
const targetHolders = new Map<string, { keys: CreateKeys; at: number }>();
export const targetKeys = (target: string, stored = false): CreateKeys => {
  const held = heldKeys(target, stored);
  // no key is held, so the next one is made now, or another tab has made it
  if (!held.keys.peek()) held.at = (stored && storedKey(STORE + target)?.at) || Date.now();
  return held.keys;
};
function heldKeys(target: string, stored: boolean) {
  const held =
    targetHolders.get(target) ??
    (stored ? storedKeys(STORE + target) : { keys: newCreateKeys(), at: 0 });
  targetHolders.set(target, held);
  return held;
}

/** W-3715: a holder that outlives a reload: its key is stored before it is sent, until the outcome is known. */
const STORE = "rf-create-key:";
function storedKey(name: string): { key: string; at: number } | null {
  try {
    return JSON.parse(localStorage.getItem(name) ?? "null");
  } catch {
    return null; // no storage: the key lives in memory, for the page
  }
}
function storedKeys(name: string) {
  const read = () => storedKey(name);
  const kept = read();
  const keys = createAttemptKeyHolder(() => {
    const next = read() ?? { key: mintSaleKey(), at: Date.now() }; // another tab may hold one
    try {
      localStorage.setItem(name, JSON.stringify(next));
    } catch {
      /* as above */
    }
    return next.key;
  });
  const settle: CreateKeys["settle"] = (key, outcome) => {
    keys.settle(key, outcome);
    if (!keys.peek() && read()?.key === key) forgetStored(name); // never another tab's
  };
  const keyFor: CreateKeys["keyFor"] = (body) => {
    const was = read()?.key;
    const key = keys.keyFor(body);
    if (key === was) keys.settle(key, { ok: false, error: null }); // sent before, here or in another tab
    return key;
  };
  if (kept) settle(keys.keyFor(""), { ok: false, error: null }); // a kept key's outcome is unknown
  return { keys: { ...keys, keyFor, settle }, at: kept?.at ?? 0 };
}
function forgetStored(name: string) {
  try {
    localStorage.removeItem(name);
  } catch {
    /* nothing is stored */
  }
}

/** W-3715: the server forgets a key after a day, so an older stored one no longer stops a second save. */
export function keyIsOld(target: string): boolean {
  const { keys, at } = heldKeys(target, true);
  const since = keys.peek() ? at : storedKey(STORE + target)?.at; // of the key the next press sends
  return !!since && Date.now() - since > 24 * 60 * 60 * 1000;
}
export function forgetKey(target: string) {
  targetHolders.delete(target);
  forgetStored(STORE + target);
}

/**
 * W-3715: one form's key. A customer's paper whose answer was lost keeps its key, in whichever form it is typed again.
 * A customer who has none gets the open form's key while that one's answer is lost, so that the first try is told.
 * Every other paper gets a new key: the next customer's is never taken for a changed first try.
 */
export function useFormKeys(what: string, open = true) {
  const form = useRef<CreateKeys | null>(null);
  useEffect(() => void (form.current = null), [open]);
  return (who: string) => {
    const name = `${what}:${who}`;
    const lost = form.current?.peek() ? form.current : null;
    const keys = targetKeys(name).peek() ? targetKeys(name) : (lost ?? newCreateKeys());
    targetHolders.set(name, { keys, at: 0 });
    form.current = lost ?? keys; // the first lost one, until it is told
    return keys;
  };
}

/** Key answers that prove the first try landed: only a new key can record another. */
const KEY_SPENT = new Set<string | undefined>([
  API_ERROR_CODES.SUPPLIER_PAYMENT_KEY_CONFLICT,
  API_ERROR_CODES.SUPPLIER_PAYMENT_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.VENDOR_BILL_RECEIVE_KEY_CONFLICT,
  API_ERROR_CODES.CREATE_KEY_CONFLICT,
  API_ERROR_CODES.INVOICE_CREATE_KEY_CONFLICT,
  "IDEMPOTENCY_KEY_CONFLICT", // credit memos and purchase orders
]);
export const isSpentKey = (err: unknown) =>
  KEY_SPENT.has((err as { response?: { data?: { code?: string } } })?.response?.data?.code);

/** For `meta.localErrorToast`: the form says these itself. */
export const isKeyOutcome = (err: unknown) => outcomeUnknown(err) || isSpentKey(err);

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
  /** W-3715: of its message once the window is gone, when the same press did save something else. */
  title?: string;
  /** W-3715: what it saved was read, so the page knows what is left. */
  read?: boolean;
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

/** A repeat (`replayed`) found the paper there: under a title that says so. */
export const FIRST_TRY_SAVED = "Your first try saved it. Nothing new was made now.";

const FIRST_SAVED = "The first try was saved. Your changes aren't in it.";
/** A notice whose window is gone. Without a title of its own the last press saved nothing. */
const asToast = (description: string, title = "Nothing new was saved") =>
  ({ title, description, variant: "error" }) as const;
/** True while the page, and its window when it has one, is on the screen. */
export function useShown(open = true) {
  const shown = useRef(open);
  useEffect(() => {
    shown.current = open;
    return () => void (shown.current = false);
  }, [open]);
  return shown;
}

/**
 * W-3715: for a create hook's own onError. That one also runs when the page that pressed has been left. `form`: its
 * window says itself that a changed form wasn't saved, so without the page it is said here.
 */
export function useSayLost(title: string, button: string, form = false) {
  const { toast } = useToast();
  const shown = useShown();
  return (err: unknown) => {
    if (outcomeUnknown(err))
      toast({ title, description: pressAgainCopy(button), variant: "error" });
    else if (form && isSpentKey(err) && !shown.current) toast(asToast(FIRST_SAVED));
  };
}

/** W-3715: a read the button waits for ends after 10 seconds; the api client has no limit of its own. */
export const readSoon = <T>(read: Promise<T>): Promise<T> =>
  Promise.race([read, new Promise<never>((_, tooLong) => setTimeout(tooLong, 10_000))]);

/**
 * W-3715: the answer is in, its notice is still being read. The button waits for the notice and 600 ms more, longer than
 * a double press takes: the second press must not save the changed form before anyone could see the notice. Without a
 * notice it doesn't wait. A disabled button loses the keyboard focus, so `pressed` gets it back, unless it has moved on.
 * Window closed or page left before that time is over: the notice comes as a message, and `unread` keeps it.
 */
export function useNoticeWait(open: boolean) {
  const { toast } = useToast();
  const shown = useShown(open);
  const fresh = useRef<SavedTry | null>(null);
  const unread = useRef<SavedTry | null>(null);
  const [waits, setWaits] = useState(0);
  const pressed = useRef<HTMLElement | null>(null);
  const waiting = waits > 0;
  useEffect(() => {
    if (!waiting) return;
    return () => {
      // still on the page or on the window around the button: nobody has moved it to a field
      if (document.activeElement?.contains(pressed.current)) pressed.current?.focus();
    };
  }, [waiting]);
  const tell = (notice: SavedTry) => {
    toast(asToast(notice.text, notice.title));
    unread.current = notice;
  };
  useEffect(
    () => () => {
      if (fresh.current) tell(fresh.current);
      fresh.current = null;
    },
    [open], // eslint-disable-line react-hooks/exhaustive-deps -- a close or leaving the page, not a redraw
  );
  const waitFor = async (read: Promise<SavedTry | null>) => {
    const done = () => {
      fresh.current = null;
      setWaits((n) => n - 1);
    };
    setWaits((n) => n + 1);
    const notice = await read;
    if (shown.current) fresh.current = notice;
    else if (notice) tell(notice);
    if (notice) setTimeout(done, 600);
    else done();
    return notice;
  };
  return { waiting, waitFor, pressed, unread };
}

/** W-3715: added to the notice while a press really saves the changed form. */
export const anotherOne = (button: string) => ` Press ${button} again to save it as another one.`;

/**
 * W-3715: the form was changed while the first answer was lost. What was saved, what wasn't, and the saved paper.
 * `amountOf` reads that paper: the page can't know which of its tries landed. Without it no amount is named.
 * Null: another refusal.
 */
export async function changedTry(
  err: unknown,
  now: number,
  link: (id: string) => NonNullable<SavedTry["link"]>,
  amountOf: (id: string) => Promise<number> = async () => NaN,
): Promise<SavedTry | null> {
  if (!isSpentKey(err)) return null;
  const { data } = (err as { response: { data: Record<string, string> } }).response;
  const id = data[Object.keys(data).find((k) => /^saved\w+Id$/.test(k)) ?? ""];
  const was = await readSoon(amountOf(id)).catch(() => NaN);
  const text = Number.isNaN(was)
    ? FIRST_SAVED
    : `The first try was saved: ${formatMoney(was)}. ${
        was === now ? "Your changes aren't" : `Your change to ${formatMoney(now)} isn't`
      } in it.`;
  return { text, link: id ? link(id) : undefined, read: !Number.isNaN(was) };
}

/** The same for a credit memo, which two forms can make. */
export const changedMemoTry = (err: unknown, now: number) =>
  changedTry(
    err,
    now,
    (id) => ({ href: `/credit-notes/${id}`, text: "Open the saved credit memo" }),
    async (id) => Number((await apiClient.get(`/credit-notes/${id}`)).data.amount),
  );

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
    // An invoice that is saved but not issued ends the try too: the same press again is a new one.
    const over = gone || isSpentKey(error) || !!keptDraftInvoiceId(error);
    keys.settle(key, over ? { ok: true } : { ok: false, error });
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
