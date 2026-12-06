import { Injectable, OnModuleInit } from "@nestjs/common";
import { CONFIRMED_PAYMENT, roundMoney } from "@routeflow/pricing";
import { OrdersService } from "../orders/orders.service";
import { InvoicesService } from "../invoices/invoices.service";
import { PrismaService } from "../prisma/prisma.service";
import { loadAvailableCredit } from "../customers/available-credit";
import { AuditService } from "../audit/audit.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { AfterCommit } from "../common/after-commit";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import {
  chainProblem,
  figuresMatch,
  opState,
  sameMoney,
  type Figures,
  type OpState,
  type Plan,
  type PlanOp,
} from "./order-corrections.plan";

/**
 * A websocket server that is not there. `createApplicationContext` starts none, so `RouteFlowGateway.server` is
 * undefined and every post-commit `emitInvoiceUpdated` / `emitOrderStatusChanged` would throw AFTER the write had
 * committed (found by the first DB spike). Every call on this object answers itself, so a service finishes cleanly and
 * nothing is ever sent to anyone.
 */
export function silentSocketServer(): unknown {
  const self: unknown = new Proxy(function silent() {}, {
    get: (_t, prop) => (prop === "then" ? undefined : self),
    apply: () => self,
  });
  return self;
}

/** Counts that must not move (printed by the dry run; T7 pins the outbound ones at zero). */
export interface Side {
  customerBalance: string;
  customerCredit: string;
  creditNotes: number;
  commissionRows: number;
  ledgerRows: number;
  outbound: number;
}
export interface Reading {
  figures: Figures;
  lineName: string | null;
  /** The facts the refusals read. */
  facts: {
    liveInvoices: number;
    feeTaxed: boolean;
    feeIsCatalog: boolean;
    feeLineLive: boolean;
    unlinkedInvoiceLines: number;
  };
  side: Side;
}
export interface OpReport {
  id: string;
  kind: PlanOp["kind"];
  state: OpState;
  why?: string;
  reading: Reading;
  /** restate only: the figures a rolled-back run of the real resync produced (null: it returned nothing). */
  preview?: Figures | null;
}
export interface ApplyResult {
  applied: string[];
  alreadyApplied: string[];
  /** Set when the run stopped: the op and the reason. Nothing is undone; restoring the backup is the owner's call. */
  stopped?: { id: string; why: string };
}

/** Thrown inside the preview's transaction to roll it back; carries what was read before the rollback. */
class PreviewRollback extends Error {
  constructor(readonly figures: Figures | null) {
    super("preview rolled back");
  }
}

const two = (n: number) => roundMoney(n).toFixed(2);

@Injectable()
export class OrderCorrectionsService implements OnModuleInit {
  constructor(
    readonly prisma: PrismaService,
    readonly tenantCtx: TenantContextService,
    readonly orders: OrdersService,
    readonly invoices: InvoicesService,
    private readonly audit: AuditService,
    private readonly gateway: RouteFlowGateway,
  ) {}

  onModuleInit() {
    if (!this.gateway.server) {
      (this.gateway as unknown as { server: unknown }).server = silentSocketServer();
    }
  }

