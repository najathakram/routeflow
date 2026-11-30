/**
 * W-1568: the bill-scan refusal sentences live in `@routeflow/types` (`scan-refusal-copy.ts` there), so web and mobile
 * cannot drift. The SUBPATH import matters: jest stubs the types package ROOT and resolves this subpath to source.
 */
import {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_UNREADABLE_COPY,
  scanRefusalKind,
} from "@routeflow/types/scan-refusal-copy";

export {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_UNREADABLE_COPY,
  scanRefusalKind,
};

/** The toast for a failed bill scan on mobile. A plan limit or an unreadable page is closed copy; anything else keeps
 *  the server's message, then the photo fallback (unchanged). */
export function scanFailureMessage(e: any): string {
  const kind = scanRefusalKind(e);
  if (kind === "plan-limit") return `${SCAN_PLAN_LIMIT_TITLE}. ${SCAN_PLAN_LIMIT_MOBILE_BODY}`;
  if (kind === "unreadable") return SCAN_UNREADABLE_COPY;
  return e?.response?.data?.message ?? e?.message ?? "Could not read invoice. Try a clearer photo.";
}
