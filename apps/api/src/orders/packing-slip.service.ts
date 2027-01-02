/**
 * Packing slips (#3168): ONE pdf, a page per carrier order, through the same render/upload/signed-URL
 * pipeline as the invoice PDF (invoice-pdf.service.ts). Orders are read through `prisma.forTenant()`, so
 * a foreign id is "not found" like a missing one. Non-carrier and cancelled orders are skipped with an
 * outcome; nothing is stored when no order is includable.
 *
 * IF-6a: `invoiceIds` print a slip from an invoice's OWN lines (packLinesFor). A foreign or missing
 * invoice is a 404 before anything renders or is stored. Every order prints by default; a tenant narrows it to SHIP-only with the key
 * `orders.packingSlipAllPaths`. Read-only under any shape: no order, stock, shipment or payment write.
 */
import { randomUUID } from "crypto";
import React from "react";
import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import type { BatchShipOutcome } from "./order-batch-ship";
import { PolicyService } from "../policy/policy.service";
import { policyEntry } from "../policy/policy-registry";
import {
  buildSlipPages,
  classifyForSlip,
  classifyInvoiceForSlip,
  PACKING_SLIP_INVOICE_LINE_SELECT,
  PACKING_SLIP_LINE_SELECT,
  PACKING_SLIP_ORDERED_SELECT,
  type PackingSlipDocument,
  type PackingSlipInvoiceLike,
  type PackingSlipOrderLike,
  type PackingSlipSeller,
} from "./packing-slip-data";
import { PackingSlipPdfTemplate } from "./packing-slip-pdf-template";
import { ORDER_LINE_ORDER_BY } from "./line-position";
import { ownNotes } from "../invoices/invoice-moved-from";
import { readInvoiceLayout } from "../invoices/invoice-layout";
import { SystemConfigService } from "../system-config/system-config.service";

export interface PackingSlipsOut {
  url: string | null;
  included: string[];
  skipped: { orderId: string; outcome: BatchShipOutcome }[];
}

@Injectable()
export class PackingSlipService {
  private readonly logger = new Logger(PackingSlipService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    // Absent (a narrow test module) reads as the key's default, every order.
    @Optional() private readonly policies?: PolicyService,
    // Absent reads as the default: no paper prints "Total by product".
    @Optional() private readonly systemConfig?: SystemConfigService,
  ) {}

