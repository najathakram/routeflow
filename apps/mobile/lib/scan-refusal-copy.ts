/**
 * W-1568: the bill-scan refusal sentences live in `@routeflow/types` (`scan-refusal-copy.ts` there), so web and mobile
 * cannot drift. The SUBPATH import matters: jest stubs the types package ROOT and resolves this subpath to source.
 */
import {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_PLAN_UPGRADE_MOBILE_BODY,
  SCAN_REFUSAL_COPY,
  SCAN_UNREADABLE_COPY,
  scanRefusalCopy,
  scanRefusalKind,
} from "@routeflow/types/scan-refusal-copy";

export {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_PLAN_UPGRADE_MOBILE_BODY,
  SCAN_REFUSAL_COPY,
  SCAN_UNREADABLE_COPY,
  scanRefusalKind,
};

/** The toast for a failed bill scan on mobile: the shared table's line for any refusal it words; else the server's
 *  message (the AI allowance and key refusals are worded by the API), then the shared unreadable sentence.
 *  `isAdmin` is `isAccountAdmin(user?.role)`: anyone else is asked to ask an admin about the plan (W-1568 r4). */
export function scanFailureMessage(e: any, isAdmin: boolean): string {
  const kind = scanRefusalKind(e);
  if (kind !== "ai" && kind !== "other") return scanRefusalCopy(kind, isAdmin).mobile;
  return e?.response?.data?.message ?? e?.message ?? SCAN_UNREADABLE_COPY;
}
