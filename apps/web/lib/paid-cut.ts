import { PAYMENTS_CHANGED, type PaidCutChoice, type PaidCutChoices } from "@routeflow/types";

/** W-3353: a lower total leaves money over on a paid invoice. The server's figures and what it offers. */
export interface PaidCutAsk {
  paid: number;
  total: number;
  choices: PaidCutChoices;
  /** The answer just sent no longer fits. */
  changed?: boolean;
}

/** The question a refused save carries; null for any other refusal. */
export function paidCutAskOf(err: unknown): PaidCutAsk | null {
  const res = (err as { response?: { status?: number; data?: Record<string, any> } } | null)
    ?.response;
  const d = res?.status === 409 ? res.data : undefined;
  const total = d?.projectedTotal ?? d?.newTotal;
  return typeof d?.choices?.credit === "number" &&
    typeof d.paid === "number" &&
    typeof total === "number"
    ? {
        ...{ paid: d.paid, total, choices: d.choices },
        ...(d.message === PAYMENTS_CHANGED ? { changed: true } : {}),
      }
    : null;
}

/** What the save sends for a pick: the payment and both figures, or the credit, as the server gave them. */
export function paidCutOf(answer: PaidCutChoice["answer"], choices: PaidCutChoices): PaidCutChoice {
  const p = choices.correctPayment;
  return answer === "PAYMENT" && p
    ? { answer, paymentId: p.paymentId, from: p.from, to: p.to }
    : { answer: "CREDIT", credit: choices.credit };
}
