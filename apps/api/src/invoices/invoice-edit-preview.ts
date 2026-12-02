import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { InvoiceEditPreview } from "@routeflow/types";
import type { EntitlementsService } from "../billing/entitlements.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { DISCOUNT_SOURCE_SELECT } from "../common/discount-tax-mode";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { PrismaService } from "../prisma/prisma.service";
import { assertSalesNotLockedForEdit } from "../regulated/filing-lock";
import { correctionRoute, stockEffectOf, stockOwnerFor } from "./correction/correction-plan";
import type { UpdateInvoiceDto } from "./dto/update-invoice.dto";
import { dueDateStamps } from "./invoice-due-dates";
import { editedItemsTotals, isFigureFreeEdit, planEditedLines } from "./invoice-edit-figures";
import { loadEditCatalog } from "./invoice-edit-plan";
import { loadOverride } from "./invoice-line-override";
import { statusFromPayments } from "./invoice-status";
import { sumConfirmed } from "./payment-predicates";
import {
  guardItemsEditTaxState,
  issuedRecomputeOf,
  restampEditLines,
  tenantPreferredRate,
} from "./stored-tax-state";

/**
 * IF-2p (invoice-first PR 18): the read-only "What changes" step of an invoice edit, `POST /invoices/:id/edit-preview`.
 * Runs the save's own figure steps (`invoice-edit-figures.ts`) on plain reads: no transaction, no row lock, no writer
 * (pinned by `invoice-edit-preview.pins.spec.ts`). Advisory only: the save re-reads and re-judges everything under its
 * locks and never trusts a preview (L-400, L-301), so a payment landing in between changes the save, not the preview.
 * Who may edit is still the save's call (`invoice-edit-policy.ts`); a cut below what was paid answers 200 with the
 * credit-note route and the excess, never the save's 409.
 */
