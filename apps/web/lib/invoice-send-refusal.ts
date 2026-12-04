import { API_ERROR_CODES } from "@routeflow/types";

/**
 * B1659 (lens-0845): Send on the invoice page, refused because the invoice no longer matches its order (409
 * ORDER_INVOICES_NEED_REVIEW). The page words this itself, in fixed copy and never the server message, and the app-wide toast
 * ("Open the invoice and update it from the order", false on this very page) stays quiet via `meta.localErrorToast`. Every
 * other error keeps the generic toast.
 */
export const isSendOutOfStep = (err: unknown): boolean =>
  (err as { response?: { data?: { code?: unknown } } } | null)?.response?.data?.code ===
  API_ERROR_CODES.ORDER_INVOICES_NEED_REVIEW;

export const SEND_OUT_OF_STEP_TOAST = {
  title: "This invoice can't be sent yet",
  description: "It doesn't match its order. Update it from the order, then send it again.",
  variant: "error",
} as const;
