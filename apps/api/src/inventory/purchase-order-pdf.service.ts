import React from "react";
import { Injectable, Logger } from "@nestjs/common";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { loadPdfLetterhead } from "../common/pdf-letterhead";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { StatementTenantInfo } from "../buyer/statement-pdf-shared";
import { InventoryService } from "./inventory.service";
import { buildPurchaseOrderPdfModel, type PoPdfSource } from "./purchase-order-pdf-model";
import { PurchaseOrderPdfTemplate } from "./purchase-order-pdf-template";

/**
 * W-1477 S3a: the purchase order as a PDF. Print stores it at `purchase-order-pdfs/{poId}/current.pdf` (overwritten on
 * every call) and returns a signed URL that downloads without a JWT, like the statement. The supplier email attaches the
 * rendered bytes directly and never reads the stored file back. The PO is read through `getPurchaseOrder`, the same
 * read the detail page shows (tenant-scoped, family names composed), so the PDF can never disagree with the screen.
 */
@Injectable()
export class PurchaseOrderPdfService {
  private readonly logger = new Logger(PurchaseOrderPdfService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly inventory: InventoryService,
  ) {}

  loadTenant(): Promise<StatementTenantInfo | null> {
    return loadPdfLetterhead(this.prisma, this.storage, this.logger);
  }

  /** Render one already-read PO to bytes. A render failure throws; the caller decides what that means. */
  async render(po: PoPdfSource, tenant: StatementTenantInfo | null, now: Date): Promise<Buffer> {
    try {
      const element = React.createElement(PurchaseOrderPdfTemplate as any, {
        model: buildPurchaseOrderPdfModel(po, await tenantTimeZone(this.prisma)),
        tenant,
        generatedAt: now,
      });
      return await renderToBuffer(element as any);
    } catch (err) {
      this.logger.error(
        `Purchase order PDF render failed for ${po.poNumber}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new Error(`Purchase order PDF render failed: ${err}`);
    }
  }

  /** The PO as a stored PDF; returns its signed download URL. Any status may be printed. */
  async generate(id: string): Promise<string> {
    const po = await this.inventory.getPurchaseOrder(id);
    const tenant = await this.loadTenant();
    const pdf = await this.render(po, tenant, new Date());
    const key = `purchase-order-pdfs/${po.id}/current.pdf`;
    await this.storage.upload(key, pdf, "application/pdf");
    return this.storage.presignedUrl(key);
  }
}
