import { BadRequestException, Injectable, OnModuleInit, Optional } from "@nestjs/common";
import { roundMoney } from "@routeflow/pricing";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { mayEditIssuedInvoice } from "../issued-edit-permission";
import type { UpdateOrderItemsDto } from "../../orders/dto/update-order-items.dto";
import { shouldSkipInPlaceResync } from "../../orders/merge-idempotency";
import { OrdersService } from "../../orders/orders.service";
import { PrismaService } from "../../prisma/prisma.service";
import type { ShippedLineAnswer, UpdateInvoiceDto } from "../dto/update-invoice.dto";
import { invoiceEditDecision } from "../invoice-edit-policy";
import { isSaleEdit, type InvoiceLedConfig } from "../invoice-led";
import { InvoicesService } from "../invoices.service";
import {
  assertInvoiceCurrent,
  assertModeUnderLock,
  invoiceEditRefusal,
} from "../locked-invoice-edit";
import { loadResyncInputs } from "../resync-plan";
import { liveInvoicesOfSale, saleHasSiblings } from "./sale-invoice-links";
import { assertNoWrittenOffSibling, isEditableSaleGroup, siblingTokens } from "./sibling-group";
import type { SaleEditPort } from "./sale-revision";

/**
 * IF-1S PR 3 (decision 2026-12-01, "PR 3 — translator"): an admin's line edit of an invoice-led sale's one live invoice,
 * sent through PATCH /invoices/:id, becomes ONE order edit (`updateOrderItems`). Stock is the order engine's delta from the
 * held lines under the Order lock, so a repeat of the same edit computes zero; the invoice is restated in that same
 * transaction, its token checked there under the invoice lock (`SaleRevision`).
 *
 * This file holds no transaction, takes no row lock and never names the Order lock (order-lock-callers.guard.spec.ts):
 * its reads are plain and unlocked, and the engine re-judges everything under its own locks. With the switch off it
 * answers `null` and the save gets today's 409 ORDER_LINKED.
 */

const EPS = 0.0005;
const num = (v: unknown) => Number(v ?? 0);
const money = (v: unknown) => roundMoney(num(v));

type StoredRow = {
  id: string;
  orderItemId?: string | null;
  productId?: string | null;
  qty?: unknown;
  unitPrice?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  discount?: unknown;
  taxRate?: unknown;
  promoFreeUnits?: number | null;
  unitLabel?: string | null;
  description?: string | null;
};
type SaleLine = { id: string; productId?: string | null; qty?: unknown; deliveredQty?: unknown };
type EditItem = NonNullable<UpdateInvoiceDto["items"]>[number];
type Entry = Partial<UpdateOrderItemsDto["items"][number]> & Record<string, unknown>;

const lineRefused = (message: string) => new BadRequestException(message);

/** A figure the order line cannot carry (line discount, tax rate, free units, unit, wording) must be unchanged. */
function assertCarriable(it: EditItem, row: StoredRow | null): void {
  const text = (v: string | null | undefined) => (v ?? "").trim();
  const changed: string[] = [];
  if (it.discount != null && money(it.discount) !== money(row?.discount)) changed.push("discount");
  if (it.taxRate != null && row && num(it.taxRate) !== num(row.taxRate)) changed.push("tax rate");
  if (it.promoFreeUnits != null && num(it.promoFreeUnits) !== num(row?.promoFreeUnits))
    changed.push("free units");
  if (it.unitLabel !== undefined && text(it.unitLabel) !== text(row?.unitLabel))
    changed.push("unit");
  if (row && it.description != null && text(it.description) !== text(row.description))
    changed.push("description");
  if (changed.length > 0)
    throw lineRefused(
      `On this sale a line's ${changed.join(", ")} can't change from the invoice. Change the quantity or the price.`,
    );
}

const figures = (it: EditItem): Entry => ({
  qty: num(it.qty),
  unitPrice: money(it.unitPrice),
  ...(it.boxes != null ? { boxes: it.boxes } : {}),
  ...(it.pieces != null ? { pieces: it.pieces } : {}),
});

function added(it: EditItem): Entry {
  if (!it.productId) throw lineRefused("A line added to a sale needs a product.");
  assertCarriable(it, null);
  return { productId: it.productId, ...figures(it) };
}

/** The one test of "a shipped line" (a delivered figure on record): the removal below and the void sale (IF-1S.5) both ask it. */
export const isShippedLine = (line: Pick<SaleLine, "deliveredQty">) => num(line.deliveredQty) > EPS;

