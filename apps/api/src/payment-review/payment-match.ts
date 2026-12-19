import { HttpException, Injectable, Logger } from "@nestjs/common";
import { planAllocationForSources, roundMoney, type AllocationTarget } from "@routeflow/pricing";
import type {
  MatchApplyResult,
  MatchCustomerPreview,
  MatchPreview,
  MatchRow,
  MatchRowResult,
} from "@routeflow/types/api/payment-review";
import { DISPUTE_FLAG_INCLUDE, disputeFlagOf } from "../collections/dispute-flags";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { filterAvailableAdvances } from "../customers/available-credit";
import { CustomersService } from "../customers/customers.service";
import { customerNames } from "../invoices/invoice-moved-from";
import type { PaymentRecorder } from "../invoices/payment-row-writer";
import { planPayment, planScopeOf } from "../invoices/payment-allocation.service";
import { PrismaService } from "../prisma/prisma.service";

const logger = new Logger("PaymentMatch");

/** Refusals that mean "the screen is out of date": the row is listed as changed, and a new preview fixes it. */
const CHANGED_CODES: ReadonlySet<string> = new Set([
  API_ERROR_CODES.ALLOCATION_BALANCE_CHANGED,
  API_ERROR_CODES.ADVANCE_BALANCE_CHANGED,
  API_ERROR_CODES.ADVANCE_APPLY_SHORT,
  API_ERROR_CODES.WALLET_LOCK_BUSY,
]);

/**
 * W-1491 P3 (D9, D10, D12): "use unused advances on invoices". The preview is a snapshot, per customer: the plan is
 * `planPayment` (the one planner) over the customer's open invoices; invoices with an unconfirmed payment or an open
 * dispute are left out; the split across the selected advances is `planAllocationForSources`. The apply sends each
 * row through the customer-apply door one at a time, with the seen balance and the exact-amount guard, so the door
 * checks everything again under its own lock. This file takes no lock and opens no transaction of its own: an outer
 * one would make every row WALLET_LOCK_BUSY (the door's lock is session-level). Retry = a new preview, never a resend.
 */
