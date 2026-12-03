import type { PaymentMethod } from "./api/enums";

/**
 * W-1474 R3: the ONE list of payment methods staff can pick, their labels, and the rule that turns a business's two
 * policy keys (`invoicing.paymentMethods`, `invoicing.defaultPaymentMethod`) into what a payment form offers.
 *
 * The web lib re-exports these. The API cannot import a runtime value from this package, so
 * `apps/api/src/invoices/payment-method-rules.ts` keeps a literal copy pinned equal by
 * `payment-method-rules.parity.spec.ts`.
 *
 * The list is advisory: forms hide a switched-off method, and the server still accepts it (owner box 2).
 */

/** System-written methods (the dedicated Apply Credit Note / Apply Advance actions); never staff-selectable. */
export type SystemPaymentMethod = Extract<PaymentMethod, "CREDIT_NOTE" | "ADVANCE">;
export type SelectablePaymentMethod = Exclude<PaymentMethod, SystemPaymentMethod>;

/** Display order of the staff-selectable methods. */
export const SELECTABLE_PAYMENT_METHODS = [
  "CASH",
  "CHECK",
  "ZELLE",
  "ACH",
  "CREDIT_CARD",
  "OTHER",
] as const satisfies readonly SelectablePaymentMethod[];

/** The method a business can never switch off, so a form always has one to offer. */
export const ALWAYS_ON_PAYMENT_METHOD = "OTHER" satisfies SelectablePaymentMethod;

/** `invoicing.defaultPaymentMethod`'s "no default": each form opens as it does today. */
export const NO_DEFAULT_PAYMENT_METHOD = "none";

export const PAYMENT_METHOD_LABELS: Record<PaymentMethod, string> = {
  CASH: "Cash",
  CHECK: "Check",
  ZELLE: "Zelle",
  ACH: "ACH / bank transfer",
  CREDIT_CARD: "Credit card",
  OTHER: "Other",
  CREDIT_NOTE: "Credit note",
  ADVANCE: "Advance",
};

/** The label of the date the money lands in the bank, on every payment form. */
export const BANK_DATE_LABEL = "Money received in bank";

/** The two policy values as a client or the server read them (unset = the registry defaults). */
export interface PaymentMethodPolicy {
  paymentMethods?: readonly string[] | null;
  defaultPaymentMethod?: string | null;
}

export interface ResolvedPaymentMethods {
  /** The enabled methods in display order; "Other" always among them. */
  methods: SelectablePaymentMethod[];
  /** The preselected method, or null (each form opens as today). Only ever one of `methods`. */
  defaultMethod: SelectablePaymentMethod | null;
}

const isSelectable = (m: unknown): m is SelectablePaymentMethod =>
  (SELECTABLE_PAYMENT_METHODS as readonly unknown[]).includes(m);

/**
 * The methods a payment form offers and the one it preselects. An unset or empty list is all six; "Other" is always
 * on; the default applies only when it is in the enabled set, otherwise there is none.
 */
export function resolvePaymentMethods(policy: PaymentMethodPolicy = {}): ResolvedPaymentMethods {
  const listed = (policy.paymentMethods ?? []).filter(isSelectable);
  const on = new Set<SelectablePaymentMethod>(
    listed.length > 0 ? listed : SELECTABLE_PAYMENT_METHODS,
  );
  on.add(ALWAYS_ON_PAYMENT_METHOD);
  const methods = SELECTABLE_PAYMENT_METHODS.filter((m) => on.has(m));
  const d = policy.defaultPaymentMethod;
  return { methods, defaultMethod: isSelectable(d) && on.has(d) ? d : null };
}
