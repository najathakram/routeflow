import type { ToastData } from "@routeflow/ui/web";
import { API_ERROR_CODES } from "@routeflow/types";
import { genericToastCopy } from "./generic-toast-copy";
import { safeTextBodyCopy } from "./safe-text-error-copy";
import { markReadOnlyRefused } from "./read-only-gate";
import { markReadOnlyToasted } from "./read-only-refusal";
import type { SubscriptionView } from "@routeflow/types";
import { readOnlyCopy, readOnlyCopyForView } from "./read-only-copy";
import { ownsBillingBanner, payNowOffer } from "./subscription-banner-state";

const onBillingPage = (): boolean =>
  typeof window !== "undefined" && window.location.pathname.startsWith("/settings/billing");

/**
 * The app-wide MutationCache error handler (extracted from `app/providers.tsx`, #1965 so it is
 * testable). A mutation that renders its own error UI opts out with
 * `meta: { localErrorToast: true }` — otherwise a failed save shows this generic toast (FIXED copy by
 * code/status, B980) on top of the page's own sentence.
 */
type ToastFn = (opts: Omit<ToastData, "id">) => unknown;

/** W-1960: the owner's read-only sentence, used only if the composed copy cannot be built (never the 403's text). */
const READ_ONLY_FALLBACK_TITLE =
  "This workspace is currently in read-only mode. You can view records, but changes and new transactions are temporarily unavailable.";

const readOnlyFallbackTitle = (): string => {
  try {
    return readOnlyCopy({}).sentence || READ_ONLY_FALLBACK_TITLE;
  } catch {
    return READ_ONLY_FALLBACK_TITLE;
  }
};