/** A removed sale line. Shipped: KEPT keeps it live at 0 (no stock row), CAME_BACK zeroes its delivered figure; no answer, no mark (409). */
function removed(line: SaleLine, answers: ReadonlyMap<string, ShippedLineAnswer>): Entry {
  const entry: Entry = { id: line.id, action: "CANCEL" };
  if (isShippedLine(line)) {
    const answer = answers.get(line.id);
    if (answer === "KEPT") entry.billOnly = true;
    else if (answer === "CAME_BACK") entry.deliveredTo = 0;
  }
  return entry;
}

/**
 * A changed sale line. On a shipped line (a delivered figure on record) the mark says what the change does to the goods:
 *  - above the delivered figure: more left than recorded, so the delivered figure follows (`correctDelivered`);
 *  - a cut: KEPT bills less and moves nothing (`billOnly`), CAME_BACK returns the pieces (`correctDelivered`), no answer
 *    is no mark, which the engine refuses with today's 409;
 *  - anything else (a price, or a raise back within what left): it bills only.
 */
function changedLine(
  it: EditItem,
  row: StoredRow,
  line: SaleLine,
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): Entry {
  const entry: Entry = { id: line.id, ...figures(it) };
  const delivered = num(line.deliveredQty);
  if (delivered <= EPS) return entry;
  const next = num(it.qty);
  if (next > delivered + EPS) entry.correctDelivered = true;
  else if (next < num(row.qty) - EPS) {
    const answer = answers.get(line.id);
    if (answer === "KEPT") entry.billOnly = true;
    else if (answer === "CAME_BACK") entry.correctDelivered = true;
  } else entry.billOnly = true;
  return entry;
}

const sameFigures = (it: EditItem, row: StoredRow) =>
  Math.abs(num(it.qty) - num(row.qty)) <= EPS &&
  money(it.unitPrice) === money(row.unitPrice) &&
  (it.boxes == null || it.boxes === row.boxes) &&
  (it.pieces == null || it.pieces === row.pieces);

/**
 * The pure translation: the invoice's stored rows and the PATCH lines become the order entries, keyed by the sale's line
 * (`orderItemId`). A line not on the sale (a fee row) must be unchanged; a stored sale line the payload leaves out is a
 * removal; a product change on a line is that line's removal plus a new line.
 */
export function toOrderEdit(
  stored: readonly StoredRow[],
  lines: readonly SaleLine[],
  items: readonly EditItem[],
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): Entry[] {
  const rowById = new Map(stored.map((r) => [r.id, r]));
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const lineOfRow = (r: StoredRow) => (r.orderItemId ? lineById.get(r.orderItemId) : undefined);
  const seen = new Set<string>();
  const entries: Entry[] = [];
  for (const it of items) {
    if (!it.id) {
      entries.push(added(it));
      continue;
    }
    const row = rowById.get(it.id);
    if (!row) throw lineRefused("A line on this save is not on the invoice. Reload the invoice.");
    seen.add(row.id);
    const line = lineOfRow(row);
    if (!line) {
      if (!sameFigures(it, row))
        throw lineRefused("This line is not part of the sale and can't change here.");
      continue;
    }
    assertCarriable(it, row);
    if (it.productId && it.productId !== row.productId) {
      entries.push(removed(line, answers), added(it));
      continue;
    }
    if (!sameFigures(it, row)) entries.push(changedLine(it, row, line, answers));
  }
  for (const row of stored) {
    const line = seen.has(row.id) ? undefined : lineOfRow(row);
    if (line) entries.push(removed(line, answers));
  }
  return entries;
}

/** A header figure that rides with line changes must equal the stored one: header edits are the amended IF-2's. */
export function headerChanges(inv: Record<string, any>, dto: UpdateInvoiceDto): string[] {
  const d = dto as Record<string, any>;
  const out: string[] = [];
  for (const k of ["discount", "shippingFee"])
    if (d[k] != null && money(d[k]) !== money(inv[k])) out.push(k);
  if (d.depositPercent !== undefined && num(d.depositPercent) !== num(inv.depositPercent))
    out.push("depositPercent");
  const day = (v: unknown) => (v ? new Date(v as string).toISOString().slice(0, 10) : null);
  for (const k of ["issueDate", "dueDate", "depositDueDate"])
    if (d[k] !== undefined && day(d[k]) !== day(inv[k])) out.push(k);
  const text = (v: string | null | undefined) => (v ?? "").trim();
  for (const k of ["notes", "terms", "paymentTermsLabel", "referenceNumber", "subject"])
    if (d[k] !== undefined && text(d[k]) !== text(inv[k])) out.push(k);
  if (d.customerId !== undefined && d.customerId !== inv.customerId) out.push("customerId");
  return out;
}