@Injectable()
export class PaymentMatchService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly customers: CustomersService,
  ) {}

  async preview(advanceIds: readonly string[]): Promise<MatchPreview> {
    const db = this.prisma.forTenant();
    const wanted = [...new Set(advanceIds)];
    const found = await db.advancePayment.findMany({
      where: { id: { in: wanted }, balance: { gt: 0 } },
    });
    const spendable = await filterAvailableAdvances(db, found);
    const ok = new Set(spendable.map((a: { id: string }) => a.id));
    const skipped: MatchPreview["skipped"] = wanted
      .filter((id) => !ok.has(id))
      .map((advanceId) => ({ advanceId, code: API_ERROR_CODES.ADVANCE_NOT_AVAILABLE }));

    // Oldest advance first: receivedAt, then id.
    const byCustomer = new Map<string, typeof spendable>();
    for (const a of [...spendable].sort(
      (x, y) => +x.receivedAt - +y.receivedAt || (x.id < y.id ? -1 : 1),
    ))
      byCustomer.set(a.customerId, [...(byCustomer.get(a.customerId) ?? []), a]);

    const names = await customerNames(db, planScopeOf(this.prisma).tenantId, [
      ...byCustomer.keys(),
    ]);
    const customers: MatchCustomerPreview[] = [];
    for (const [customerId, advances] of byCustomer) {
      const sources = advances.map((a) => ({
        id: a.id as string,
        amount: roundMoney(Number(a.balance)),
      }));
      const one = await this.previewCustomer(customerId, sources);
      if (!("preview" in one)) {
        for (const s of sources) skipped.push({ advanceId: s.id, code: one.code });
        continue;
      }
      customers.push({ customerId, customerName: names.get(customerId) ?? "", ...one.preview });
    }
    return { customers, skipped };
  }

  private async previewCustomer(
    customerId: string,
    sources: { id: string; amount: number }[],
  ): Promise<
    | { code: string }
    | { code?: undefined; preview: Omit<MatchCustomerPreview, "customerId" | "customerName"> }
  > {
    const db = this.prisma.forTenant();
    const scope = planScopeOf(this.prisma);
    const totalAmount = roundMoney(sources.reduce((s, a) => s + a.amount, 0));
    let plan = await planPayment(db, scope, { customerId, totalAmount });
    if (!plan.ok) return { code: plan.code };

    const unconfirmed = new Set(plan.unconfirmed.map((u) => u.invoiceId));
    const flagged: { id: string; followUpState: any }[] = await db.invoice.findMany({
      where: { id: { in: plan.rows.map((r) => r.invoiceId) } },
      select: { id: true, ...DISPUTE_FLAG_INCLUDE },
    });
    const disputed = new Set(flagged.filter((i) => disputeFlagOf(i).dispute).map((i) => i.id));
    const leftOut = plan.rows
      .filter((r) => disputed.has(r.invoiceId) || unconfirmed.has(r.invoiceId))
      .map((r) => ({
        invoiceId: r.invoiceId,
        invoiceNumber: r.invoiceNumber,
        reason: disputed.has(r.invoiceId) ? ("IN_DISPUTE" as const) : ("UNCONFIRMED" as const),
      }));
    const maybeDepositFor = [...(plan.unsent ?? []), ...(plan.drafts ?? [])].map(
      (d) => d.invoiceNumber,
    );
    if (leftOut.length > 0) {
      const out = new Set(leftOut.map((l) => l.invoiceId));
      const again = await planPayment(db, scope, {
        customerId,
        totalAmount,
        scopeInvoiceIds: plan.rows.map((r) => r.invoiceId).filter((id) => !out.has(id)),
      });
      if (!again.ok) return { code: again.code };
      plan = again;
    }

    // The plan's rows are already in allocation order; the index keeps that order through the composer.
    const targets: AllocationTarget[] = plan.rows.map((r, i) => ({
      id: r.invoiceId,
      number: r.invoiceNumber,
      issuedAt: null,
      createdAt: new Date(i),
      balance: r.balanceBefore,
    }));
    const split = planAllocationForSources(sources, targets);
    if (!split.ok) return { code: split.code };
    const numberOf = new Map(plan.rows.map((r) => [r.invoiceId, r.invoiceNumber]));
    const rows: MatchRow[] = split.sources.flatMap((s) =>
      s.rows.map((r) => ({
        advanceId: s.id,
        invoiceId: r.id,
        invoiceNumber: numberOf.get(r.id) ?? "",
        amount: r.amount,
        seenBalance: r.seenBalance,
      })),
    );
    return {
      preview: {
        rows,
        leftOut,
        maybeDepositFor,
        selected: rows.length > 0 && maybeDepositFor.length === 0,
      },
    };
  }

  async apply(rows: readonly MatchRow[], by: PaymentRecorder): Promise<MatchApplyResult> {
    const advances: { id: string; customerId: string }[] = await this.prisma
      .forTenant()
      .advancePayment.findMany({
        where: { id: { in: [...new Set(rows.map((r) => r.advanceId))] } },
        select: { id: true, customerId: true },
      });
    const customerOf = new Map(advances.map((a) => [a.id, a.customerId]));
    const results: MatchRowResult[] = [];
    for (const row of rows) {
      const base = { advanceId: row.advanceId, invoiceId: row.invoiceId };
      const customerId = customerOf.get(row.advanceId);
      if (!customerId) {
        results.push({ ...base, outcome: "NOT_APPLIED", code: "ADVANCE_NOT_FOUND" });
        continue;
      }
      try {
        const done = await this.customers.applyAdvancePaymentToInvoice(
          row.advanceId,
          { invoiceId: row.invoiceId, amount: row.amount },
          customerId,
          by,
          { seenBalance: row.seenBalance, exact: true, refuseDisputed: true },
        );
        results.push({ ...base, outcome: "APPLIED", appliedAmount: done.appliedAmount });
      } catch (e) {
        const body = e instanceof HttpException ? (e.getResponse() as any) : null;
        const code: string =
          body?.code ?? (e instanceof HttpException ? `HTTP_${e.getStatus()}` : "UNEXPECTED_ERROR");
        if (!(e instanceof HttpException))
          logger.error(`match row failed: ${(e as Error).message}`);
        results.push({
          ...base,
          outcome: CHANGED_CODES.has(code) ? "CHANGED" : "NOT_APPLIED",
          code,
          message: typeof body === "string" ? body : body?.message,
        });
      }
    }
    return { results };
  }
}
