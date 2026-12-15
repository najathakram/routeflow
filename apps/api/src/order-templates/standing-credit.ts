import { OrderReviewFlagKind, UserRole } from "@prisma/client";
import { roundMoney } from "@routeflow/pricing";
import type { PrismaService } from "../prisma/prisma.service";
import { isCreditLimitExceeded } from "../orders/credit-limit-guard";
import { recordCreditWatch, type CreditHold, type CreditWatchHit } from "../orders/credit-sites";
import type { OrdersService } from "../orders/orders.service";

/**
 * W-1963 C4 (X1-O2): the ONE credit judgement of a standing order, taken inside `createOrderFromTemplate` so the 06:00 cron,
 * staff "Generate now" and a buyer's Reorder all pass it. Mode and verdict are the site table's (`standing.create`): nothing
 * stored or off = today. Block: staff get the 409 with figures, a buyer the generic sentence, and the cron saves the order as
 * a DRAFT with an open CREDIT_BLOCKED flag (a held order takes no stock and no credit). Watch: the order is created and the
 * hit is recorded once it exists. Under Block with a limit the create tx takes the customer-credit lock after the replay check.
 */
export class StandingCredit {
  hold?: CreditHold;
  hit?: CreditWatchHit;
  /** What the cron's pre-transaction refusal measured: the order is saved as a held draft. */
  private gated?: { limit: number; exposure: number };
  /** This attempt's verdict (set by `inTx`): the figures when the order is held, else undefined. */
  held?: { limit: number; exposure: number };

  private constructor(private readonly unattended: boolean) {}

  /** Judge before the transaction. `gate` is absent only in a thin spec construction (not judged, as every wired-only site). */
  static async judge(
    svc: Partial<Pick<OrdersService, "creditGate">>,
    p: {
      customerId: string;
      total: number;
      unattended: boolean;
      isStaffRole: boolean;
      actor?: { role?: string | null };
    },
  ): Promise<StandingCredit> {
    const credit = new StandingCredit(p.unattended);
    // The principal decides who sees figures: the cron's figures go to the flag (staff read it), never to a buyer.
    const principal = p.isStaffRole ? (p.actor ?? { role: UserRole.OPERATOR }) : { type: "BUYER" };
    try {
      await svc.creditGate?.("standing.create", {
        customerId: p.customerId,
        projectedTotal: roundMoney(p.total),
        principal,
        onWatch: (h) => (credit.hit = h),
        lock: (h) => (credit.hold = h),
      });
    } catch (e) {
      credit.gated = credit.figuresOf(e);
      if (!credit.gated) throw e;
    }
    return credit;
  }

  /** Only the cron holds an over-limit order; every other caller's refusal is theirs. */
  private figuresOf(e: unknown): { limit: number; exposure: number } | undefined {
    if (!this.unattended || !isCreditLimitExceeded(e)) return undefined;
    const { limit, exposure } = (e as { getResponse(): any }).getResponse();
    return { limit, exposure };
  }

  /** In the create tx, after the replay check: take the lock and judge again on this tx (a refusal here is held for the cron). */
  async inTx(tx: unknown): Promise<void> {
    this.held = this.gated;
    if (this.held || !this.hold) return;
    try {
      await this.hold.inTx(tx);
    } catch (e) {
      this.held = this.figuresOf(e);
      if (!this.held) throw e;
    }
  }

  /** The open CREDIT_BLOCKED flag of a held order (the same row an offline order refused for credit carries). */
  flag(tx: any, order: { id: string; tenantId: string | null }): Promise<unknown> {
    return tx.orderReviewFlag.create({
      data: {
        tenantId: order.tenantId,
        orderId: order.id,
        kind: OrderReviewFlagKind.CREDIT_BLOCKED,
        detail: this.held,
      },
    });
  }

  /** Watch: one record against the new order, once it exists (never fails the order). */
  record(prisma: PrismaService, orderId: string): Promise<void> {
    return recordCreditWatch(prisma, this.hit, { type: "Order", id: orderId });
  }
}
