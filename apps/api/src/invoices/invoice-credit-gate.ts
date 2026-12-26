import { Logger } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { ChannelPrincipal } from "../selling-restrictions/selling-restrictions.core";
import type { CreditEnforcementDeps } from "../orders/credit-limit-guard";
import { creditTotalOf } from "../orders/recompute-line-category-taxes";
import type { EditedLine } from "./invoice-edit-plan";
import {
  creditSiteActs,
  judgeCreditAt,
  resolveCreditMode,
  resolveCreditModeAmbient,
  afterDeliveryNoVerdict,
  underCreditAfterDelivery,
  underCreditSession,
  type CreditCheck,
  type CreditEntity,
  type CreditModeDeps,
  type ResolvedCreditMode,
} from "../orders/credit-sites";
import { invoiceBalance } from "./credit-exposure";

const logger = new Logger("InvoiceCreditGate");

/**
 * C-2 / B-5a (owner box 1 = A, Lens ruling 12-01): the customer's credit limit on a PLAIN invoice (no order), through the
 * order path's ONE judge (`orders/credit-sites.ts`). No second formula: the exposure is read only through
 * `loadCreditExposure`.
 *
 * - Issue (DRAFT -> sent) is the site `invoice.issue`, under the mode (`credit.limitMode`): unset or off = not judged,
 *   watch = log only, block = 409.
 * - A money edit that RAISES an issued plain invoice's total is the site `invoice.raise`: refused when nothing is stored
 *   (as it always was), saved when the mode is off, saved with a line under watch, refused under block.
 *
 * An order-linked invoice is never judged here: its order was judged at create, edit and delivery (IF-1S PR 3 routes an
 * order-linked raise through the order's edit guard; the max rule makes a raw raise over-judge it).
 */

/** The draft's customer and the figures its exposure balance is read from; shared by the gate and the send hold. */
function readSendRow(
  deps: CreditEnforcementDeps,
  id: string,
): Promise<{
  customerId: string;
  total: unknown;
  payments: { amount: unknown; status: string }[];
} | null> {
  return deps.prisma.forTenant().invoice.findFirst({
    where: { id },
    select: { customerId: true, total: true, payments: { select: { amount: true, status: true } } },
  });
}

/**
 * Judge a plain invoice's issue. Called by `send()` and by `deliverEmail()` with its fast guards, BEFORE the PDF and the
 * email (Lens fix 1). Outside any transaction, like an order create (the guard's known limit: no customer lock). The
 * switch is read first, so a tenant that never set it pays that one read. The draft is an unbacked draft, so the exposure
 * does not count it; it is projected at the exposure's own `invoiceBalance` (total less non-VOID payments: a deposit
 * taken on the draft).
 */
export async function assertPlainInvoiceSendCredit(
  deps: CreditEnforcementDeps,
  inv: { id: string; status: unknown; orderId?: string | null },
  principal?: ChannelPrincipal | null,
): Promise<void> {
  if (inv.status !== InvoiceStatus.DRAFT || inv.orderId) return;
  const tenantId = deps.prisma.getTenantId();
  if (!tenantId) return;
  let check: ResolvedCreditMode;
  try {
    check = await resolveCreditMode(deps, tenantId);
  } catch {
    return; // unreadable: not judged (an unreadable mode is off)
  }
  if (!creditSiteActs("invoice.issue", check)) return;
  const row = await readSendRow(deps, inv.id);
  if (!row) return;
  // The exposure's own balance (total less non-VOID payments), so the draft is judged as it will be counted once sent.
  const projectedTotal = roundMoney(Math.max(0, invoiceBalance(row)));
  await judgeCreditAt(
    "invoice.issue",
    { db: deps.prisma.forTenant(), check, logger: deps.logger, tenantId, record: deps.prisma },
    {
      customerId: row.customerId,
      projectedTotal,
      principal,
      entity: { type: "Invoice", id: inv.id },
    },
  );
}

/**
 * W-1963 C3: under Block, a plain invoice's send holds the customer-credit lock (the session form, as it runs
 * Serializable) around `run` (its `markSent`), judging again fresh under it. Any other mode, an order-linked or an issued
 * invoice, and a customer with no limit run as before, with no lock. Never takes the xact form of the same key.
 */
export function holdSendCredit<T>(
  deps: CreditEnforcementDeps,
  inv: { id: string; status: unknown; orderId?: string | null },
  principal: ChannelPrincipal | null | undefined,
  run: () => Promise<T>,
  /** The write follows an email that went out: no credit failure stops it, and it records an overrun instead of refusing. */
  afterDelivery = false,
): Promise<T> {
  if (!afterDelivery) return holdSend(deps, inv, principal, run, false);
  const at = {
    site: "invoice.issue",
    entity: { type: "Invoice", id: inv.id },
    tenantId: deps.prisma.getTenantId(),
  } as const;
  return afterDeliveryNoVerdict(deps, at, run, (once) =>
    holdSend(deps, inv, principal, once, true),
  );
}

