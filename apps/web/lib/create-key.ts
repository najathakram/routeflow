import { API_ERROR_CODES } from "@routeflow/types";
import { createAttemptKeyHolder } from "@routeflow/types/sale-attempt";
import { apiClient } from "./api-client";

/**
 * W-3004: the Idempotency-Key of a bill or expense create. One holder per thing being typed: the key is kept while the
 * outcome is unknown, so a second press cannot save twice.
 */
export const newCreateKeys = () => createAttemptKeyHolder();
export type CreateKeys = ReturnType<typeof newCreateKeys>;

/** The first try is saved: what to say, and where to see it. */
export interface SavedTry {
  text: string;
  linkText: string;
  href: string;
}

const expenses = { linkText: "Open the saved expense", href: "/vendor-bills?tab=other" };

function savedTryOf(url: string, data: { code?: string; [k: string]: unknown }): SavedTry | null {
  switch (data.code) {
    case API_ERROR_CODES.VENDOR_BILL_KEY_CONFLICT:
      return {
        text: "Your first try was saved as a bill, so these changes were not saved.",
        linkText: "Open the saved bill",
        href: `/vendor-bills/${data.savedBillId}`,
      };
    case API_ERROR_CODES.EXPENSE_KEY_CONFLICT:
      return {
        text: "Your first try was saved as an expense, so these changes were not saved.",
        ...expenses,
      };
    case API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED:
      // From the expense route only the expense's bill is gone; the expense itself is saved.
      return url === "/bookkeeping/expenses"
        ? { text: "This expense is already saved. Its supplier bill was removed.", ...expenses }
        : null;
    default:
      return null;
  }
}

export const savedTry = (err: unknown): SavedTry | null =>
  (err as { savedTry?: SavedTry } | null)?.savedTry ?? null;

/** For `meta.localErrorToast`: the page says this one itself. */
export const isSavedTry = (err: unknown) => savedTry(err) !== null;

/** 410 codes that mean the row the key saved is gone, so only a new key can save. */
const ROW_GONE: Record<string, string> = {
  "/vendor-bills": API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED,
  "/bookkeeping/expenses": API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED,
};

export async function postWithKey<T>(
  url: "/vendor-bills" | "/bookkeeping/expenses",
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
    keys.settle(key, data?.code === ROW_GONE[url] ? { ok: true } : { ok: false, error });
    const saved = data && savedTryOf(url, data);
    if (saved) Object.assign(error as object, { savedTry: saved });
    throw error;
  }
}