export async function previewInvoiceEdit(
  deps: { prisma: PrismaService; entitlements?: EntitlementsService },
  id: string,
  dto: UpdateInvoiceDto,
  actor: { sub?: string; role?: string | null; tenantId?: string | null } | undefined,
): Promise<InvoiceEditPreview> {
  const items = dto.items;
  if (!items?.length)
    throw new BadRequestException("Send the invoice's lines to see what the edit changes.");
  const db: any = deps.prisma.forTenant();
  const tenantId = deps.prisma.getTenantId() as string;
  const invoice = await db.invoice.findUnique({ where: { id }, include: DISCOUNT_SOURCE_SELECT });
  if (!invoice) throw new NotFoundException("Invoice not found");
  const storedRows: any[] = await db.invoiceItem.findMany({ where: { invoiceId: id } });
  const payments = await db.invoicePayment.findMany({
    where: { invoiceId: id },
    select: { amount: true, status: true },
  });
  const paid = roundMoney(sumConfirmed(payments as any));
  const totalBefore = roundMoney(Number(invoice.total ?? 0));
  const taxBefore = roundMoney(Number(invoice.taxAmount ?? 0));
  const base = {
    orderId: (invoice.orderId as string | null) ?? null,
    stockOwner: stockOwnerFor(invoice),
    statusBefore: String(invoice.status),
    totalBefore,
    taxBefore,
    paid,
  };

  // An order-linked invoice is corrected through its order: the order editor owns its figures and its stock.
  if (invoice.orderId) {
    const lines = items.map((it: any) => ({
      rowId: storedRows.some((r) => r.id === it.id) ? it.id : null,
      productId: it.productId,
      description: it.description,
      qty: Number(it.qty),
    }));
    return {
      ...base,
      ...correctionRoute({ orderId: invoice.orderId, filedPeriodKey: null, paid, newTotal: null }),
      periodKey: null,
      statusAfter: null,
      totalAfter: null,
      subtotalAfter: null,
      taxAfter: null,
      taxDifference: null,
      balanceAfter: null,
      resyncs: { commission: false, ledger: false },
      stockEffect: stockEffectOf(storedRows, lines),
    };
  }

  const customer = await db.customer.findFirst({
    where: { id: invoice.customerId },
    select: { isTaxExempt: true },
  });
  const isTaxExempt = !!customer?.isTaxExempt;
  const recompute = await issuedRecomputeOf(db, invoice, storedRows, isTaxExempt);
  const { productMap, categoryMap, unitsByProduct } = await loadEditCatalog(db, items, {
    isStaff: true,
    prisma: deps.prisma,
    entitlements: deps.entitlements,
  } as any);
  const override = await loadOverride(
    deps.prisma,
    { ...invoice, items },
    unitsByProduct,
    actor,
    "request",
    deps.entitlements,
  );
  const { matches, editLines } = await planEditedLines({
    readDb: db,
    items,
    storedRows,
    restampRate: recompute?.restampRate,
    productMap,
    categoryMap,
    unitsByProduct,
    override,
    warn: () => undefined,
  });
  const figureFree = isFigureFreeEdit(editLines, storedRows, invoice, dto);
  let figures = {
    subtotal: roundMoney(Number(invoice.subtotal ?? 0)),
    tax: taxBefore,
    total: totalBefore,
  };
  if (!figureFree) {
    // The save's tax step, then its totals (one body, invoice-edit-figures.ts).
    if (invoice.status === "DRAFT")
      guardItemsEditTaxState({
        locked: {
          invoice,
          storedRows,
          isTaxExempt,
          orderInvoiceCount: null,
          preferredRate: await tenantPreferredRate(db),
        },
        items,
        matches,
        editLines,
      });
    else restampEditLines(editLines, storedRows, recompute?.restampRate);
    const t = editedItemsTotals(
      editLines.map((l) => l.data),
      invoice,
      dto,
      isTaxExempt,
    );
    figures = { subtotal: t.subtotal, tax: t.tax, total: t.total };
  }
  const filedPeriodKey = figureFree ? null : await lockedPeriodOf(db, tenantId, id);
  const zone = await tenantTimeZone(
    { tenantConfig: db.tenantConfig, getTenantId: () => tenantId } as any,
    { tenantId },
  );
  const dueDate = dueDateStamps(dto).dueDate ?? invoice.dueDate ?? null;
  const route = correctionRoute({ orderId: null, filedPeriodKey, paid, newTotal: figures.total });
  const regulated = (r: any) => !!r?.trackedCategoryId;
  const moved = editLines.filter((l) => !l.untouched);
  const keptIds = new Set(editLines.flatMap((l) => (l.rowId ? [l.rowId] : [])));
  return {
    ...base,
    ...route,
    periodKey: filedPeriodKey,
    statusAfter: statusFromPayments(paid, figures.total, dueDate, invoice.status, zone, "NOT_PAID"),
    totalAfter: figures.total,
    subtotalAfter: figures.subtotal,
    taxAfter: figures.tax,
    taxDifference: roundMoney(figures.tax - taxBefore),
    balanceAfter: Math.max(0, roundMoney(figures.total - paid)),
    resyncs: {
      commission: route.route === "in_place" && roundMoney(figures.total - totalBefore) !== 0,
      ledger:
        route.route === "in_place" &&
        !figureFree &&
        (moved.some(
          (l) => regulated(l.data) || regulated(storedRows.find((r) => r.id === l.rowId)),
        ) ||
          storedRows.some((r) => !keptIds.has(r.id) && regulated(r))),
    },
    stockEffect: stockEffectOf(
      storedRows,
      editLines.map((l) => ({
        rowId: l.rowId,
        productId: (l.data as any).productId,
        description: (l.data as any).description,
        qty: Number((l.data as any).qty),
      })),
    ),
  };
}

/** The filed (LOCKED) period this edit would move money in, read through the save's own guard; null when none. */
async function lockedPeriodOf(
  db: any,
  tenantId: string,
  invoiceId: string,
): Promise<string | null> {
  try {
    await assertSalesNotLockedForEdit(db, { tenantId, invoiceId });
    return null;
  } catch (e) {
    const body = e instanceof ConflictException ? (e.getResponse() as any) : null;
    if (body?.code === API_ERROR_CODES.FILED_PERIOD_LOCKED) return String(body.periodKey);
    throw e;
  }
}