async function holdSend<T>(
  deps: CreditEnforcementDeps,
  inv: { id: string; status: unknown; orderId?: string | null },
  principal: ChannelPrincipal | null | undefined,
  run: () => Promise<T>,
  afterDelivery: boolean,
): Promise<T> {
  const tenantId = deps.prisma.getTenantId();
  if (inv.status !== InvoiceStatus.DRAFT || inv.orderId || !tenantId) return run();
  let check: ResolvedCreditMode;
  try {
    check = await resolveCreditMode(deps, tenantId);
  } catch {
    return run(); // unreadable: not judged, as the gate above
  }
  if (!creditSiteActs("invoice.issue", check) || check.mode !== "block") return run();
  const row = await readSendRow(deps, inv.id);
  if (!row) return run();
  const facts = {
    customerId: row.customerId,
    projectedTotal: roundMoney(Math.max(0, invoiceBalance(row))),
    principal,
    entity: { type: "Invoice", id: inv.id },
  } as const;
  const args = [deps, "invoice.issue", check, tenantId, facts, run] as const;
  return afterDelivery ? underCreditAfterDelivery(...args) : underCreditSession(...args);
}

/**
 * W-1963 C3 (amendment 1): the late judge of an emailed send, as late as possible, right before the email: lock, judge,
 * release. Over the limit or a busy lock refuses here (409 or 503) with nothing sent and nothing saved. After the email,
 * `holdSendCredit(..., true)` never refuses.
 */
export const gateEmailSend = (
  deps: CreditEnforcementDeps,
  inv: { id: string; status: unknown; orderId?: string | null },
  principal: ChannelPrincipal | null | undefined,
) => holdSendCredit(deps, inv, principal, async () => undefined);

/**
 * Resolved BEFORE the edit's transaction (pool-starvation rule): the credit mode this save is judged under (the
 * site `invoice.raise`); `false` = not judged (a DRAFT save).
 */
export async function issuedEditCreditCheck(
  /** A thunk: a DRAFT save never builds the deps (nor reads anything). */
  deps: () => CreditModeDeps,
  mode: string,
): Promise<ResolvedCreditMode | false> {
  return mode === "ISSUED" ? resolveCreditModeAmbient(deps()) : false;
}

/** An issued plain invoice's raise (one or a bulk run's sum) at the site `invoice.raise`, in the edit's transaction. */
export function judgeInvoiceRaise(
  db: unknown,
  check: CreditCheck,
  customerId: string,
  raise: number,
  /** The What changes preview: a read-only look (nothing logged, nothing recorded). */
  preview = false,
  /** Given only by a real write (in its transaction): a Watch hit is recorded against it. A preview or pre-flight omits it. */
  entity?: CreditEntity,
  /** W-3068: the tax put right that `raise` leaves out (`CreditFacts.leftOut`). */
  leftOut = 0,
): Promise<unknown> {
  return judgeCreditAt(
    "invoice.raise",
    { db, check, logger, record: entity && !preview ? true : undefined },
    { customerId, projectedTotal: raise, leftOut, entity, preview },
  );
}

/** W-3068: an edited line as `creditTotalOf` reads it: this page billed a kept row that stored no pack per single piece. */
export const creditLine = ({ rowId, data }: EditedLine) => ({
  ...data,
  unitsPerBox: data.unitsPerBox ?? (rowId ? 1 : null),
});

/**
 * Judge an issued plain invoice's raise, inside the edit's transaction, under the invoice row lock. The issued invoice is
 * already counted at its stored balance (a PAID one not at all), so the raise alone is what this edit adds to what the
 * customer owes. Lowering or keeping the total is never judged.
 */
export async function assertIssuedRaiseCredit(
  tx: unknown,
  inv: { id?: string; customerId: string; orderId?: string | null; total: unknown },
  check: CreditCheck,
  newTotal: number | undefined,
  /** The What changes preview: a read-only look (nothing logged, nothing to record under watch). */
  preview = false,
  /** A real write: a Watch hit is recorded against the invoice, in the same transaction. */
  record = false,
  /** The lines the save writes: a tax it only puts right is no raise (W-3068, `creditTotalOf`). */
  lines: readonly any[] = [],
  /** W-3068: the tax a bulk run already put right on its other invoices: no part of this raise. */
  righted = 0,
): Promise<void> {
  if (!check || inv.orderId || newTotal === undefined) return;
  const own = roundMoney(newTotal - Number(inv.total));
  if (own <= 0) return;
  const raise = roundMoney(
    (await creditTotalOf(tx, lines, newTotal)) - righted - Number(inv.total),
  );
  if (raise <= 0) return;
  await judgeInvoiceRaise(
    tx,
    check,
    inv.customerId,
    raise,
    preview,
    record && inv.id ? { type: "Invoice", id: inv.id } : undefined,
    roundMoney(own - raise),
  );
}
