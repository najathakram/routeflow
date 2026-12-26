import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Min } from "class-validator";
import { TenantPlan } from "@prisma/client";
import { SELECTABLE_TENANT_PLANS } from "../../billing/plan-catalog.constants";

// The api never value-imports @routeflow/types (L-072): this literal is pinned set-equal to the web's shared
// EXTERNAL_PAYMENT_METHOD_VALUES (packages/types/api/external-payment.ts) by activate-subscription.parity.spec.ts.
export const EXTERNAL_PAYMENT_METHODS = [
  "ZELLE",
  "BANK_TRANSFER",
  "CHECK",
  "CASH",
  "WIRE",
  "OTHER",
] as const;

export type ExternalPaymentMethod = (typeof EXTERNAL_PAYMENT_METHODS)[number];

export class ActivateSubscriptionDto {
  // GROWTH/SCALE are selectable here as of Phase 0 Task 10 — see SELECTABLE_TENANT_PLANS in
  // plan-catalog.constants.ts.
  // Left out = keep the business's current package (W-2967).
  @IsOptional()
  @IsIn(SELECTABLE_TENANT_PLANS)
  plan?: TenantPlan;

  /** Staff picked the package the business already has: package and price stay, a scheduled move is cancelled. */
  @IsOptional()
  @IsBoolean()
  keepPackage?: boolean;

  @IsIn(EXTERNAL_PAYMENT_METHODS)
  paymentMethod!: ExternalPaymentMethod;

  /** Transaction / confirmation reference (e.g. Zelle confirmation ID) */
  @IsOptional()
  @IsString()
  paymentRef?: string;

  /** Billing period in days — 30 = monthly, 90 = quarterly, 365 = annual */
  @IsInt()
  @Min(1)
  billingPeriodDays!: number;

  /** The last payment the page showed, null when there was none (W-3061). Left out by a page from before that. */
  @IsOptional()
  @IsString()
  lastPaymentId?: string | null;

  /** The tick box: this payment takes the place of `lastPaymentId`. */
  @IsOptional()
  @IsBoolean()
  replaceLast?: boolean;

  @IsOptional()
  @IsString()
  notes?: string;
}
