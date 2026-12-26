import React from "react";
import { Injectable, Logger } from "@nestjs/common";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { loadPdfLetterhead } from "../common/pdf-letterhead";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { StatementTenantInfo } from "../buyer/statement-pdf-shared";
import { buildEstimatePdfModel, type EstimatePdfSource } from "./estimate-pdf-model";
import { EstimatePdfTemplate } from "./estimate-pdf-template";

/**
 * W-2474: the estimate as a PDF, rendered from the estimate the caller already read (`EstimatesService.findOne`,
 * tenant-scoped), so the PDF prints the stored figures the screen shows. The estimate email attaches the rendered
 * bytes directly; nothing is stored.
 */
@Injectable()
export class EstimatePdfService {
  private readonly logger = new Logger(EstimatePdfService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  loadTenant(): Promise<StatementTenantInfo | null> {
    return loadPdfLetterhead(this.prisma, this.storage, this.logger);
  }

  /** Render one already-read estimate to bytes. A render failure throws; the caller decides what that means. */
  async render(
    estimate: EstimatePdfSource,
    tenant: StatementTenantInfo | null,
    now: Date,
  ): Promise<Buffer> {
    try {
      const element = React.createElement(EstimatePdfTemplate as any, {
        model: buildEstimatePdfModel(estimate, await tenantTimeZone(this.prisma)),
        tenant,
        generatedAt: now,
      });
      return await renderToBuffer(element as any);
    } catch (err) {
      this.logger.error(
        `Estimate PDF render failed for ${estimate.estimateNumber}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new Error(`Estimate PDF render failed: ${err}`);
    }
  }
}
