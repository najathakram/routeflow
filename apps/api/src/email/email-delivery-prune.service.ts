import { Injectable, Logger } from "@nestjs/common";
import type { Prisma } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { LeaderCron } from "../common/cron-lock";
import { deleteInBatches, forEachTenantSafely } from "../common/batched-delete";

const DAY_MS = 24 * 60 * 60 * 1000;
/** Non-invoice delivery rows live 90 days; invoice-send rows (proof of delivery) 2 years. */
const RETENTION_DAYS = 90;
const INVOICE_RETENTION_DAYS = 730;
const BATCH = 5000;

@Injectable()
export class EmailDeliveryPruneService {
  private readonly logger = new Logger(EmailDeliveryPruneService.name);

  constructor(private readonly prisma: PrismaService) {}

  @LeaderCron("0 3 * * *", "email.pruneDeliveries")
  async runPrune(): Promise<void> {
    const out = await this.prune();
    if (out.deleted > 0) this.logger.log(`Pruned ${out.deleted} EmailDelivery rows`);
  }

  /** Cron loop: no ambient tenant, so every delete carries an explicit `tenantId`. */
  async prune(now: Date = new Date()): Promise<{ deleted: number }> {
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
    const invoiceCutoff = new Date(now.getTime() - INVOICE_RETENTION_DAYS * DAY_MS);
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    let deleted = await forEachTenantSafely(
      tenants,
      async (tenantId) => {
        const where = [
          {
            tenantId,
            // `not` alone would keep NULL-entity rows forever (SQL NULL <> 'Invoice' is unknown).
            OR: [
              { entityType: null, createdAt: { lt: cutoff } },
              { entityType: { not: "Invoice" }, createdAt: { lt: cutoff } },
            ],
          },
          { tenantId, entityType: "Invoice", createdAt: { lt: invoiceCutoff } },
        ];
        let n = 0;
        for (const w of where) n += await this.deleteAll(tenantId, w);
        return n;
      },
      (err) =>
        this.logger.warn(`EmailDelivery prune failed for a tenant: ${(err as Error)?.message}`),
    );
    // C10 (W-1286): bounce-notice rows (a platform table, no ambient tenant) live 90 days like other delivery rows.
    try {
      deleted += await this.pruneNotices(cutoff);
    } catch (err) {
      this.logger.warn(`EmailBounceNotice prune failed: ${(err as Error)?.message}`);
    }
    return { deleted };
  }

  /** Same bounded loop as `deleteAll`: at most BATCH ids per statement, until a select comes back empty. */
  private async pruneNotices(cutoff: Date): Promise<number> {
    return deleteInBatches(
      () =>
        this.prisma.emailBounceNotice.findMany({
          where: { processedAt: { lt: cutoff } },
          select: { id: true },
          take: BATCH,
        }),
      (ids) => this.prisma.emailBounceNotice.deleteMany({ where: { id: { in: ids } } }),
    );
  }

  /**
   * Truly bounded: select at most BATCH ids (`take`), delete exactly those (`id IN`), repeat
   * until the select comes back empty. Every statement carries the tenantId.
   */
  private async deleteAll(
    tenantId: string,
    where: Prisma.EmailDeliveryWhereInput,
  ): Promise<number> {
    return deleteInBatches(
      () => this.prisma.emailDelivery.findMany({ where, select: { id: true }, take: BATCH }),
      (ids) => this.prisma.emailDelivery.deleteMany({ where: { tenantId, id: { in: ids } } }),
    );
  }
}