  /** The tenant's slug (read to decide test tenant or live), or null. */
  async slugOf(tenantId: string): Promise<string | null> {
    const t = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true },
    });
    return t?.slug ?? null;
  }

  /** The plan's actor, read as an active ADMIN of the plan's tenant; null when they are not one. */
  async actorFor(plan: Pick<Plan, "tenantId" | "actorUserId">): Promise<JwtPayload | null> {
    return this.tenantCtx.run(plan.tenantId, async () => {
      const u = await this.prisma.forTenant().user.findFirst({
        where: { id: plan.actorUserId, tenantId: plan.tenantId, role: "TENANT_ADMIN" },
        select: { id: true, username: true, role: true, status: true },
      });
      if (!u || (u as { status?: string }).status === "INACTIVE") return null;
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: plan.tenantId },
        select: { slug: true },
      });
      return {
        sub: u.id,
        username: u.username,
        role: u.role,
        status: "ACTIVE",
        forcePasswordChange: false,
        tenantId: plan.tenantId,
        tenantSlug: tenant?.slug,
      } as unknown as JwtPayload;
    });
  }

  /** Read-only: the current figures of one op's order. `db` is the tenant client, or a transaction's. */
  async read(op: PlanOp, db: any = this.prisma.forTenant()): Promise<Reading> {
    const order = await db.order.findUnique({
      where: { id: op.orderId },
      select: { total: true, customerId: true },
    });
    if (!order) throw new Error(`order of op ${op.id} not found`);
    const invoices = await db.invoice.findMany({
      where: { orderId: op.orderId },
      orderBy: { createdAt: "asc" },
      include: { payments: true, items: { select: { orderItemId: true, systemKind: true } } },
    });
    const paidOf = (i: { payments: { status: unknown; amount: unknown }[] }) =>
      i.payments
        .filter((p) => p.status === CONFIRMED_PAYMENT.status)
        .reduce((s, p) => s + Number(p.amount), 0);
    const fee = await db.orderItem.findFirst({
      where: { id: op.feeLineId, orderId: op.orderId },
      select: {
        name: true,
        status: true,
        productId: true,
        invoicedQty: true,
        taxRate: true,
        categoryTaxAmount: true,
        categoryTaxType: true,
      },
    });
    const figures: Figures = {
      order: { total: two(Number(order.total)) },
      feeInvoicedQty: Number(fee?.invoicedQty ?? 0),
      invoices: invoices.map((i: any) => ({
        id: i.id,
        status: String(i.status),
        total: two(Number(i.total)),
        paid: two(paidOf(i)),
        balance: two(Number(i.total) - paidOf(i)),
        lines: i.items.length,
      })),
    };
    // scan-ok: draft-payment-not-void -- an INVOICE status filter, not a payment filter
    const live = invoices.filter((i: any) => i.status !== "VOID");
    const custInvoices = await db.invoice.findMany({
      where: { customerId: order.customerId, status: { notIn: ["VOID", "DRAFT"] } },
      include: { payments: true },
    });
    const invoiceIds = invoices.map((i: any) => i.id);
    const side: Side = {
      customerBalance: two(
        custInvoices.reduce((s: number, i: any) => s + Number(i.total) - paidOf(i), 0),
      ),
      // Display only; the one home of "what credit is available" (SA-1208 D7).
      customerCredit: two((await loadAvailableCredit(db as never, order.customerId)).total),
      creditNotes: await db.creditNote.count({ where: { customerId: order.customerId } }),
      commissionRows: await db.commissionAccrual.count({
        where: { invoiceId: { in: invoiceIds } },
      }),
      ledgerRows: await db.regulatedSalesLedger.count({ where: { invoiceId: { in: invoiceIds } } }),
      outbound: (await db.emailDelivery.count()) + (await db.message.count()),
    };
    return {
      figures,
      lineName: fee?.name ?? null,
      facts: {
        liveInvoices: live.length,
        feeLineLive: !!fee && fee.status !== "CANCELLED",
        feeIsCatalog: !!fee?.productId,
        feeTaxed:
          !!fee &&
          (Number(fee.taxRate ?? 0) !== 0 ||
            Number(fee.categoryTaxAmount ?? 0) !== 0 ||
            fee.categoryTaxType != null),
        unlinkedInvoiceLines: live.reduce(
          (n: number, i: any) =>
            n + i.items.filter((it: any) => it.orderItemId == null && it.systemKind == null).length,
          0,
        ),
      },
      side,
    };
  }

  /**
   * restate's real preview: the app's own resync, run inside a transaction that is rolled back. It reads what the resync
   * produced, then throws. Nothing is committed, and its emits sit in a queue that is never flushed.
   */
  async preview(op: PlanOp, actor: JwtPayload): Promise<Figures | null> {
    try {
      await this.prisma.tenantTransaction(async (tx) => {
        const after = new AfterCommit();
        const updated = await this.invoices.resyncOrderInvoicesForEdit(
          op.orderId,
          tx,
          after,
          actor.sub,
        );
        throw new PreviewRollback(updated ? (await this.read(op, tx)).figures : null);
      });
    } catch (e) {
      if (e instanceof PreviewRollback) return e.figures;
      throw e;
    }
    return null; // unreachable: the body always throws
  }

  /** The refusals that need no write (B1 a, b, c; B2's catalog stop), each naming ids only. */
  refusal(op: PlanOp, r: Reading): string | null {
    if (!r.facts.feeLineLive) return `fee line ${op.feeLineId} is not a live line of the order`;
    if (op.kind === "rename")
      return r.facts.feeIsCatalog
        ? `fee line ${op.feeLineId} is a catalog product and cannot be renamed`
        : null;
    if (r.facts.liveInvoices !== 1)
      return `(a) the order has ${r.facts.liveInvoices} non-void invoices; exactly one is required`;
    if (r.facts.feeTaxed) return `(b) fee line ${op.feeLineId} is taxed; stop and tell the lead`;
    if (r.facts.unlinkedInvoiceLines > 0)
      return `(c) the invoice holds ${r.facts.unlinkedInvoiceLines} unlinked non-NSF line(s); the fee would bill twice`;
    return null;
  }

  /** Read-only: every op's state against the database now (restate ops also run the rolled-back preview). */
  async check(plan: Plan, actor: JwtPayload): Promise<OpReport[]> {
    return this.tenantCtx.run(plan.tenantId, async () => {
      const out: OpReport[] = [];
      const bad = chainProblem(plan.ops);
      const pending = new Set<string>(); // orders where an earlier op of the plan is still to be applied
      for (const op of plan.ops) {
        const reading = await this.read(op);
        let s = opState(op, reading.figures, reading.lineName);
        let preview: Figures | null | undefined;
        if (bad) s = { state: "refuse", why: bad };
        else if (pending.has(op.orderId)) s = { state: "apply" }; // it runs after the earlier op; chainProblem covers its figures
        const refusal =
          s.state === "apply" && !pending.has(op.orderId) ? this.refusal(op, reading) : null;
        if (refusal) s = { state: "refuse", why: refusal };
        if (s.state === "apply" && op.kind === "restate") {
          preview = await this.preview(op, actor);
          if (!preview)
            s = {
              state: "refuse",
              why: "(e) the resync returned nothing (an unclean partition, or written off)",
            };
          else if (!figuresMatch(preview, op.expectAfter))
            s = { state: "refuse", why: "(d) the preview's figures differ from expectAfter" };
        }
        if (s.state === "apply") pending.add(op.orderId);
        out.push({ id: op.id, kind: op.kind, state: s.state, why: s.why, reading, preview });
      }
      return out;
    });
  }

  /**
   * Applies the plan. ALL ops are pre-checked first (any REFUSE throws before the first write). Then each op in order:
   * already applied -> skipped; otherwise one service call, re-read, compared to expectAfter. A mismatch stops the run at
   * once. No undo, no transaction around the ops: each op is the app's own writer, committed on its own.
   */
  async apply(plan: Plan, actor: JwtPayload, planSha = "unknown"): Promise<ApplyResult> {
    const pre = await this.check(plan, actor);
    const refused = pre.find((r) => r.state === "refuse");
    if (refused)
      throw new Error(
        `REFUSED before any write: op ${refused.id}: ${refused.why ?? "figures differ"}`,
      );
    const result: ApplyResult = { applied: [], alreadyApplied: [] };
    return this.tenantCtx.run(plan.tenantId, async () => {
      for (const op of plan.ops) {
        const before = await this.read(op);
        const s = opState(op, before.figures, before.lineName);
        if (s.state === "applied") {
          result.alreadyApplied.push(op.id);
          continue;
        }
        const refusal = s.state === "apply" ? this.refusal(op, before) : null;
        if (s.state === "refuse" || refusal) {
          result.stopped = {
            id: op.id,
            why: refusal ?? s.why ?? "figures changed since the pre-check",
          };
          return result;
        }
        try {
          await this.write(op, actor);
        } catch (e) {
          result.stopped = { id: op.id, why: `the service refused: ${(e as Error).message}` };
          return result;
        }
        const after = await this.read(op);
        const bad = this.afterProblem(op, before, after);
        if (bad) {
          result.stopped = { id: op.id, why: bad };
          return result;
        }
        // One audit row per applied op: who, why, which plan, which op, and the figures either side.
        await this.audit.log({
          tenantId: plan.tenantId,
          userId: actor.sub,
          action: "ORDER_CORRECTION_APPLIED",
          entityType: "Order",
          entityId: op.orderId,
          meta: {
            reason: plan.reason,
            planSha,
            opId: op.id,
            kind: op.kind,
            feeLineId: op.feeLineId,
            before: before.figures,
            after: after.figures,
          },
        });
        const written = await this.prisma.auditLog.count({
          where: {
            tenantId: plan.tenantId,
            action: "ORDER_CORRECTION_APPLIED",
            entityId: op.orderId,
            meta: { path: ["opId"], equals: op.id },
          },
        });
        result.applied.push(op.id);
        if (!written) {
          result.stopped = {
            id: op.id,
            why: "the audit row was not written (the op itself is applied)",
          };
          return result;
        }
      }
      return result;
    });
  }

  private async write(op: PlanOp, actor: JwtPayload): Promise<void> {
    if (op.kind === "restate") {
      // The app's own in-place rebuild, in its own transaction, exactly as the order edit's post-commit call makes it.
      const updated = await this.invoices.resyncOrderInvoicesForEdit(
        op.orderId,
        undefined,
        undefined,
        actor.sub,
      );
      if (!updated)
        throw new Error("the resync returned nothing (an unclean partition, or written off)");
      return;
    }
    // rename: the staff route's own call, three arguments; the edit's in-place resync carries the name to the invoice line.
    await this.orders.updateOrderItems(
      op.orderId,
      { items: [{ id: op.feeLineId, name: op.name }] } as never,
      actor,
    );
  }

  /** null when the write left the op's expectAfter figures with payments and status as they were. */
  private afterProblem(op: PlanOp, before: Reading, after: Reading): string | null {
    if (!figuresMatch(after.figures, op.expectAfter))
      return "the figures after the write do not equal expectAfter";
    if (op.kind === "rename" && after.lineName !== op.name)
      return "the fee line's name is not the new name";
    for (const b of before.figures.invoices) {
      const a = after.figures.invoices.find((i) => i.id === b.id);
      if (!a || !sameMoney(a.paid, b.paid) || a.status !== b.status)
        return `invoice ${b.id}: its paid amount or status changed`;
    }
    if (after.side.creditNotes !== before.side.creditNotes) return "a credit note appeared";
    return null;
  }
}
