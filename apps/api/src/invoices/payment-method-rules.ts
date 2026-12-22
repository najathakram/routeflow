import { BadRequestException } from "@nestjs/common";
import type { PaymentMethod } from "@prisma/client";
import type { PolicyService } from "../policy/policy.service";
import {
  ALWAYS_ON_PAYMENT_METHOD,
  STAFF_PAYMENT_METHODS,
  type StaffPaymentMethod,
} from "../policy/policy-registry";

/**
 * W-1474 R3: the staff payment-method rules on the server.
 *
 * - `assertStaffPaymentMethod`: CREDIT_NOTE and ADVANCE are written only by their dedicated apply actions, so the
 *   staff record and edit refuse them (the messages are today's, unchanged).
 * - `resolvePaymentMethods` / `readPaymentMethods`: a business's method list and default, read from the policy store.
 *   The list is advisory (owner box 2): forms hide a switched-off method and no writer refuses one. The API cannot
 *   import @routeflow/types at runtime, so `resolvePaymentMethods` is a literal copy of
 *   packages/types/payment-method-copy.ts, pinned equal by payment-method-rules.parity.spec.ts.
 */

const REFUSAL = {
  record:
    "Use the dedicated 'Apply Credit Memo' or 'Apply Advance Payment' actions for these methods so the source balance is properly debited.",
  edit: "Cannot edit a payment to method CREDIT_NOTE or ADVANCE. Void this payment and apply the credit memo / advance via the dedicated action.",
} as const;

/** True for a method only a dedicated apply action may write (CREDIT_NOTE, ADVANCE): the one list of them. */
export function isSourceOnlyMethod(method: string | null | undefined): boolean {
  return method === "CREDIT_NOTE" || method === "ADVANCE";
}

/** 400 for a method only a dedicated apply action may write (CREDIT_NOTE, ADVANCE). */
export function assertStaffPaymentMethod(
  method: PaymentMethod | null | undefined,
  action: keyof typeof REFUSAL,
): void {
  if (isSourceOnlyMethod(method)) {
    throw new BadRequestException(REFUSAL[action]);
  }
}

export interface ResolvedPaymentMethods {
  methods: StaffPaymentMethod[];
  defaultMethod: StaffPaymentMethod | null;
}

const isSelectable = (m: unknown): m is StaffPaymentMethod =>
  (STAFF_PAYMENT_METHODS as readonly unknown[]).includes(m);

/** The literal copy of the shared `resolvePaymentMethods` (see the file comment). */
export function resolvePaymentMethods(
  policy: { paymentMethods?: readonly string[] | null; defaultPaymentMethod?: string | null } = {},
): ResolvedPaymentMethods {
  const listed = (policy.paymentMethods ?? []).filter(isSelectable);
  const on = new Set<StaffPaymentMethod>(listed.length > 0 ? listed : STAFF_PAYMENT_METHODS);
  on.add(ALWAYS_ON_PAYMENT_METHOD);
  const methods = STAFF_PAYMENT_METHODS.filter((m) => on.has(m));
  const d = policy.defaultPaymentMethod;
  return { methods, defaultMethod: isSelectable(d) && on.has(d) ? d : null };
}

/** One business's methods and default, read from the policy store (a failed read is the defaults: all six, none). */
export async function readPaymentMethods(
  policies: PolicyService,
  tenantId: string,
): Promise<ResolvedPaymentMethods> {
  const [paymentMethods, defaultPaymentMethod] = await Promise.all([
    policies.resolve(tenantId, "invoicing.paymentMethods"),
    policies.resolve(tenantId, "invoicing.defaultPaymentMethod"),
  ]);
  // resolve() is typed `unknown` for these keys; narrow to the shapes the resolver reads (anything else = unset).
  return resolvePaymentMethods({
    paymentMethods: Array.isArray(paymentMethods)
      ? (paymentMethods as unknown[]).map(String)
      : null,
    defaultPaymentMethod: typeof defaultPaymentMethod === "string" ? defaultPaymentMethod : null,
  });
}
