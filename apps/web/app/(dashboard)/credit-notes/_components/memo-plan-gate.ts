import { API_ERROR_CODES } from "@routeflow/types";
import { parsePlanGate } from "@/lib/plan-gate";

/** The credit memo's plan refusal, worded once for every door (Products quote and save, "Just an amount" save). The memo
 *  routes' only plan refusal is flag.credit_notes, so the line names credit memos, never returns. Server text is never shown. */
export const MEMO_PLAN_REFUSED = "Credit memos aren't included in your current plan.";
/** PLAN_GATE_UNAVAILABLE: the gate service is down, so nothing is known about the plan. */
export const MEMO_PLAN_UNCHECKED = "Couldn't check your plan. Try again.";

/** The line for a plan-gate 403, or null when the error is not a plan gate. */
export function memoPlanGateLine(err: unknown): string | null {
  const gate = parsePlanGate(err);
  if (!gate) return null;
  return gate.code === API_ERROR_CODES.PLAN_GATE_UNAVAILABLE
    ? MEMO_PLAN_UNCHECKED
    : MEMO_PLAN_REFUSED;
}
