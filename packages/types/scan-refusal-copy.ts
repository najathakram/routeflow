/**
 * W-1568: the ONE home of what a refused bill scan says, for web (`apps/web/lib/scan-failure-copy.ts`) and mobile
 * (`apps/mobile/lib/scan-refusal-copy.ts`), so the words cannot drift. A scan the plan refuses is a plan limit, never a
 * bad photo: the scan route answers 403 ADDON_GATE (the `ocr` add-on) or 403 PLAN_GATE (the `flag.ap_bills` plan flag).
 * Mobile never sells a plan (App Store 3.1.1), so its next step is the web dashboard. Chosen by code, never by
 * sniffing the server's words. Pure: no React, no network.
 */
import { API_ERROR_CODES } from "./api/error-codes";

export type ScanRefusalKind = "plan-limit" | "unreadable" | "other";

export const SCAN_PLAN_LIMIT_TITLE = "Bill scanning isn't on your plan";
export const SCAN_PLAN_LIMIT_WEB_BODY =
  "Upgrade in Settings → Billing to scan bills. You can still enter the bill by hand.";
export const SCAN_PLAN_LIMIT_MOBILE_BODY =
  "Manage your plan on the web dashboard. You can still enter the bill by hand.";
/** The page itself could not be read (400/422 AI_SCAN_REJECTED, or a generic failure on web). */
export const SCAN_UNREADABLE_COPY = "We couldn't read this page. Try a clearer photo.";

export function scanRefusalKind(err: unknown): ScanRefusalKind {
  const res = (err as { response?: { status?: number; data?: { code?: unknown } } } | null)
    ?.response;
  const code = res?.data?.code;
  if (
    res?.status === 403 &&
    (code === API_ERROR_CODES.ADDON_GATE || code === API_ERROR_CODES.PLAN_GATE)
  )
    return "plan-limit";
  if ((res?.status === 400 || res?.status === 422) && code === API_ERROR_CODES.AI_SCAN_REJECTED)
    return "unreadable";
  return "other";
}
