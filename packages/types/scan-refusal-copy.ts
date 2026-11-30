/**
 * W-1568: the ONE table of what a refused bill scan says, for web (`apps/web/lib/scan-failure-copy.ts`) and mobile
 * (`apps/mobile/lib/scan-refusal-copy.ts`), so the words cannot drift. Every refusal code the scan route can send has
 * a row in SCAN_REFUSAL_KIND_BY_CODE (pinned by `apps/api/src/vendor-bills/scan-refusal-inventory.spec.ts`), so none
 * falls through to the bad-photo sentence. Chosen by status and code, never by sniffing the server's words.
 * Mobile never sells a plan (App Store 3.1.1), so its plan step is the web dashboard. Pure: no React, no network.
 */
import { API_ERROR_CODES } from "./api/error-codes";
import { READ_ONLY_SENTENCE } from "./read-only-copy";

export type ScanRefusalKind =
  | "plan-limit" // the ocr add-on gate or the AP-bills plan flag, with something to upgrade to
  | "plan-denied" // a PLAN_GATE with no upgrade target: an admin override DENY (R-525 L2), not a plan problem
  | "unavailable" // entitlements could not be read; retryable
  | "read-only" // the workspace is read-only (an expired trial)
  | "not-allowed" // the user's role lacks the permission
  | "refused" // any other 403 (a suspended workspace), never the photo
  | "unreadable" // the page itself could not be read
  | "ai" // the AI allowance or key: each surface keeps its existing AI copy
  | "other"; // not a refusal we word: a 5xx, a network error

/** Every refusal code the bill-scan route can send, and the kind that words it. */
export const SCAN_REFUSAL_KIND_BY_CODE: Readonly<Record<string, ScanRefusalKind>> = {
  ADDON_GATE: "plan-limit",
  PLAN_GATE: "plan-limit",
  PLAN_GATE_UNAVAILABLE: "unavailable",
  READ_ONLY: "read-only",
  PERMISSION_DENIED: "not-allowed",
  AI_SCAN_REJECTED: "unreadable",
  AI_PARSE_FAILED: "unreadable",
  AI_MONTHLY_CAP_REACHED: "ai",
  AI_KEY_INVALID: "ai",
  AI_UNAVAILABLE: "ai",
};

export const SCAN_PLAN_LIMIT_TITLE = "Bill scanning isn't on your plan";
export const SCAN_PLAN_LIMIT_WEB_BODY =
  "Upgrade in Settings → Billing to scan bills. You can still enter the bill by hand.";
export const SCAN_PLAN_LIMIT_MOBILE_BODY =
  "Manage your plan on the web dashboard. You can still enter the bill by hand.";
/** The page itself could not be read (AI_SCAN_REJECTED, AI_PARSE_FAILED, or a generic failure on web). */
export const SCAN_UNREADABLE_COPY = "We couldn't read this page. Try a clearer photo.";

const BY_HAND = "You can still enter the bill by hand.";
export type ScanRefusalCopy = { title: string; web: string; mobile: string };
const row = (title: string, web: string, mobile = `${title}. ${web}`): ScanRefusalCopy => ({
  title,
  web,
  mobile,
});

/** The words for each kind a surface words itself ("ai" and "other" keep each surface's own path). */
export const SCAN_REFUSAL_COPY: Readonly<
  Record<Exclude<ScanRefusalKind, "ai" | "other">, ScanRefusalCopy>
> = {
  "plan-limit": row(
    SCAN_PLAN_LIMIT_TITLE,
    SCAN_PLAN_LIMIT_WEB_BODY,
    `${SCAN_PLAN_LIMIT_TITLE}. ${SCAN_PLAN_LIMIT_MOBILE_BODY}`,
  ),
  "plan-denied": row(
    "Bill scanning is turned off for your business",
    `Contact us if you need it. ${BY_HAND}`,
  ),
  unavailable: row("Scanning isn't available right now", `Try again in a moment. ${BY_HAND}`),
  "read-only": row("Your workspace is read-only", READ_ONLY_SENTENCE),
  "not-allowed": row("You can't scan bills", `Ask your business admin for access. ${BY_HAND}`),
  refused: row("You can't scan bills right now", BY_HAND),
  unreadable: row("Failed to scan invoice", SCAN_UNREADABLE_COPY, SCAN_UNREADABLE_COPY),
};

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

export function scanRefusalKind(err: unknown): ScanRefusalKind {
  const res = (
    err as { response?: { status?: number; data?: { code?: unknown; upgrade?: unknown } } } | null
  )?.response;
  const status = res?.status;
  if (typeof status !== "number" || status < 400) return "other";
  const code = res?.data?.code;
  const kind =
    typeof code === "string" && has(SCAN_REFUSAL_KIND_BY_CODE, code)
      ? SCAN_REFUSAL_KIND_BY_CODE[code]
      : undefined;
  if (kind === "plan-limit" && code === API_ERROR_CODES.PLAN_GATE) {
    // R-525 L2: an override DENY sends PLAN_GATE with every upgrade field null; nothing to upgrade to.
    const up = res?.data?.upgrade as { planKey?: unknown; addonSku?: unknown } | null | undefined;
    if (up && typeof up === "object" && up.planKey == null && up.addonSku == null)
      return "plan-denied";
  }
  if (kind) return kind;
  return status === 403 ? "refused" : "other";
}
