import { Process, Processor } from "@nestjs/bull";
import { Injectable, Logger } from "@nestjs/common";
import type { Job } from "bull";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { runAtPlace } from "../../common/call-place";
import { PrismaService } from "../../prisma/prisma.service";
import { acceptsAutomatedWrites } from "../../tenant/tenant-automation";
import { TenantContextService } from "../../tenant/tenant-context.service";
import type { StageJobData } from "./stage-job";
import { StageRunner } from "./stage-runner";

/**
 * W-1437 A3: runs a queued history-import parse under the job's own tenant. Like the other tenant-pinned processors it
 * checks the workspace first: only a TRIAL or ACTIVE workspace takes the writes (SA-776 class TRANSACTIONAL,
 * `legacy-import-stage.parse` in TENANT_JOBS); a suspended, cancelled or read-only one gets none and the job fails.
 * A batch left in PARSING by a refused job is cleared by the owner's Remove once it is stale (30 minutes).
 */
@Injectable()
// the queue name is a literal so the SA-776 job pin can read it (stage-job.spec.ts pins it equal to LEGACY_IMPORT_QUEUE)
@Processor("legacy-import-stage")
export class StageProcessor {
  private readonly logger = new Logger(StageProcessor.name);

  constructor(
    private readonly runner: StageRunner,
    private readonly tenantCtx: TenantContextService,
    private readonly prisma: PrismaService,
  ) {}

  @Process("parse")
  async handle(job: Job<StageJobData>): Promise<unknown> {
    return runAtPlace("legacy-import-stage.parse", async () => {
      const { tenantId } = job.data;
      const tenant = await this.prisma.tenant.findUnique({
        where: { id: tenantId },
        select: { status: true },
      });
      if (!tenant || !acceptsAutomatedWrites(tenant.status)) {
        this.logger.warn(
          `Refusing legacy-import job ${job.id}: tenant ${tenantId} takes no writes`,
        );
        throw new Error(API_ERROR_CODES.READ_ONLY);
      }
      return this.tenantCtx.run(tenantId, () => this.runner.run(job.data));
    });
  }
}
