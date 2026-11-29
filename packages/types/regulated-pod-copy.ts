import { API_ERROR_CODES } from "./api/error-codes";

/**
 * B149 / B186 (SA-1418, SA-C words): what a driver reads when completing a stop is refused with
 * 400 `REGULATED_POD_REQUIRED`. One line per `reason` the server sends (apps/api/src/common/regulated-
 * delivery.ts#assertRegulatedDeliverySatisfied), chosen from the STRUCTURED `reason` and never from the
 * server's own `message` (the server text stays the log / API detail). Web (lib/driver-stop-copy.ts) and
 * mobile (the stop payment screen) both use these, so the sentences cannot drift.
 *
 * Pure: no React, no DOM, no network. The reasons are pinned equal to the server's by
 * apps/api/src/common/regulated-delivery.spec.ts.
 */

export const REGULATED_POD_REASONS = [
  "AGE_CHECK_REQUIRED",
  "ID_CHECK_REQUIRED",
  "ID_TYPE_REQUIRED",
  "SIGNATURE_REQUIRED",
  "SAFE_DROP_FORBIDDEN",
] as const;
export type RegulatedPodReason = (typeof REGULATED_POD_REASONS)[number];

export const REGULATED_POD_REFUSAL_LINES: Record<RegulatedPodReason, string> = {
  AGE_CHECK_REQUIRED: "This stop needs an age check. Confirm it below, then complete the stop.",
  ID_CHECK_REQUIRED:
    "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
  ID_TYPE_REQUIRED:
    "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
  SIGNATURE_REQUIRED: "This stop needs a signature. Get it below, then complete the stop.",
  SAFE_DROP_FORBIDDEN:
    "This delivery has to be handed to the customer. It can't be left at the door.",
};

type Shape = { response?: { status?: number; data?: { code?: unknown; reason?: unknown } } };

/**
 * The known refusal reason of a REGULATED_POD_REQUIRED error, or null for any other error and for a
 * refusal whose reason is missing or unknown (those keep the caller's generic "not accepted" path).
 */
export function regulatedPodRefusalReason(err: unknown): RegulatedPodReason | null {
  const data = (err as Shape | null)?.response?.data;
  if (!data || data.code !== API_ERROR_CODES.REGULATED_POD_REQUIRED) return null;
  const reason = data.reason;
  return typeof reason === "string" && (REGULATED_POD_REASONS as readonly string[]).includes(reason)
    ? (reason as RegulatedPodReason)
    : null;
}

/** The driver-facing line for a regulated refusal, or null when the error is not one with a known reason. */
export function regulatedPodRefusalLine(err: unknown): string | null {
  const reason = regulatedPodRefusalReason(err);
  return reason ? REGULATED_POD_REFUSAL_LINES[reason] : null;
}
