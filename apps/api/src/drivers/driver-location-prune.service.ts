import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../prisma/prisma.service";
import { LeaderCron } from "../common/cron-lock";
import { deleteInBatches, forEachTenantSafely } from "../common/batched-delete";

const DAY_MS = 24 * 60 * 60 * 1000;
/** B184: the live map reads the last 5 minutes; 90 days of breadcrumbs is ample for dispute lookups. */
const RETENTION_DAYS = 90;
const BATCH = 5000;

@Injectable()
export class DriverLocationPruneService {
  private readonly logger = new Logger(DriverLocationPruneService.name);

  constructor(private readonly prisma: PrismaService) {}

  @LeaderCron("30 3 * * *", "drivers.pruneLocations")
  async runPrune(): Promise<void> {
    const out = await this.prune();
    if (out.deleted > 0) this.logger.log(`Pruned ${out.deleted} DriverLocation rows`);
  }

  /** Cron loop: no ambient tenant, so every statement carries an explicit `tenantId`. */
  async prune(now: Date = new Date()): Promise<{ deleted: number }> {
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);
    const tenants = await this.prisma.tenant.findMany({ select: { id: true } });
    const deleted = await forEachTenantSafely(
      tenants,
      (tenantId) =>
        deleteInBatches(
          () =>
            this.prisma.driverLocation.findMany({
              where: { tenantId, recordedAt: { lt: cutoff } },
              select: { id: true },
              take: BATCH,
            }),
          (ids) => this.prisma.driverLocation.deleteMany({ where: { tenantId, id: { in: ids } } }),
        ),
      (err) =>
        this.logger.warn(`DriverLocation prune failed for a tenant: ${(err as Error)?.message}`),
    );
    return { deleted };
  }
}