  private async allPaths(): Promise<boolean> {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) return false;
    if (!this.policies) return policyEntry("orders.packingSlipAllPaths")?.default === "all_paths";
    const mode = await this.policies.resolve(tenantId, "orders.packingSlipAllPaths", {});
    return mode === "all_paths";
  }

  async generate(orderIds: string[] = [], invoiceIds: string[] = []): Promise<PackingSlipsOut> {
    const ids = [...new Set(orderIds)];
    const invIds = [...new Set(invoiceIds)];
    if (ids.length === 0 && invIds.length === 0)
      throw new BadRequestException("Choose at least one order or invoice");
    const invoices = await this.readInvoices(invIds);
    const allPaths = await this.allPaths();
    const rows = (ids.length === 0
      ? []
      : await this.prisma.forTenant().order.findMany({
          where: { id: { in: ids } },
          select: {
            id: true,
            customerId: true,
            orderNumber: true,
            status: true,
            fulfillPath: true,
            shippingCarrier: true,
            shippingTrackingNumber: true,
            notes: true,
            invoices: { where: { status: { not: InvoiceStatus.VOID } }, select: { shipTo: true } }, // W-3703
            customer: {
              select: {
                businessName: true,
                contactName: true,
                addresses: {
                  select: {
                    line1: true,
                    line2: true,
                    city: true,
                    state: true,
                    zip: true,
                    isDefault: true,
                    addressType: true,
                  },
                  orderBy: { isDefault: "desc" },
                },
              },
            },
            lineItems: {
              // SA-1067 C3: the order the lines were scanned in (position), then when they were added; legacy rows with no
              // position sort last (Postgres puts NULLs last on ASC). Lines made in one write share a createdAt, so
              // createdAt alone left their order to chance.
              orderBy: ORDER_LINE_ORDER_BY,
              select: PACKING_SLIP_LINE_SELECT,
            },
          },
        })
    ).map(({ lineItems, ...o }) => ({
      ...o,
      items: lineItems,
    })) as unknown as PackingSlipOrderLike[];

    const byId = new Map(rows.map((r) => [r.id, r]));
    const include: PackingSlipDocument[] = [];
    const skipped: PackingSlipsOut["skipped"] = [];
    for (const id of ids) {
      const o = byId.get(id);
      if (!o) {
        skipped.push({ orderId: id, outcome: "NOT_FOUND" });
        continue;
      }
      const why = classifyForSlip(o, { allPaths });
      if (why) skipped.push({ orderId: id, outcome: why });
      else include.push({ kind: "order", order: o });
    }
    for (const inv of invoices) {
      const why = classifyInvoiceForSlip(inv, { allPaths });
      if (why) skipped.push({ orderId: inv.id, outcome: why });
      else include.push({ kind: "invoice", invoice: inv });
    }
    if (include.length === 0) return { url: null, included: [], skipped };

    const tenantId = this.prisma.getTenantId();
    const cfg = tenantId
      ? ((await this.prisma.tenantConfig.findUnique({
          where: { tenantId },
          select: {
            businessName: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            zip: true,
            phone: true,
          },
        })) as PackingSlipSeller | null)
      : null;

    // W-2719: the list is an extra; a failed settings read leaves it off and the slip still prints
    let totals: Parameters<typeof buildSlipPages>[2];
    try {
      const layout = this.systemConfig && (await readInvoiceLayout(this.systemConfig));
      const productTotals = layout?.productTotalsPlaces.includes("packingSlip");
      totals = { productTotals, productLines: layout?.productLines };
    } catch (err) {
      this.logger.warn(`Packing slip prints without "Total by product": ${String(err)}`);
    }
    // W-3737: absent policies read as the default, no notes
    const notesMode =
      tenantId &&
      this.policies &&
      (await this.policies.resolve(tenantId, "orders.packingSlipNotes", {}));
    const notes = notesMode === "show";
    const noted = include.map((d) => (d.kind === "order" ? d.order : d.invoice.order));
    await ownNotes(this.prisma.forTenant(), ...noted.filter(Boolean));
    const pages = buildSlipPages(include, cfg ?? {}, { ...totals, notes });
    let pdf: Buffer;
    try {
      pdf = await renderToBuffer(
        React.createElement(PackingSlipPdfTemplate as any, { pages }) as any,
      );
    } catch (err) {
      this.logger.error(`Packing slip render failed: ${err instanceof Error ? err.stack : err}`);
      throw new Error("Packing slip render failed");
    }
    // The key embeds the tenant id (uploads.controller enforces it on read): never write one without it.
    if (!tenantId) throw new Error("Packing slip storage requires a tenant id");
    const key = `packing-slips/${tenantId}/${randomUUID()}.pdf`;
    await this.storage.upload(key, pdf, "application/pdf");
    return {
      url: await this.storage.presignedUrl(key),
      included: include.map((d) => (d.kind === "order" ? d.order.id : d.invoice.id)),
      skipped,
    };
  }

  /** The invoices, in request order, through the tenant client. Any id not found (another tenant's) is a 404. */
  private async readInvoices(ids: string[]): Promise<PackingSlipInvoiceLike[]> {
    if (ids.length === 0) return [];
    const rows = (await this.prisma.forTenant().invoice.findMany({
      where: { id: { in: ids } },
      select: {
        id: true,
        invoiceNumber: true,
        status: true,
        shippingCarrier: true,
        shippingTrackingNumber: true,
        shipTo: true,
        order: {
          select: { id: true, customerId: true, fulfillPath: true, status: true, notes: true },
        },
        customer: {
          select: {
            businessName: true,
            contactName: true,
            addresses: {
              select: {
                line1: true,
                line2: true,
                city: true,
                state: true,
                zip: true,
                isDefault: true,
                addressType: true,
              },
              orderBy: { isDefault: "desc" },
            },
          },
        },
        items: {
          orderBy: ORDER_LINE_ORDER_BY,
          select: {
            ...PACKING_SLIP_INVOICE_LINE_SELECT,
            orderItem: { select: PACKING_SLIP_ORDERED_SELECT },
          },
        },
      },
    })) as unknown as PackingSlipInvoiceLike[];
    const byId = new Map(rows.map((r) => [r.id, r]));
    return ids.map((id) => {
      const r = byId.get(id);
      if (!r) throw new NotFoundException("Invoice not found");
      return r;
    });
  }
}
