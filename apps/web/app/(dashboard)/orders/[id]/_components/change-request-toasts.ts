import { API_ERROR_CODES } from "@routeflow/types";
import type { ChangeRequestResolveAction } from "@/lib/change-requests";

/** The words of the change-request resolve toasts (moved verbatim out of page.tsx for the size ratchet; W-1762). */
export const resolvedToastTitle = (action: ChangeRequestResolveAction): string =>
  action === "DECLINE"
    ? "Change request declined"
    : action === "APPROVE_NEXT_DELIVERY"
      ? "Approved — drafted onto the next delivery"
      : "Approved — merged into this order";

const REFUSAL_TOASTS: Record<string, { title: string; description: string }> = {
  [API_ERROR_CODES.CHANGE_REQUEST_ALREADY_RESOLVED]: {
    title: "Already resolved",
    description:
      "This request was just resolved elsewhere (likely by the driver) — showing the latest state.",
  },
  [API_ERROR_CODES.STOP_ALREADY_COMPLETED]: {
    title: "Stop already completed",
    description: "Too late to change today's delivery — approve as next delivery instead.",
  },
  [API_ERROR_CODES.LINE_ALREADY_DELIVERED]: {
    title: "Line already delivered",
    description: "The driver has delivered this line — it can no longer be changed.",
  },
  [API_ERROR_CODES.CHANGE_WINDOW_CLOSED]: {
    title: "Delivery run no longer active",
    description: "The run has ended — this request can only be declined.",
  },
};

/** The toast for a refused resolve, or undefined when the code is not one of these (the page's guard handles it). */
export const resolveRefusalToast = (code: unknown) =>
  typeof code === "string" ? REFUSAL_TOASTS[code] : undefined;
