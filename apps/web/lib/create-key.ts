import { API_ERROR_CODES } from "@routeflow/types";
import { createAttemptKeyHolder } from "@routeflow/types/sale-attempt";
import { apiClient } from "./api-client";

/**
 * W-3004: the Idempotency-Key of a create. One holder per thing being typed: the key is kept while the outcome is
 * unknown, so a second press cannot save twice.
 */
export const newCreateKeys = () => createAttemptKeyHolder();
export type CreateKeys = ReturnType<typeof newCreateKeys>;

/** What the key says about the first try. `link`: it is saved, see it there. No link: it has since been removed. */
export interface SavedTry {
  text: string;
  link?: { href: string; text: string };
}

const gone = (what: "bill" | "expense") => ({
  text: `The ${what} saved from your first try has since been deleted or voided. Press the button again to save a new ${what}.`,
});

function savedTryOf(data: { code?: string; [k: string]: unknown }): SavedTry | null {
  switch (data.code) {
    case API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT:
      return {
        text: "Your first try was saved as a bill, so these changes were not saved.",
        link: { href: `/vendor-bills/${data.savedBillId}`, text: "Open the saved bill" },
      };
    case API_ERROR_CODES.EXPENSE_KEY_CONFLICT:
      return {
        text: "Your first try was saved as an expense, so these changes were not saved.",
        link: { href: "/vendor-bills?tab=other", text: "Open the saved expense" },
      };
    case API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED:
      return gone("bill");
    case API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED:
      return gone("expense");
    default:
      return null;
  }
}

export const savedTry = (err: unknown): SavedTry | null =>
  (err as { savedTry?: SavedTry } | null)?.savedTry ?? null;

/** For `meta.localErrorToast`: the page says this one itself. */
export const isSavedTry = (err: unknown) => savedTry(err) !== null;

/** 410 codes: the row the key saved is gone, so only a new key can save. */
const ROW_GONE = new Set<string | undefined>([
  API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED,
  API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED,
]);

export async function postWithKey<T>(
  url: string,
  body: unknown,
  keys: CreateKeys = newCreateKeys(),
): Promise<T> {
  const key = keys.keyFor(JSON.stringify(body));
  try {
    const res = await apiClient.post(url, body, { headers: { "Idempotency-Key": key } });
    keys.settle(key, { ok: true });
    return res.data as T;
  } catch (error) {
    const data = (error as { response?: { data?: { code?: string } } })?.response?.data;
    keys.settle(key, ROW_GONE.has(data?.code) ? { ok: true } : { ok: false, error });
    const saved = data && savedTryOf(data);
    if (saved) Object.assign(error as object, { savedTry: saved });
    throw error;
  }
}
