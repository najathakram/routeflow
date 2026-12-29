import React from "react";
import { overdueCutoff, tenantTodayDay } from "../common/calendar-date";
import { classifyInvoiceBalance } from "./invoice-balance-classify";
import { readInvoiceLayout } from "./invoice-layout";
import { howToPayApplies, howToPayRows } from "../system-config/how-to-pay";
import {
  accountBlockRows,
  readInvoiceAccountBalance,
  type InvoiceAccountBalance,
} from "../customers/invoice-account-balance";
import { invoiceLinesInOrder } from "./invoice-line-position";
import { withFamilyNames } from "./invoice-line-name";
import { paperProductTotals } from "./paper-product-totals";
import { SEND_SNAPSHOT_INCLUDE, type SendSnapshot } from "./invoice-send-snapshot";
import { writeInvoicePdfPointer } from "./invoice-pdf-pointer";
import { Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { renderToBuffer } from "@react-pdf/renderer";
import { PrismaService } from "../prisma/prisma.service";
import { StorageService } from "../storage/storage.service";
import { SystemConfigService } from "../system-config/system-config.service";
import { InvoicePdfTemplate } from "./invoice-pdf-template";
import { planPdfSections } from "./invoice-pdf-sections";
import type { InvoicePdfVariant } from "./invoice-pdf-variant";
import { resolveInvoiceVariant } from "./invoice-stage";
import { invoiceBarcodeSource, invoiceItemCode } from "./invoice-item-code";
import { invoiceDisplayCategoryTax, invoiceDisplayLines, roundMoney } from "@routeflow/pricing";
import { splitConfirmed } from "./payment-predicates";
import { FeatureConfigService } from "../billing/feature-config.service";
import { bcidFor } from "../common/barcode-bcid";
import { FALLBACK_ZONE, resolveZone } from "../common/tenant-time-zone";
import { toLineComponentViews } from "../orders/component-view";
import { readFamilyPriceMode } from "../products/family-price";
import { pdfItemDisplay, pdfSubLine } from "./invoice-pdf-item";
import {
  resolveLiveDisplayUnits,
  withItemDisplayUnits,
  withPerBaseUnit,
} from "./invoice-display-unit";
import type { AccessLimit } from "../auth/access/invoices-only";
import { EntitlementsService } from "../billing/entitlements.service";
import { orderQrUrl } from "./invoice-qr";
import { withoutOverrideStamp } from "../common/restriction-override-columns";

import bwipjs from "bwip-js";

export type { InvoicePdfVariant };

/** Storage key an invoice's rendered PDF is uploaded under — shared with
 *  `invoices.service.ts` (email-attachment build) so a caller can read back the SAME
 *  file `getOrGenerate` just rendered instead of rendering a second copy. */
export function invoicePdfStorageKey(invoiceId: string, access?: AccessLimit): string {
  const own = access ? (access === "INVOICES_ONLY" ? "-staff" : "-staff-pay") : ""; // W-3531: one file per access
  return `invoice-pdfs/${invoiceId}${own}.pdf`;
}

@Injectable()
export class InvoicePdfService {
  private readonly logger = new Logger(InvoicePdfService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
    private readonly systemConfig: SystemConfigService,
    // #2717 M3: the `mixed_packs` mode read (the order QR is gated on it); absent = off.
    @Optional() private readonly featureConfig?: FeatureConfigService,
    // SA-827: the strict `flag.units_prices_v2` read behind a DRAFT's live display unit; absent = legacy.
    @Optional() private readonly entitlements?: EntitlementsService,
  ) {}

  async getOrGenerate(
    invoiceId: string,
    opts?: {
      force?: boolean;
      variant?: InvoicePdfVariant;
      model?: SendSnapshot | null;
      /** SA-1197 C4: the send's one account read, handed in so the PDF and the email print the same object. */
      account?: InvoiceAccountBalance;
      /** W-3531: the caller's ready-made access: a print of its own, and the customer's file stays as it is. */
      access?: AccessLimit;
    },
  ): Promise<string> {
    // Always render fresh: the DRAFT/FINAL badge + watermark and the
    // "Generated <datetime>" stamp must reflect the current moment and the
    // invoice's live stage, so returning a cached copy would show a stale
    // timestamp (and possibly the wrong stage). `opts.force` is kept for API
    // compatibility; generation is now unconditional.
    return this.generateAndUpload(
      invoiceId,
      opts?.variant,
      opts?.model,
      opts?.account,
      opts?.access,
    );
  }

  async generateAndUpload(
    invoiceId: string,
    variantArg?: InvoicePdfVariant,
    model?: SendSnapshot | null,
    account?: InvoiceAccountBalance,
    access?: AccessLimit,
  ): Promise<string> {
    // SA-860: the email path hands in its ONE snapshot (taken after the send-time credits) so the PDF is rendered from the
    // same object as the email and the fingerprint; every other caller reads its own.
    const found =
      model ??
      (await this.prisma.forTenant().invoice.findUnique({
        where: { id: invoiceId },
        include: SEND_SNAPSHOT_INCLUDE,
      }));
    if (!found) throw new NotFoundException("Invoice not found");
    const unpaidView = access === "INVOICES_ONLY"; // W-3531: nothing paid and nothing owed is read or printed
    const inv = unpaidView ? { ...found, payments: [], paidAt: null } : found;

    // F3: the invoice raised at shipment is FINAL (resolveInvoiceVariant), not the pre-delivery proforma.
    const variant =
      variantArg ??
      (await resolveInvoiceVariant(
        this.featureConfig,
        (inv as { tenantId?: string | null }).tenantId,
        inv,
        inv.order,
      ));

    // Load tenant's business info (including logo + primary color) to render
    // a fully branded invoice header.
    const invTenantId = (inv as { tenantId?: string | null }).tenantId ?? null;
    type TenantInfo = {
      businessName: string | null;
      addressLine1: string | null;
      addressLine2: string | null;
      city: string | null;
      state: string | null;
      zip: string | null;
      country: string | null;
      phone: string | null;
      website: string | null;
      customerEmail: string | null;
      primaryColor: string | null;
      logoKey: string | null;
      logoDataUri?: string;
    };
    let tenantInfo: TenantInfo | null = null;
    let tenantZone = FALLBACK_ZONE; // SA-1209 D3: the "Generated" stamp prints in the tenant's zone, UTC when none
    if (invTenantId) {
      // SA-738r (R-536): the zone is read by the one reader, beside the letterhead read, never off this row
      const [cfg, resolved] = await Promise.all([
        this.prisma.tenantConfig.findUnique({
          where: { tenantId: invTenantId },
          select: {
            businessName: true,
            addressLine1: true,
            addressLine2: true,
            city: true,
            state: true,
            zip: true,
            country: true,
            phone: true,
            website: true,
            customerEmail: true,
            primaryColor: true,
            logoKey: true,
          },
        }),
        resolveZone(this.prisma, { tenantId: invTenantId }),
      ]);
      tenantZone = resolved.zone;
      if (cfg) {
        tenantInfo = { ...cfg };
        if (cfg.logoKey) {
          try {
            const buf = await this.storage.download(cfg.logoKey);
            // Best-effort mime detection from the key extension; default to png.
            const lower = cfg.logoKey.toLowerCase();
            const mime =
              lower.endsWith(".jpg") || lower.endsWith(".jpeg")
                ? "image/jpeg"
                : lower.endsWith(".svg")
                  ? "image/svg+xml"
                  : "image/png";
            tenantInfo.logoDataUri = `data:${mime};base64,${buf.toString("base64")}`;
          } catch (err) {
            this.logger.warn(
              `Failed to load tenant logo ${cfg.logoKey}: ${err instanceof Error ? err.message : err}`,
            );
          }
        }
      }
    }

    this.logger.log(`Generating PDF for invoice ${invoiceId}`);

    // SA-1031: the tenant's choice, read once per render (like hideOriginalPrice below). Absent = shown; only "true" hides.
    // Off skips every product-barcode draw here (no bwip call) and the template prints nothing for a null barcode.
    const layout = await readInvoiceLayout(this.systemConfig);
    const showBarcodes = !layout.hideBarcodes;
    // SA-1197 C4/C5/C8: the send hands in its one read; a download reads for itself (no query when the switch is off or the
    // invoice cannot carry the block). The rows are decided once here; the template prints what it is given.
    // One clock per render: the account line's own read and the Generated stamp print the same minute.
    const renderedAt = new Date();
    const accountRows = accountBlockRows(
      (access ? { show: false } : account) ??
        (await readInvoiceAccountBalance(this.prisma, inv, layout, renderedAt, tenantZone)),
      { hideBalanceDue: layout.hideBalanceDue },
    );

    // Generate barcodes for each line item. Row 510: the staff-only override stamp is stripped here, in the one
    // mapper the template model is built from (the findUnique above includes whole item rows).
    const shownLines = withFamilyNames(invoiceLinesInOrder(inv.items)); // SA-1058: a copy, `inv` is what the send hashes; the order sorts on the composed name, so a legacy variant line groups with its family
    const itemsWithBarcodes = await Promise.all(
      shownLines.map(withoutOverrideStamp).map(async (item) => {
        const barcodeText = invoiceItemCode((item as any).product);
        // SA-1031 r2: a mixed pack prints the box (this line) OR its pieces, never both.
        const source = invoiceBarcodeSource(
          (item as any).product,
          (item as { components?: { unitBarcode?: string | null }[] }).components,
          showBarcodes,
        );
        if (source === "line" && barcodeText) {
          try {
            const buf = await bwipjs.toBuffer({
              bcid: "code128",
              text: String(barcodeText),
              scale: 2,
              height: 8,
              includetext: false,
            });
            return {
              ...item,
              barcodeDataUri: "data:image/png;base64," + Buffer.from(buf).toString("base64"),
              barcodeText: String(barcodeText),
            };
          } catch {
            return item;
          }
        }
        return item;
      }),
    );
    // #2717 M3 (cases 21, 23): a composed line gains `subLines` (display only: no cents are read
    // from them, so the document totals are untouched); a plain line gains nothing, not even a key.
    const itemsWithSubLines = await Promise.all(
      itemsWithBarcodes.map(async (item) => {
        const components = (item as { components?: unknown[] }).components;
        if (!components || components.length === 0) return item;
        const views = toLineComponentViews(components as never);
        const piecesPrint =
          invoiceBarcodeSource(
            (item as any).product,
            components as { unitBarcode?: string | null }[],
            showBarcodes,
          ) === "pieces";
        const subLines = await Promise.all(
          views.map(async (v) =>
            pdfSubLine(v, piecesPrint ? await this.subLineBarcode(v) : null, piecesPrint),
          ),
        );
        return { ...item, subLines };
      }),
    );
    // W-2719: only when the business picked the invoice PDF (download, print, email and portal share this file).
    const productTotals = layout.productTotalsPlaces.includes("invoicePdf")
      ? paperProductTotals(shownLines, layout.productLines)
      : [];
    const itemsWithDisplay = await this.withDisplayLayouts(inv, itemsWithSubLines, invTenantId);
    const qrDataUri = await this.orderQr(inv as { orderId?: string | null }, invTenantId);

    // Deposit schedule (Tier 1): the dollar amount is derived from the CURRENT
    // total, never stored — same convention as invoices.service's
    // computeDepositFields. Null depositPercent means no deposit lines render.
    const depositAmount =
      inv.depositPercent != null
        ? roundMoney((Number(inv.total) * Number(inv.depositPercent)) / 100)
        : null;

    // F03/R1/B97: the customer-facing Amount Paid / Balance Due headline is
    // computed on the CONFIRMED (PAID) basis only — never a reduce over the
    // broader `inv.payments` listing above, which still carries DRAFT rows so
    // the template can list them (labeled "Pending confirmation").
    // B421: totalPaid is cash-only — a credit note or advance applied to this
    // invoice must not render as money the customer paid.
    const { cash: totalPaid, creditApplied, advanceApplied } = splitConfirmed(inv.payments);

    // F03/R9: same tenant setting the invoice detail endpoint honors
    // (invoices.service.ts's findOneOrThrow, `invoice.hideOriginalPrice`) — rides
    // the PDF payload so a customer-facing document respects it too.
    const { hideOriginalPrice } = layout;
    // Owner ruling 2026-11-04: the Per piece column's switch, read once per render. Absent = shown; only "true" hides.
    const { hidePerPiece, hideSectionSubtotals, showCategorySummary } = layout; // W-1485: the section subtotal rows
    const hideAmountPaid = unpaidView || layout.hideAmountPaid; // R6a: the Paid / Balance Due lines
    const hideBalanceDue = unpaidView || layout.hideBalanceDue;
    // W-1486: the How to pay rows print only when the switch is on AND the invoice still asks for payment (howToPayApplies).
    const howToPay =
      layout.showPaymentInstructions && howToPayApplies(inv)
        ? howToPayRows(await this.systemConfig.getRemittanceConfig())
        : [];

    // W-1485 guard: the template plans the same sections; the service only logs, once, when the totals are held back.
    const sectionPlan = planPdfSections(
      itemsWithDisplay as any[],
      (inv as { lineGrouping?: string | null }).lineGrouping,
      inv.subtotal,
    );
    if (sectionPlan && !sectionPlan.totalsPrinted) {
      this.logger.warn(
        `Invoice ${invoiceId}: section totals do not add up to the stored subtotal; the PDF prints section headings only`,
      );
    }

    // W-1470 PR-B: the badge's two facts are the server's own (the one classifier, the tenant's zone), as the detail read.
    const { balanceDue, isOverdue } = classifyInvoiceBalance(
      inv,
      overdueCutoff(renderedAt, tenantZone),
    );

    const invWithBarcodes = {
      ...inv,
      balanceDue,
      isOverdue,
      tenantDay: tenantTodayDay(tenantZone, renderedAt),
      items: itemsWithDisplay,
      ...(qrDataUri ? { qrDataUri } : {}),
      tenant: tenantInfo,
      variant,
      generatedAt: renderedAt,
      tenantZone,
      depositAmount,
      totalPaid,
      creditApplied,
      advanceApplied,
      hideOriginalPrice,
      hidePerPiece,
      hideSectionSubtotals, // W-1485 PR2c
      showCategorySummary, // W-1367 PR-3
      hideAmountPaid,
      hideBalanceDue,
      hideDueTerms: layout.hideDueTerms, // W-1486
      footerText: layout.footerText,
      ...(howToPay.length > 0 ? { howToPay } : {}),
      ...(productTotals.length > 0 ? { productTotals } : {}),
      ...(accountRows.length > 0 ? { accountRows } : {}), // SA-1197 T18: absent when nothing prints
    };

    let pdfBuffer: Buffer;
    try {
      const element = React.createElement(InvoicePdfTemplate as any, { invoice: invWithBarcodes });
      pdfBuffer = await renderToBuffer(element as any);
    } catch (err) {
      this.logger.error(
        `PDF render failed for invoice ${invoiceId}`,
        err instanceof Error ? err.stack : String(err),
      );
      throw new Error(`PDF render failed: ${err}`);
    }

    const key = invoicePdfStorageKey(invoiceId, access);
    await this.storage.upload(key, pdfBuffer, "application/pdf");

    // The key is deterministic per invoice, so write the pointer only when it changes
    // (first render, or after an invalidation nulled it). Row 502: the write never moves
    // updatedAt (the H4 edit token), so a render can't make an open edit form go stale.
    if (!access && inv.pdfUrl !== key) {
      if (invTenantId) await writeInvoicePdfPointer(this.prisma, invTenantId, invoiceId, key);
      // A tenant-less invoice cannot take the tenant-scoped write: say so, never a silent cache miss.
      else this.logger.warn(`Invoice ${invoiceId} has no tenantId: PDF pointer not written`);
    }

    this.logger.log(`Invoice PDF stored at key: ${key}`);
    return this.storage.presignedUrl(key);
  }

  /**
   * SA-827: an item whose invoice display unit is "pieces" gains `display` (the pieces / components layout from
   * `invoiceDisplayLines`). A legacy item is returned untouched, so today's props reach the template unchanged.
   * A DRAFT follows the live preference; an issued invoice reads its own snapshot. Never throws.
   */
  private async withDisplayLayouts<T extends { id: string }>(
    inv: any,
    items: T[],
    tenantId: string | null,
  ): Promise<T[]> {
    try {
      const live =
        inv.status === "DRAFT" && tenantId
          ? await resolveLiveDisplayUnits(
              this.prisma.forTenant(),
              tenantId,
              {
                customerId: inv.customerId,
                items: inv.items.map((i: any) => ({ id: i.id, productId: i.productId ?? null })),
              },
              this.entitlements,
            )
          : null;
      const unitById = new Map(
        withItemDisplayUnits(
          { status: inv.status as string, items: items as any[] },
          live,
        ).items.map((i) => [i.id as string, i.displayUnit] as const),
      );
      // SA-1029: the per-piece price of a today-layout pack line (display only; null for any other line).
      const perById = new Map(
        (await withPerBaseUnit(this.prisma.forTenant(), tenantId, items as any[])).map(
          (i) => [i.id as string, i.perBaseUnit] as const,
        ),
      );
      return await Promise.all(
        items.map(async (item: any) => {
          const displayUnit = unitById.get(item.id);
          if (!displayUnit || displayUnit.kind !== "pieces")
            return perById.get(item.id) ? { ...item, perBaseUnit: perById.get(item.id) } : item;
          const views = item.components?.length
            ? toLineComponentViews(item.components as never)
            : [];
          const lines = invoiceDisplayLines(
            {
              description: item.description,
              qty: Number(item.qty),
              boxes: item.boxes ?? null,
              pieces: item.pieces ?? null,
              unitsPerBox: item.unitsPerBox ?? null,
              unitLabel: item.unitLabel ?? null,
              unitPrice: Number(item.unitPrice),
              subtotal: Number(item.subtotal),
              categoryTax: invoiceDisplayCategoryTax(item),
            },
            views,
            displayUnit,
          );
          if (lines.layout === "today")
            return perById.get(item.id) ? { ...item, perBaseUnit: perById.get(item.id) } : item;
          const barcodes = new Map<string, string | null>();
          if (lines.layout === "components") {
            for (const v of views) barcodes.set(v.componentProductId, await this.subLineBarcode(v));
          }
          // the MSRP note names the line's word on this layout too; the template's `!item.display` guard keeps the cell empty
          return {
            ...item,
            display: pdfItemDisplay(lines, barcodes),
            ...(perById.get(item.id) ? { perBaseUnit: perById.get(item.id) } : {}),
          };
        }),
      );
    } catch (err) {
      this.logger.warn(
        `display layout failed, rendering today's layout: ${(err as Error)?.message}`,
      );
      return items;
    }
  }

  /** A sub-line's unit barcode as a PNG data URI (symbology by check digit), or null (never throws). */
  private async subLineBarcode(v: { unitBarcode: string | null; barcodeSymbology: string | null }) {
    if (!v.unitBarcode) return null;
    try {
      const buf = await bwipjs.toBuffer({
        bcid: bcidFor(v.barcodeSymbology, v.unitBarcode),
        text: v.unitBarcode,
        scale: 2,
        height: 8,
        includetext: false,
      });
      return "data:image/png;base64," + Buffer.from(buf).toString("base64");
    } catch {
      return null;
    }
  }

  /**
   * #2717 M3 (case 22): the QR of an ORDER-linked invoice, only while the tenant's `mixed_packs` mode
   * is on (a visible PDF change waits for the per-tenant flip). Null for a manual invoice, mode off,
   * an unusable WEB_URL (warns; never a localhost link) or an encoder failure.
   */
  private async orderQr(
    inv: { orderId?: string | null },
    tenantId: string | null,
  ): Promise<string | null> {
    if (!inv.orderId || !tenantId) return null;
    if ((await readFamilyPriceMode(this.featureConfig, tenantId)) !== "on") return null;
    const tenant = await this.prisma.tenant.findUnique({
      where: { id: tenantId },
      select: { slug: true },
    });
    const url = orderQrUrl(process.env.WEB_URL, tenant?.slug ?? "", inv.orderId);
    if (!url) {
      this.logger.warn("Order QR skipped: WEB_URL is unset or not an http(s) URL");
      return null;
    }
    try {
      const buf = await bwipjs.toBuffer({ bcid: "qrcode", text: url, scale: 3 });
      return "data:image/png;base64," + Buffer.from(buf).toString("base64");
    } catch (err) {
      this.logger.warn(`Order QR failed: ${err instanceof Error ? err.message : err}`);
      return null;
    }
  }
}
