import type { PrismaService } from "../prisma/prisma.service";
import type { SystemConfigService } from "../system-config/system-config.service";
import { effectiveDepositPercent } from "@routeflow/pricing";
import { termDays } from "./payment-terms";
import { calendarFieldStamp } from "../common/calendar-date";

/** What `resolveDefaultTermsFor` returns (InvoicesService.resolveDefaultTerms's shape, unchanged). */
export interface DefaultTerms {
  terms: string;
  dueDays: number;
  customerDepositPercent: number | null;
  effectiveDepositPercent: number | null;
}

/**
 * Resolve the effective default invoice terms and corresponding due-days offset. Moved out of InvoicesService
 * (size ratchet); the service's `resolveDefaultTerms` delegates here, behaviour unchanged.
 *
 * A per-customer `defaultPaymentTerms` override ("this customer is always Net
 * 60") wins over the tenant SystemConfig default when one is set; otherwise
 * falls back to the existing tenant-only behavior. Callers that generate an
 * invoice FROM an order should pass the order's customerId so the customer's
 * override is honored.
 *
 * Also carries back the customer's `defaultDepositPercent` (or null) from the
 * SAME customer row — order-generation callers use it to auto-apply the
 * customer's "50% upfront" deposit default without a second query.
 *
 * Also resolves `effectiveDepositPercent`: the tenant-wide deposit default
 * (`invoice.depositDefaultPercent`, WP-D1) folded against the customer's own
 * override. The customer ALWAYS wins when it's explicitly set — a positive
 * value is their percent, an explicit 0 is an opt-out — and only a customer
 * with NO override (null/undefined) inherits the tenant default. Callers that
 * generate an invoice FROM an order use this (not customerDepositPercent) to
 * decide the deposit that actually applies.
 */
export async function resolveDefaultTermsFor(
  prisma: Pick<PrismaService, "forTenant">,
  systemConfig: Pick<SystemConfigService, "get">,
  customerId?: string,
): Promise<DefaultTerms> {
  let customerDepositPercent: number | null = null;
  let terms: string;
  let dueDays: number;
  if (customerId) {
    const customer = await prisma.forTenant().customer.findFirst({
      where: { id: customerId },
      select: { defaultPaymentTerms: true, defaultDepositPercent: true },
    });
    customerDepositPercent =
      customer?.defaultDepositPercent != null ? Number(customer.defaultDepositPercent) : null;
    if (customer?.defaultPaymentTerms) {
      terms = customer.defaultPaymentTerms;
      dueDays = termDays(terms) ?? 30;
    } else {
      const stored = await systemConfig.get("invoice.defaultTerms");
      terms = stored || "Net 30";
      dueDays = termDays(terms) ?? 30;
    }
  } else {
    const stored = await systemConfig.get("invoice.defaultTerms");
    terms = stored || "Net 30";
    dueDays = termDays(terms) ?? 30;
  }
  // C-3: the one fold (@routeflow/pricing) — customer wins when SET (>0 theirs, 0 opt-out), else the tenant default.
  const tenantDeposit = await systemConfig.get("invoice.depositDefaultPercent");
  const effective = effectiveDepositPercent(customerDepositPercent, tenantDeposit);
  return { terms, dueDays, customerDepositPercent, effectiveDepositPercent: effective };
}

/**
 * C-3 (owner box 2 = A): the deposit a plain invoice create stores. Left EMPTY (absent) it takes the customer's, else the
 * business default, due on the issue date as an order-built invoice's is (unless a due date is sent); null = staff
 * cleared it; a number is that percent. A template run (recurring) keeps what it sends.
 */
export async function plainCreateDeposit(
  systemConfig: Pick<SystemConfigService, "get">,
  dto: { depositPercent?: number | null },
  due: { depositDueDate: Date | null },
  customer: { defaultDepositPercent?: { toString(): string } | null },
  issueDate: Date,
  source?: string,
): Promise<{ depositPercent: number | null; depositDueDate: Date | null }> {
  const pct =
    dto.depositPercent === undefined && source !== "template-run"
      ? effectiveDepositPercent(
          customer.defaultDepositPercent?.toString() ?? null,
          await systemConfig.get("invoice.depositDefaultPercent"),
        )
      : null;
  return pct != null
    ? { depositPercent: pct, depositDueDate: due.depositDueDate ?? issueDate }
    : { depositPercent: dto.depositPercent ?? null, depositDueDate: due.depositDueDate };
}

/**
 * B1579 (W-663 on a new invoice): a client's notes or terms. ABSENT or null means the business default (`fallback`;
 * R-1300: nullable columns such as a recurring template's pass null for "none of its own"). A sent string is stored
 * trimmed, and only a blank one ("" or whitespace, the new-invoice form's clear) as null: "no note", never "" or the default.
 */
export function newInvoiceText<T>(sent: string | null | undefined, fallback: T): string | null | T {
  return sent == null ? fallback : sent.trim() || null;
}

/**
 * The deposit keys an order-built invoice carries: an explicit per-invoice percent wins (its due date, else the issue date),
 * else the effective default due on the issue date, else NO keys (the create payload stays byte-identical to before).
 * Moved out of InvoicesService (size ratchet; the two order-invoice paths shared this block verbatim).
 */
export function orderDepositFields<D>(
  overrides: { depositPercent?: number | null; depositDueDate?: string } | undefined,
  effectiveDeposit: number | null,
  issueDate: D,
): Record<string, any> {
  if (overrides?.depositPercent != null)
    return {
      depositPercent: overrides.depositPercent,
      depositDueDate: overrides.depositDueDate
        ? calendarFieldStamp(overrides.depositDueDate, "depositDueDate")
        : issueDate,
    };
  return effectiveDeposit != null
    ? { depositPercent: effectiveDeposit, depositDueDate: issueDate }
    : {};
}