export function handleMutationError(
  error: unknown,
  mutation: { meta?: Record<string, unknown> } | undefined,
  toast: ToastFn,
  router: { push: (href: string) => void },
  /** SA-733r6: the cached subscription read + a way to refresh it, for the read-only line (providers.tsx wires it). */
  readOnlyState?: {
    view: () => import("@routeflow/types").SubscriptionView | undefined;
    refresh: () => void;
    /** SA-776: a TENANT_ADMIN is shown the action, anyone else the contact line. Unknown = admin (the old shape). */
    isAdmin?: () => boolean;
  },
): void {
  const data = (error as any)?.response?.data;
  // (ORDER_EDIT_WOULD_OVERPAY is deliberately NOT here: its notice renders only in edit mode, so the order page
  // opts the edit save out via `localErrorToast`; the same 409 anywhere else gets the generic toast.)
  // These 409s (and READ_ONLY's 403) are turned into guided in-app flows by the
  // initiating component (merge prompt, license guard, the read-only toast below)
  // — don't also surface them as a generic error toast.
  const HANDLED_CODES = [
    "MERGE_CHOICE_REQUIRED",
    "REGULATED_AUTH_REQUIRED",
    // P5-10/11: change-request 409s are turned into guided flows by the
    // initiating components (friendly buyer banners; operator toast +
    // refetch on the first-resolution-wins race). Their bodies carry no
    // user-facing `message`, so the generic toast would show a raw axios
    // error. CR-specific codes — nothing else throws them.
    "CHANGE_REQUEST_ALREADY_RESOLVED",
    "STOP_ALREADY_COMPLETED",
    "LINE_ALREADY_DELIVERED",
    "CHANGE_WINDOW_CLOSED",
    "EDIT_WINDOW_OPEN",
    // B1135: a change request on an order with the carrier; the buyer's request form says it inline.
    API_ERROR_CODES.ORDER_WITH_CARRIER_NO_CHANGE_REQUEST,
    // Selling restrictions settings: the page turns this into a guided in-app message
    // (a two-step instruction) and toasts it itself, once. (Enabling the switch no longer has a
    // readiness refusal: readiness is advice, shown in the customers-without-a-state card.)
    "SELLING_RESTRICTIONS_ENABLE_AND_POLICY_TOGETHER",
    // Selling restrictions: the order UIs show a blocked-lines dialog (the lines and why),
    // so the generic toast would only say "Request failed with status code 409".
    "SELLING_RESTRICTED",
    // Row 510: a staff sale of a restricted product opens the warning dialog (useRestrictionWarningRetry), which
    // asks for a reason and resubmits; the generic toast would only say "Request failed with status code 409".
    API_ERROR_CODES.RESTRICTION_WARNING,
    // SA-946: a first pack on a product holding stock or cost: usePackReadingSave opens the question and re-sends.
    API_ERROR_CODES.PACK_READING_REQUIRED,
    // Credit limit: the order detail opens a guard dialog (the server's limit / exposure and a
    // "collect a payment" exit); CreateOrderModal keeps its inline banner. No override exists.
    "CREDIT_LIMIT_EXCEEDED",
    // RO-1: a blocked write against a READ_ONLY tenant — handled explicitly
    // below with its own toast + CTA, never the bare guard message.
    API_ERROR_CODES.READ_ONLY,
  ];
  // RO-1: TenantStatusGuard's 403 on a blocked write — replace the raw guard
  // message with a title the tenant understands plus a way out, instead of
  // just swallowing the toast like the other HANDLED_CODES above.
  if (data?.code === API_ERROR_CODES.READ_ONLY) {
    // SA-733r6 (B4): the control was enabled from a stale read - re-read now so every write control on screen
    // switches to its disabled-with-the-line state, and say the fixed line (never "Choose a plan" while a
    // payment is owed; the server answers a plan change with 409 PAYMENT_OVERDUE).
    const view = readOnlyState?.view();
    const isAdmin = readOnlyState?.isAdmin?.() ?? true;
    readOnlyState?.refresh();
    markReadOnlyRefused(typeof data?.reason === "string" ? data.reason : null);
    try {
      // SA-776: the owner's sentence + the mapped reason (+ the contact line for a non-admin), composed from the
      // subscription view in ONE helper - never from the 403's text. The reason in the 403 body is the fallback when
      // no subscription read is cached yet.
      const copy = readOnlyCopyForView(
        view ?? ({ readOnlyReason: data?.reason ?? null } as SubscriptionView),
        isAdmin,
      );
      if (ownsBillingBanner(view)) {
        // never "Choose a plan" while a payment is owed (the server answers a plan change with 409 PAYMENT_OVERDUE)
        toast({ title: copy.text, variant: "warning" });
      } else {
        toast({
          title: copy.sentence,
          description: [copy.reasonLine, copy.contactLine].filter(Boolean).join(" ") || undefined,
          variant: "warning",
          // billing-ux section 4: choosing a plan is the way out of an expired trial only; every other reason
          // (cancelled, set by an administrator) gets the Billing page. The reason is the cached view's, else the
          // 403 body's. AUTOPAY-1 W1: the server offers Pay now (selfPay.eligible): the Billing page's Pay now,
          // whatever the reason. fix 1 S9: on the Billing page itself, no action (its own Pay now is on screen;
          // never "Choose a plan" beside it).
          ...(isAdmin
            ? payNowOffer(view, true) === "pay-now"
              ? onBillingPage()
                ? {}
                : { action: { label: "Pay now", onClick: () => router.push("/settings/billing") } }
              : (view?.readOnlyReason ?? data?.reason) === "trial_expired"
                ? { action: { label: "Choose a plan", onClick: () => router.push("/choose-plan") } }
                : onBillingPage()
                  ? {} // already on the Billing page: an action to it would do nothing
                  : {
                      action: { label: "Billing", onClick: () => router.push("/settings/billing") },
                    }
            : {}),
        });
      }
    } catch {
      // W-1960: the copy (or the toast) threw. Say the fixed owner sentence instead; if even that throws, swallow it:
      // the error stays unstamped below, so the owning page toasts (loud, never silent).
      try {
        toast({ title: readOnlyFallbackTitle(), variant: "warning" });
      } catch {
        return;
      }
    }
    // W-1942b: stamp the error only AFTER a toast call returned (sync, before any await) so an owning page's later
    // onError stays quiet exactly when the user was told. A throw before this point leaves it unstamped.
    markReadOnlyToasted(error);
    return;
  }
  // The mutation renders its own (fixed-sentence) error UI. Checked AFTER the read-only branch so a
  // read-only tenant still gets "Choose a plan" from any mutation.
  // `localErrorToast` is `true` (the mutation owns every error) or a predicate (it owns only the errors it matches).
  const local = mutation?.meta?.localErrorToast;
  if (typeof local === "function" ? local(error) : local) return;
  // B1234: the staff item save has no screen of its own for LINE_ALREADY_DELIVERED (a delivered line of a partly
  // delivered order), so it opts in to the generic fixed-copy toast instead of the change-request screen's.
  const ownsLineDeliveredToast =
    data?.code === API_ERROR_CODES.LINE_ALREADY_DELIVERED && mutation?.meta?.lineDeliveredToast;
  if (data?.code && HANDLED_CODES.includes(data.code) && !ownsLineDeliveredToast) return;
  // B956: a refused formula-led name is fixed copy with a human field label, never the raw message.
  const refusedName = safeTextBodyCopy(data);
  if (refusedName) {
    toast({ title: refusedName, variant: "error" });
    return;
  }
  // B980: fixed copy by code/status, never the server message (lib/generic-toast-copy.ts).
  toast({ title: genericToastCopy(error), variant: "error" });
}
