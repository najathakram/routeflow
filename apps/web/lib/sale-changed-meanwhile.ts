import { API_ERROR_CODES } from "@routeflow/types";

/** W-3910: the sale isn't what the window showed (changed, or billed further): it is read again for the next press. */
export function saleChangedMeanwhile(err: unknown): boolean {
  const body = (
    err as { response?: { data?: { code?: unknown; detail?: unknown; reason?: unknown } } } | null
  )?.response?.data;
  return (
    body?.code === API_ERROR_CODES.INVOICE_CHANGED_CONCURRENTLY ||
    body?.detail === "OTHER_INVOICE" ||
    body?.reason === "STALE"
  );
}