export interface SaleEditDeps {
  prisma: Pick<PrismaService, "forTenant" | "getTenantId">;
  featureConfig: InvoiceLedConfig;
  orders: Pick<OrdersService, "updateOrderItems">;
  invoices: Pick<InvoicesService, "findOne">;
}

/** `null`: not a sale correction (no order, no lines, switch off, or nothing on the lines changed): today's answer. */
export async function translateInvoiceEdit(
  deps: SaleEditDeps,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
): Promise<unknown> {
  if (!dto.items) return null; // header-only
  const tenantId = deps.prisma.getTenantId();
  // order-less, a draft, or the switch off: today's answer (409 ORDER_LINKED for an issued sale invoice)
  if (!(await isSaleEdit(deps.featureConfig, tenantId, inv))) return null;
  const orderId: string = inv.orderId;
  // VOID, WRITTEN_OFF and NOT_ADMIN refuse as today; ORDER_LINKED does not. B1593 (R3): status, PAID, FILED and
  // ZERO_TOTAL are judged at the write seam under the lock (`SaleRevision.assertEditable`), never on this read.
  const decision = invoiceEditDecision(
    {
      admin: await mayEditIssuedInvoice(deps.prisma, actor, tenantId), // IF-2c: the one who-may-edit answer
      status: String(inv.status),
      orderId,
      orderNumber: inv.order?.orderNumber ?? null,
      saleEdit: true,
    },
    { money: false },
  );
  if (decision.blocked) throw invoiceEditRefusal(decision.blocked);
  assertModeUnderLock(inv, "ISSUED", dto.expectedUpdatedAt); // no token: 409 INVOICE_STALE before any write
  assertInvoiceCurrent(inv, dto.expectedUpdatedAt); // early answer; the engine re-checks it under the invoice lock
  const header = headerChanges(inv, dto);
  if (header.length > 0)
    throw lineRefused(
      "Save the line changes on their own. Change the invoice's other details in a separate save.",
    );

  const db = deps.prisma.forTenant();
  const live = await liveInvoicesOfSale(db, orderId);
  if (!isEditableSaleGroup(live)) throw saleHasSiblings(orderId); // IF-1S PR 8: only one sibling group is one sale
  assertNoWrittenOffSibling(live); // plan-w1504: a written-off sibling closes the whole sale
  // The restatement bills the whole sale: an invoice that bills only part of it cannot be its editor.
  const plan = await loadResyncInputs(db, orderId);
  if (!plan || shouldSkipInPlaceResync(plan.order.lineItems))
    throw invoiceEditRefusal({
      reason: "PART_OF_ORDER",
      orderId,
      orderNumber: inv.order?.orderNumber ?? null,
    });

  const lines: SaleLine[] = await db.orderItem.findMany({
    where: { orderId },
    select: { id: true, productId: true, qty: true, deliveredQty: true },
  });
  const answers = new Map((dto.shippedLines ?? []).map((a) => [a.orderItemId, a.answer]));
  const stored: StoredRow[] = await db.invoiceItem.findMany({ where: { invoiceId: inv.id } });
  const items = toOrderEdit(stored, lines, dto.items, answers);
  if (items.length === 0) return null; // nothing on the lines changed: today's answer
  await deps.orders.updateOrderItems(
    orderId,
    { replaceAll: false, items } as unknown as UpdateOrderItemsDto,
    actor,
    {
      sale: {
        invoiceId: inv.id,
        expectedUpdatedAt: dto.expectedUpdatedAt!,
        reason: dto.revisionReason?.trim() || null,
        siblings: siblingTokens(live, inv.id), // IF-1S PR 8: every sibling is restated and token-checked
      },
    },
  );
  return deps.invoices.findOne(inv.id, actor);
}

/** The OrdersModule provider: it attaches itself to InvoicesService (which cannot import OrdersService: no module cycle). */
@Injectable()
export class InvoiceSaleEditor implements OnModuleInit, SaleEditPort {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoices: InvoicesService,
    private readonly orders: OrdersService,
    @Optional() private readonly featureConfig?: FeatureConfigService,
  ) {}

  onModuleInit(): void {
    this.invoices.attachSaleEditor(this);
  }

  edit(inv: Record<string, any>, dto: UpdateInvoiceDto, actor?: JwtPayload): Promise<unknown> {
    const { prisma, featureConfig, orders, invoices } = this;
    return translateInvoiceEdit({ prisma, featureConfig, orders, invoices }, inv, dto, actor);
  }
}
