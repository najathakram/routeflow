import {
  BadRequestException,
  HttpException,
  Injectable,
  OnModuleInit,
  Optional,
} from "@nestjs/common"; // discount-source: exempt (maps an already-loaded invoice line to an order edit; reads no mode)
import { roundMoney } from "@routeflow/pricing";
import type {
  ExcessHold,
  OrderEditInvoiceOutOfStep,
  ShippedCut,
  PaidCutChoice,
} from "@routeflow/types";
import type { JwtPayload } from "../../auth/jwt-payload.interface";
import { priceEditAllowedFor } from "../../auth/permissions/price-edit";
import { FeatureConfigService } from "../../billing/feature-config.service";
import { mayEditIssuedInvoice, mayEditSaleOnInvoice } from "../issued-edit-permission";
import type { UpdateOrderItemsDto } from "../../orders/dto/update-order-items.dto";
import { heldWithCounts } from "../../orders/old-delivered-count";
import { keptLooseSplit, requestsUnit } from "../../orders/unit-line-build";
import { OrdersService } from "../../orders/orders.service";
import { PrismaService } from "../../prisma/prisma.service";
import type { ShippedLineAnswer, UpdateInvoiceDto } from "../dto/update-invoice.dto";
import { invoiceEditDecision } from "../invoice-edit-policy";
import { isSaleEdit, type InvoiceLedConfig } from "../invoice-led";
import { InvoicesService } from "../invoices.service";
import { LINE_NAME_PRODUCT_SELECT, type LooseLineProduct } from "../invoice-line-name";
import { isNsfLine, type InvoiceItemSystemKind } from "../nsf-line";
import {
  assertInvoiceCurrent,
  assertModeUnderLock,
  invoiceEditRefusal,
} from "../locked-invoice-edit";
import { headerOnlyPart } from "../invoice-send-state";
import { sentPieces, uncarriedFigures } from "../order-carriable";
import { groupOrderLinesForInvoicing } from "../invoice-line-groups";
import { stripHtml } from "../../common/transforms/strip-html.transform";
import { assertSaleLinesNotReturnedCheck } from "../nsf-line-tax-guard";
import { loadResyncInputs, planResyncPairs } from "../resync-plan";
import { assertMirrorTokens, mirrorDoorOpen } from "./mirror-door";
import { loadUnitChanges, type UnitChanges } from "./line-unit-change";
import { billsWholeOrder, liveInvoicesOfSale, saleHasSiblings } from "./sale-invoice-links";
import { underSaleLock } from "./saved-draft-lock";
import { isEditableSaleGroup, siblingTokens } from "./sibling-group";
import { typedFiguresOf, type TypedFigures, type TypedLines } from "./typed-figures";
import {
  SaleEditDryRun,
  type SaleEditDryRunFigures,
  type SaleEditPort,
  type SaleHeader,
  type SaleRevisionInput,
} from "./sale-revision";
import {
  refusedWords,
  regulatedMonthWords,
  saleHeaderOf,
  saveSaleHeader,
  storedFigures,
  type SaleHeaderPrisma,
} from "./sale-header-edit";
import { API_ERROR_CODES } from "../../common/api-error-codes";
import { assertSalesNotLockedForEdit } from "../../regulated/filing-lock";
import { assertPriceEditAllowed, takesReason } from "../../orders/staff-override";

/**
 * IF-1S PR 3 (decision 2026-12-01, "PR 3 — translator"): an admin's line edit of an invoice-led sale's one live invoice,
 * sent through PATCH /invoices/:id, becomes ONE order edit (`updateOrderItems`). Stock is the order engine's delta from the
 * held lines under the Order lock, so a repeat of the same edit computes zero; the invoice is restated in that same
 * transaction, its token checked there under the invoice lock (`SaleRevision`).
 *
 * This file holds no transaction, takes no row lock and never names the Order lock (order-lock-callers.guard.spec.ts):
 * its reads are plain and unlocked, and the engine re-judges everything under its own locks. With the switch off it
 * answers `null` and the save gets today's 409 ORDER_LINKED, unless `mayEditSaleOnInvoice` lets the person in (`isSaleEdit`).
 */

const EPS = 0.0005;
const num = (v: unknown) => Number(v ?? 0);
const money = (v: unknown) => roundMoney(num(v));
const text = (v: string | null | undefined) => (v ?? "").trim();

type StoredRow = {
  id: string;
  orderItemId?: string | null;
  productId?: string | null;
  qty?: unknown;
  unitPrice?: unknown;
  boxes?: number | null;
  pieces?: number | null;
  discount?: unknown;
  lineDiscount?: unknown;
  taxRate?: unknown;
  promoFreeUnits?: number | null;
  unitLabel?: string | null;
  unitsPerBox?: number | null;
  description?: string | null;
  notes?: string | null;
  systemKind?: InvoiceItemSystemKind | null;
  overrideReason?: string | null;
  priceType?: string | null;
  product?: LooseLineProduct | null;
};
type SaleLine = {
  id: string;
  productId?: string | null;
  qty?: unknown;
  deliveredQty?: unknown;
  /** W-2598: no count on record, so `deliveredQty` is the billed quantity (`withDeliveredCounts`). */
  countFromInvoice?: true;
  unitLabel?: string | null;
  notes?: string | null;
};
type EditItem = NonNullable<UpdateInvoiceDto["items"]>[number];
type OrderEntry = Omit<Partial<UpdateOrderItemsDto["items"][number]>, "notes">;
type Entry = OrderEntry & { notes?: string | null } & Record<string, unknown>;

const lineRefused = (message: string, code: string = API_ERROR_CODES.INVOICE_SALE_LINE_REFUSED) =>
  new BadRequestException({ code, message });

/**
 * W-2580: a line sent by its own unit name counts that unit; pieces, a split or part of a unit beside it is a guess.
 * W-2871: a count of 0 is only the row's own "0 Cases + 8 pcs", sent back.
 */
const isUnclearUnit = (it: EditItem, row: StoredRow | null) =>
  requestsUnit(it) &&
  (!Number.isInteger(num(it.qty)) ||
    (num(it.qty) <= 0 && !keptLooseSplit(it, row)) ||
    num(it.boxes) > 0 ||
    num(it.pieces) > 0);

/** W-3164: a stored line of the sale takes a discount typed on its invoice; a fee, a new line and another product don't. */
const takesDiscount = (it: EditItem, row: StoredRow | null) =>
  !!row?.orderItemId && (!it.productId || it.productId === row.productId);
const uncarried = (it: EditItem, row: StoredRow | null) =>
  uncarriedFigures(it, row).filter((f) => f !== "discount" || !takesDiscount(it, row));

/**
 * W-3164: the stored lines given new words, and the save without them: words alone never go through the order edit, which
 * would tax the sale again. Anything left in `items` keeps its answer (no text, the returned-check fee, a line that is
 * replaced by another product or goes back to its plain pack).
 */
function wordingOf(stored: readonly StoredRow[], items: readonly EditItem[]) {
  const texts = new Map<string, string>();
  const rest = items.map((it) => {
    const row = stored.find((r) => r.id === it.id);
    if (!row || !takesDiscount(it, row) || !uncarriedFigures(it, row).includes("description"))
      return it;
    // a charge's is cleaned and limited as its name on the order is (`added`)
    const description = row.productId
      ? text(it.description)
      : stripHtml(text(it.description)).trim();
    const plainPack = !!text(row.unitLabel) && it.unitLabel !== undefined && !text(it.unitLabel);
    const tooLong = !row.productId && description.length > 256;
    if (!description || tooLong || plainPack || isNsfLine({ ...row, description })) return it;
    texts.set(row.id, description);
    return { ...it, description: undefined } as unknown as EditItem;
  });
  return { texts, rest };
}

/** A figure the order line cannot carry (tax rate, free units, unit, wording) must be unchanged. */
function assertCarriable(it: EditItem, row: StoredRow | null, newUnit = false): void {
  // the list itself: invoices/order-carriable.ts (shared with the recurring sale shape). W-3149: a product NEW to the
  // sale may be sold by a unit, and the order engine judges its count, split and name. W-3151: so may a stored line
  // whose unit or product this save changes (`newUnit`).
  const changed = uncarried(it, row).filter(
    (f) => f !== "unit" || (!newUnit && (row || !it.productId)),
  );
  if (changed.length > 0)
    throw lineRefused(
      `On this sale this line's ${changed.join(", ")} can't change ${changed.includes("discount") ? "in this save" : "from the invoice"}. Change the quantity or the price.`,
    );
  if (row ? isUnclearUnit(it, row) : requestsUnit(it) && !(num(it.qty) > 0))
    throw lineRefused(
      `A line sold by the ${it.unitLabel} takes a whole number of ${it.unitLabel} units, with no boxes or pieces.`,
    );
}

/**
 * A line sent by its unit name goes to the order engine the same way: the name and the count, never a split. W-2581: the
 * typed reason goes with a new price only (beside an unchanged one the stored reason and its author stay).
 */
/** W-2854: a reason that differs from the stored one, on a row that may carry one. */
const reasonChanged = (it: EditItem, row: StoredRow) =>
  it.overrideReason !== undefined &&
  takesReason(row) &&
  text(it.overrideReason) !== text(row.overrideReason);

const figures = (it: EditItem, row?: StoredRow): Entry => ({
  qty: num(it.qty),
  unitPrice: money(it.unitPrice),
  // a reason travels with a new price; on a held price it travels only when it changed (W-2854)
  ...((text(it.overrideReason) && money(it.unitPrice) !== money(row?.unitPrice)) ||
  (row && reasonChanged(it, row))
    ? { overrideReason: text(it.overrideReason) }
    : {}),
  ...(requestsUnit(it) ? { unitLabel: it.unitLabel } : {}),
  // a stored unit line sends no split; a new one sends what came, so the engine can refuse it
  ...(requestsUnit(it) && row
    ? // W-2871: "0 Cases + 8 pcs" has no count to name: the order gets its own split back, as its page sends it (W-2841)
      num(it.qty) === 0
      ? { qty: undefined, boxes: row.boxes ?? 0, pieces: row.pieces ?? 0 }
      : {}
    : {
        ...(it.boxes != null ? { boxes: it.boxes } : {}),
        ...(it.pieces != null ? { pieces: it.pieces } : {}),
      }),
});

/** W-2653: an added line with no product is a charge: the order's own unlisted line, by New invoice's rule. */
function added(it: EditItem): Entry {
  assertCarriable(it, null);
  const notes = text(it.notes) || undefined;
  if (it.productId) return { productId: it.productId, ...figures(it), notes };
  // cleaned and limited as New invoice's line name is (`OrderItemDto.name`)
  const name = stripHtml(text(it.description)).trim();
  const qty = num(it.qty);
  const unitPrice = money(it.unitPrice);
  // the order engine would drop a nameless or empty entry without a word
  if (!name || !(unitPrice > 0))
    throw lineRefused("Enter a name and a price for this charge, or remove it.");
  if (!Number.isInteger(qty) || qty < 1)
    throw lineRefused("The quantity of a charge must be a whole number, 1 or more.");
  if (name.length > 256) throw lineRefused("A charge name can be 256 characters at most.");
  assertSaleLinesNotReturnedCheck([{ name }]);
  return { name, qty, unitPrice, notes };
}

/**
 * W-2653: on a split sale a charge goes where the resync puts a new line with no category, and only the invoice that is
 * open may take it. A draft is rebuilt by category, so a charge needs a draft that bills uncategorised lines.
 */
async function assertChargeLandsHere(
  db: any,
  orderId: string,
  invoiceId: string,
  mirror: boolean,
  /** Order lines this same save takes off: the charge is placed among the lines that stay. */
  removed: ReadonlySet<string>,
): Promise<void> {
  const plan = await loadResyncInputs(db, orderId);
  if (!plan) return; // the engine refuses an unclean sale itself
  const kept = plan.order.lineItems.filter((li: any) => !removed.has(li.id));
  if (mirror) {
    const lines = kept.map((li: any) => ({ li, remainingQty: 1 }));
    const groups = await groupOrderLinesForInvoicing(lines, db, () => undefined);
    if (!groups.some((g) => g.trackedCategoryId === null))
      throw lineRefused("A charge can't go on this draft. Add it after the goods are delivered.");
  }
  const billedBy = new Map<string, string>(
    plan.pairs.flatMap((p) => p.lines.map((l) => [l.id, p.draft.id] as const)),
  );
  const charge = { id: "" };
  const to = planResyncPairs(
    plan.pairs.map((p) => p.draft),
    [...kept, charge],
    billedBy,
  ).find((p) => p.lines.includes(charge))!.draft;
  if (to.id !== invoiceId) throw lineRefused(`Add this charge on invoice ${to.invoiceNumber}.`);
}

/**
 * W-2581: the line's own note, when this save changes it (left out: emptied, as on every invoice edit) or when only the
 * invoice line holds it, since the restatement copies every note from the order line.
 */
function noteEdit(it: EditItem, row: StoredRow, line: SaleLine): Entry | null {
  const note = text(it.notes);
  if (note === text(row.notes) && (!note || note === text(line.notes))) return null;
  return { notes: note || null };
}

/**
 * The ONE rule for "this change to a shipped line needs the office's answer": a delivered figure is on record, the new
 * quantity is not above what left (above it the delivered figure follows instead), and it is below the billed quantity.
 * `changedLine`, `removed` and the preview's `shippedCutsOf` all ask this, so the preview can never list a cut the save
 * does not ask about.
 */
function needsShippedAnswer(delivered: number, before: number, after: number): boolean {
  return delivered > EPS && after <= delivered + EPS && after < before - EPS;
}

/** "A shipped line" (a delivered figure on record) is a whole-line take-off that needs an answer: the removal below and the void sale (IF-1S.5) both ask it. */
export const isShippedLine = (line: Pick<SaleLine, "productId" | "deliveredQty">) => {
  const d = num(line.deliveredQty);
  // W-2606: a charge (productId null) has no goods, so never shipped; undefined (not read) still counts, so it asks.
  return line.productId !== null && needsShippedAnswer(d, d, 0);
};

/** W-2581: the save's and the preview's one reading of the lines' own answers. */
function shippedAnswersOf(dto: UpdateInvoiceDto): Map<string, ShippedLineAnswer> {
  const sent = dto.shippedLines ?? [];
  const answers = new Map(sent.map((a) => [a.orderItemId, a.answer]));
  if (answers.size < sent.length) throw lineRefused("A shipped line is answered more than once.");
  return answers;
}

/**
 * A removed sale line. Shipped: KEPT keeps it live at 0 (no stock row), CAME_BACK zeroes its delivered figure; no answer, no
 * mark (409). W-2581: pieces an earlier edit kept (delivered above the billed quantity) stay with the customer, so CAME_BACK
 * is then a cut to 0 that returns only what was still billed.
 */
function removed(line: SaleLine, answers: ReadonlyMap<string, ShippedLineAnswer>): Entry {
  const entry: Entry = { id: line.id, action: "CANCEL" };
  if (isShippedLine(line)) {
    const answer = answers.get(line.id);
    // W-2581: a kept unit line is named, or the unit writer refuses the take-off (UNIT_AWARE_LINE)
    if (answer === "KEPT")
      return { ...entry, billOnly: true, unitLabel: line.unitLabel ?? undefined };
    if (answer === "CAME_BACK") {
      if (num(line.deliveredQty) > num(line.qty) + EPS)
        return { id: line.id, qty: 0, unitLabel: line.unitLabel, correctDelivered: true };
      entry.deliveredTo = 0;
    }
  } else if (num(line.deliveredQty) > EPS) entry.deliveredTo = 0; // a delivered charge: no goods stay with the customer
  return entry;
}

/**
 * A changed sale line. On a shipped line (a delivered figure on record) the mark says what the change does to the goods:
 *  - above the delivered figure: more left than recorded, so the delivered figure follows (`correctDelivered`);
 *  - a cut: KEPT bills less and moves nothing (`billOnly`), CAME_BACK returns the pieces (`correctDelivered`), no answer
 *    is no mark, which the engine refuses with today's 409;
 *  - a cut of a charge (no product): no goods, so the delivered figure follows it down with no question;
 *  - anything else (a price, or a raise back within what left): it bills only.
 */
function changedLine(
  it: EditItem,
  row: StoredRow,
  line: SaleLine,
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): Entry {
  const entry: Entry = { id: line.id, ...figures(it, row) };
  const delivered = num(line.deliveredQty);
  if (delivered <= EPS) return entry;
  const next = sentPieces(it, row);
  if (next > delivered + EPS) entry.correctDelivered = true;
  else if (isShippedLine(line) && needsShippedAnswer(delivered, num(row.qty), next)) {
    const answer = answers.get(line.id);
    if (answer === "KEPT") entry.billOnly = true;
    else if (answer === "CAME_BACK") entry.correctDelivered = true;
  } else if (line.productId === null && next < num(row.qty) - EPS) entry.correctDelivered = true;
  else entry.billOnly = true;
  return entry;
}

const sameFigures = (it: EditItem, row: StoredRow) =>
  Math.abs(sentPieces(it, row) - num(row.qty)) <= EPS &&
  money(it.unitPrice) === money(row.unitPrice) &&
  (requestsUnit(it)
    ? it.unitLabel!.trim() === row.unitLabel?.trim()
    : (it.boxes == null || it.boxes === row.boxes) &&
      (it.pieces == null || it.pieces === row.pieces));

const discountNow = (row: StoredRow) => money(row.lineDiscount ?? row.discount);

/** W-3164: the line discounts this save types, and those sent back beside a new count or price, which they stay with. */
function typedLinesOf(stored: readonly StoredRow[], items: readonly EditItem[]): TypedLines {
  const typed = new Map<string, { now: number; before: number }>();
  for (const it of items) {
    const row = stored.find((r) => r.id === it.id);
    if (!row || it.discount == null || !takesDiscount(it, row)) continue;
    const [now, before] = [money(it.discount), discountNow(row)];
    if (now !== before || (now > 0 && !sameFigures(it, row)))
      typed.set(row.orderItemId!, { now, before });
  }
  return typed;
}

/**
 * W-2580: a line sent back as stored. One that changes only its words or its note is not: it is judged as a line edit.
 * W-2614: the returned-check fee is never taxed (SA-549) and the edit page sends 0 for it, so 0 is no change to an old rate.
 */
const sameLine = (it: EditItem, row: StoredRow) =>
  (!it.productId || it.productId === row.productId) &&
  uncarried(it, isNsfLine(row) && !num(it.taxRate) ? { ...row, taxRate: 0 } : row).length === 0 &&
  !isUnclearUnit(it, row) &&
  text(it.notes) === text(row.notes) &&
  !reasonChanged(it, row) &&
  sameFigures(it, row);

/**
 * W-3151: a unit line back on the plain pack. The engine can't do that in place, so the old line comes back and a plain
 * one goes on in the same edit: the shelf nets out. A count at or above what left takes the old line's kept pieces back
 * too, or they would leave twice. A count under what left, raised or "customer has them", can't be said by that pair:
 * it goes as the in-place change, which the engine refuses.
 */
function toPack(
  it: EditItem,
  row: StoredRow,
  line: SaleLine,
  answers: ReadonlyMap<string, ShippedLineAnswer>,
): Entry[] {
  const qty = num(it.qty);
  const fewer = qty < num(row.qty) - EPS;
  const raised = qty > num(row.qty) + EPS;
  const delivered = num(line.deliveredQty);
  const underLeft = qty < delivered - EPS;
  const kept = fewer && answers.get(line.id) === "KEPT";
  // Pieces an earlier cut left with the customer can't move to a new line: a later save would count them twice.
  const held = delivered > num(line.qty) + EPS;
  if (underLeft && (raised || kept || held) && isShippedLine(line))
    return [{ id: line.id, unitLabel: "", qty, billOnly: true }];
  const old: Entry =
    !underLeft && delivered > EPS
      ? { id: line.id, action: "CANCEL", deliveredTo: 0 }
      : removed(line, fewer ? answers : new Map([[line.id, "CAME_BACK"]]));
  // a discount sent back unchanged is no new one; it goes with the old line, as before W-3164
  const discount = money(it.discount) === discountNow(row) ? undefined : it.discount;
  return [old, added({ ...it, id: undefined, discount })];
}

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
  units: UnitChanges = new Map(),
  texts: ReadonlyMap<string, string> = new Map(),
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
      if (!sameLine(it, { ...row, orderItemId: null }))
        throw lineRefused("This line is not part of the sale and can't change here.");
      continue;
    }
    const swapped = !!it.productId && it.productId !== row.productId;
    const size = units.get(row.id);
    assertCarriable(it, row, swapped || size !== undefined);
    if (swapped) {
      entries.push(removed(line, answers), added(it));
      continue;
    }
    if (size === null) {
      entries.push(...toPack(it, row, line, answers));
      continue;
    }
    const sized = size ? { ...row, unitsPerBox: size } : row;
    const note = noteEdit(it, row, line);
    if (!sameFigures(it, sized))
      entries.push({ ...changedLine(it, sized, line, answers), ...note });
    else if (note || reasonChanged(it, row)) {
      // W-2854: a reason-only edit carries no figure, so the order engine writes the text and nothing else
      const reason = reasonChanged(it, row) ? { overrideReason: text(it.overrideReason) } : {};
      entries.push({ id: line.id, ...reason, ...note });
    }
  }
  for (const row of stored) {
    const line = seen.has(row.id) ? undefined : lineOfRow(row);
    if (line) entries.push(removed(line, answers));
  }
  // W-3164: a charge's new name goes in its line's own entry: the order edit takes each line once
  for (const row of stored) {
    const line = !row.productId && texts.has(row.id) ? lineOfRow(row) : undefined;
    if (!line) continue;
    const entry = entries.find((e) => e.id === line.id);
    if (entry) entry.name = texts.get(row.id);
    else entries.push({ id: line.id, name: texts.get(row.id) });
  }
  return entries;
}

/** W-2580: the save leaves every line as stored (or sends none), so it is about the invoice's own details alone. */
const sameLines = (stored: readonly StoredRow[], items: readonly EditItem[]) =>
  items.length === stored.length &&
  items.every((it) => {
    const row = stored.find((r) => r.id === it.id);
    return !!row && sameLine(it, row);
  });

export interface SaleEditDeps {
  prisma: Pick<PrismaService, "forTenant"> & SaleHeaderPrisma;
  featureConfig: InvoiceLedConfig;
  orders: Pick<OrdersService, "updateOrderItems"> &
    Partial<Pick<OrdersService, "commissionEngine">>;
  invoices: Pick<InvoicesService, "findOne" | "update">;
}

/** What the sale-edit checks read: the order, the sale's live invoices, its lines and the invoice's stored rows. */
interface SaleLineReads {
  orderId: string;
  live: Awaited<ReturnType<typeof liveInvoicesOfSale>>;
  lines: SaleLine[];
  stored: StoredRow[];
  units: UnitChanges;
  /** W-3150: the discount and shipping this save changes; `asIs`: every line is as stored, so they are all it changes. */
  typed?: TypedFigures;
  asIs: boolean;
}

/** W-2580: the invoice's own details this save changes (null: none), and the line edit (null: every line is as stored). */
interface SaleEditReads {
  /** W-3164: the save without its new words, which are in `header`. */
  dto: UpdateInvoiceDto;
  header: SaleHeader | null;
  lineEdit: SaleLineReads | null;
  /** W-2592: an undelivered order's draft, not a sent invoice. */
  mirror: boolean;
}

/**
 * The translator's checks and reads, shared by the save and the preview (one body: the preview is a dry run of the save).
 * `null`: not a sale correction (no order, a draft the mirror door doesn't take, or the switch off and the sale not open to
 * this person on its invoice, `mayEditSaleOnInvoice`): today's answer.
 * `preview` skips the token checks (the preview is advisory; the save re-judges the token under the invoice lock), except
 * when a sent line id is gone.
 */
async function readSaleEdit(
  deps: SaleEditDeps,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
  preview: boolean,
): Promise<SaleEditReads | null> {
  const tenantId = deps.prisma.getTenantId();
  // not a sale edit (`isSaleEdit`): today's answer (409 ORDER_LINKED for an issued sale invoice)
  const mirror = !!dto.items && (await mirrorDoorOpen(deps, tenantId, inv, actor));
  const mayEdit = () => mayEditSaleOnInvoice(deps.prisma, actor, tenantId, inv);
  if (!mirror && !(await isSaleEdit(deps.featureConfig, tenantId, inv, mayEdit))) return null;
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
  // a mirror is a draft: `mirrorDoorOpen` said who may edit it
  if (!mirror && decision.blocked) throw invoiceEditRefusal(decision.blocked);
  if (!preview && mirror) await assertMirrorTokens(deps.prisma, inv, dto);
  else if (!preview) {
    assertModeUnderLock(inv, "ISSUED", dto.expectedUpdatedAt); // no token: 409 INVOICE_STALE before any write
    assertInvoiceCurrent(inv, dto.expectedUpdatedAt); // early answer; the engine re-checks it under the invoice lock
  }
  const refused = refusedWords(inv, dto);
  if (refused) throw lineRefused(refused, API_ERROR_CODES.INVOICE_SALE_DETAIL_REFUSED);
  const details = saleHeaderOf(inv, dto, actor);

  const db = deps.prisma.forTenant();
  const counted = await regulatedMonthWords(db, inv, details);
  if (counted) throw lineRefused(counted, API_ERROR_CODES.INVOICE_SALE_DETAIL_REFUSED);
  const stored: StoredRow[] = dto.items
    ? await db.invoiceItem.findMany({
        where: { invoiceId: inv.id },
        include: { product: { select: LINE_NAME_PRODUCT_SELECT } },
      })
    : [];
  // W-2583: a save since the screen opened re-creates the lines it changes, so on an old token a gone id is stale.
  if (preview && dto.items?.some((it) => it.id && !stored.some((r) => r.id === it.id)))
    assertInvoiceCurrent(inv, dto.expectedUpdatedAt);
  const { texts, rest } = wordingOf(mirror ? [] : stored, dto.items ?? []);
  if (texts.size > 0) dto = { ...dto, items: rest };
  const header =
    texts.size > 0
      ? { data: {}, terms: null, actor, ...details, wording: { orderId, texts } }
      : details;
  const asIs = !dto.items || sameLines(stored, dto.items);
  const typedLines = typedLinesOf(stored, dto.items ?? []);
  if (asIs && !typedFiguresOf(inv, dto, [], {}, typedLines))
    return { dto, header, lineEdit: null, mirror };
  const items = dto.items ?? [];
  const live = await liveInvoicesOfSale(db, orderId);
  if (!isEditableSaleGroup(live)) throw saleHasSiblings(orderId); // IF-1S PR 8: only one sibling group is one sale
  // The restatement bills the whole sale: an invoice that bills only part of it cannot be its editor (the mirror door asked).
  if (!mirror && !(await billsWholeOrder(db, orderId)))
    throw invoiceEditRefusal({
      reason: "PART_OF_ORDER",
      orderId,
      orderNumber: inv.order?.orderNumber ?? null,
    });

  const addsCharge = items.some((it) => !it.id && !it.productId);
  if (addsCharge && (mirror || live.length > 1)) {
    const sentIds = new Set(items.map((it) => it.id));
    const removed = new Set(
      stored.flatMap((r) => (r.orderItemId && !sentIds.has(r.id) ? [r.orderItemId] : [])),
    );
    await assertChargeLandsHere(db, orderId, inv.id, mirror, removed);
  }

  // every product row of a mirror is linked (`billsWholeOrder`): a loose row is a fee, which only the invoice holds
  const sent = (r: StoredRow) => items.find((it) => it.id === r.id);
  const fee = stored.find((r) => !r.orderItemId && !(sent(r) && sameLine(sent(r)!, r)));
  if (mirror && fee) {
    const [does, back] = sent(fee) ? ["change", "back as it was"] : ["come off", "back"];
    throw lineRefused(
      `“${text(fee.description)}” was added by hand, so it can only ${does} after the goods are delivered. Put it ${back}, then save your other changes.`,
    );
  }

  // The drafts' rebuild keeps a hand-added fee only while every unlisted line of the ORDER is billed, so a new charge
  // would drop a fee on any draft of the sale, not just the one being edited.
  const byHand =
    mirror && addsCharge
      ? (
          await db.invoiceItem.findMany({
            where: { invoiceId: { in: live.map((i) => i.id) }, orderItemId: null },
          })
        ).find((r: any) => !isNsfLine(r))
      : undefined;
  if (byHand) {
    const other =
      byHand.invoiceId !== inv.id && live.find((i) => i.id === byHand.invoiceId)?.invoiceNumber;
    throw lineRefused(
      `“${text(byHand.description)}”${other ? ` on invoice ${other}` : ""} was added by hand, so a charge can't be added to this draft. Bill the charge on a new invoice.`,
    );
  }

  const rows = await db.orderItem.findMany({
    where: { orderId },
    select: {
      id: true,
      status: true,
      productId: true,
      qty: true,
      deliveredQty: true,
      unitLabel: true,
      notes: true,
    },
  });
  const { status, ...was } = await db.order.findUniqueOrThrow({
    where: { id: orderId }, // discount-source: exempt (status, and the figures only to see if they move before the lock)
    select: { status: true, discountAmount: true, shippingFee: true },
  });
  const lines: SaleLine[] = await heldWithCounts(
    db,
    { id: orderId, status },
    rows,
    async () => true,
  );
  // W-3151: the unit of a stored line changes on a sent sale only; a draft's mirror answers as it did
  const units = mirror ? new Map<string, never>() : await loadUnitChanges(db, stored, items);
  const typed = typedFiguresOf(inv, dto, live, was, typedLines);
  return { dto, header, lineEdit: { orderId, live, lines, stored, units, typed, asIs }, mirror };
}

/** W-2956: a refused loose-pieces take-off is left out, as it always used to be; `said` tells the person why. */
function withoutTakeOff(e: unknown, items: Entry[], stored: StoredRow[], said: string[]) {
  const no = e instanceof HttpException ? (e.getResponse() as Record<string, string>) : null;
  const code = no?.code as string;
  // Busy, changed meanwhile, or a payment to ask about again (W-3353): a second ask could pass and drop a take-off that
  // was never refused.
  const again =
    !!no?.choices ||
    TRANSIENT_CODES.has(code) ||
    /^(ORDER_CHANGED_DURING_EDIT|CONCURRENT_UPDATE)$/.test(code);
  if (!no || again || (e as HttpException).getStatus() >= 500) throw e;
  const stays = stored.filter(
    (r) =>
      r.unitLabel != null &&
      !r.boxes &&
      num(r.qty) > 0 &&
      (!no.orderItemId || r.orderItemId === no.orderItemId) &&
      // an unanswered take-off (no mark) is a question for the person, never left out
      items.some(
        (i) =>
          i.id === r.orderItemId && (i.billOnly ? i.action : i.qty === 0 && i.correctDelivered),
      ),
  );
  if (stays.length === 0) throw e;
  const why = (e as Error).message.split(/(?<=\.) /)[0]; // the reason, without the engine's next step
  for (const r of stays) said.push(`“${text(r.description)}” stayed on the invoice. ${why}`);
  return items.filter((i) => !stays.some((r) => r.orderItemId === i.id));
}

/**
 * The ONE call into the order engine for a sale edit, the save's and the preview's (the "1 translator" site pinned by
 * buyer-edit-input.structure.spec.ts). Staff only: `readSaleEdit` has already required an admin (`mayEditIssuedInvoice`)
 * or, on a mirror, `mirrorDoorOpen`'s staff, and the entries are built from the invoice's own rows, never from a buyer body.
 */
async function editOrderOfSale(
  deps: SaleEditDeps,
  orderId: string,
  items: Entry[],
  actor: JwtPayload | undefined,
  stored: StoredRow[],
  said: string[],
  sale: SaleRevisionInput,
) {
  if (sale.mirror)
    // the draft door's own whole-invoice check; a sent invoice's runs in `assertEditable`
    await assertSalesNotLockedForEdit(deps.prisma.forTenant() as any, {
      tenantId: deps.prisma.getTenantId() as string,
      invoiceId: sale.invoiceId,
    });
  // W-3164: a discount is a price: who can't change one can't change the other
  if ([...(sale.typed?.lines?.values() ?? [])].some((l) => l.now !== l.before)) {
    const { prisma } = deps;
    const site = "InvoiceSaleEditor.lineDiscount";
    assertPriceEditAllowed(await priceEditAllowedFor(prisma as PrismaService, actor, site));
  }
  const expectedRevisionNumber = sale.mirror?.orderRevision;
  const send = async (items: Entry[]): Promise<unknown> => {
    const { paidCut } = sale;
    const dto = { replaceAll: false, items, expectedRevisionNumber, paidCut } as unknown;
    try {
      return await deps.orders.updateOrderItems(orderId, dto as UpdateOrderItemsDto, actor, {
        sale,
      });
    } catch (e) {
      return send(withoutTakeOff(e, items, stored, said));
    }
  };
  return send(items);
}

/** `null`: not a sale correction (`readSaleEdit`), or only a fee line left out: today's answer. */
export async function translateInvoiceEdit(
  deps: SaleEditDeps,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
): Promise<unknown> {
  const reads = await readSaleEdit(deps, inv, dto, actor, false);
  if (!reads) return null;
  dto = reads.dto;
  const { header, lineEdit, mirror } = reads;
  if (!lineEdit) {
    const { expectedUpdatedAt } = dto;
    const { invoices: invoicesService } = deps;
    if (header && mirror)
      await invoicesService.update(inv.id, headerOnlyPart(dto), actor); // W-2537 PR-B1: the draft's own details save
    else if (header) {
      const commission = deps.orders.commissionEngine;
      await saveSaleHeader(deps.prisma, inv.id, dto, header, { expectedUpdatedAt, commission });
    }
    return deps.invoices.findOne(inv.id, actor); // nothing changed: nothing written, the invoice as it is
  }
  const { orderId, live, lines, stored, units, typed, asIs } = lineEdit;
  const items = toOrderEdit(
    stored,
    lines,
    dto.items ?? [],
    shippedAnswersOf(dto),
    units,
    header?.wording?.texts,
  );
  if (items.length === 0 && !asIs) return null; // only a fee line was left out: today's answer
  const said: string[] = [];
  const edited = (await editOrderOfSale(deps, orderId, items, actor, stored, said, {
    invoiceId: inv.id,
    expectedUpdatedAt: dto.expectedUpdatedAt!,
    reason: dto.revisionReason?.trim() || null,
    siblings: siblingTokens(live, inv.id), // IF-1S PR 8: every sibling is restated and token-checked
    header, // W-2580: the invoice's own details, written by the same restatement
    paidCut: dto.paidCut,
    typed,
    ...(mirror ? { mirror: { orderRevision: dto.expectedOrderRevisionNumber } } : {}),
  })) as OrderEditInvoiceOutOfStep | undefined;
  const invoice = await deps.invoices.findOne(inv.id, actor);
  const restated = edited?.invoicesRestated; // W-2591: the save's answer names the credit it moved, as the order edit's does
  return { ...invoice, invoicesRestated: restated, notice: said.join(" ") || undefined };
}

/**
 * IF-1S.4 PR 4a: the shipped lines an edit cuts or removes, from the same rows the translator reads (pure). A line is shipped
 * when its order line has a delivered figure; it is cut when its quantity falls, removed when the payload leaves it out or
 * changes its product (`qtyAfter` 0). A raise, or a price change, is no cut.
 */
export function shippedCutsOf(
  stored: readonly StoredRow[],
  lines: readonly SaleLine[],
  items: readonly EditItem[],
  units: UnitChanges = new Map(),
): ShippedCut[] {
  const lineById = new Map(lines.map((l) => [l.id, l]));
  const itemById = new Map(items.flatMap((it) => (it.id ? [[it.id, it] as const] : [])));
  const cuts: ShippedCut[] = [];
  for (const row of stored) {
    const line = row.orderItemId ? lineById.get(row.orderItemId) : undefined;
    const delivered = num(line?.deliveredQty);
    if (!line || !isShippedLine(line)) continue;
    const it = itemById.get(row.id);
    const gone = !it || (!!it.productId && it.productId !== row.productId);
    const size = units.get(row.id);
    const qtyAfter = gone ? 0 : sentPieces(it, size ? { ...row, unitsPerBox: size } : row);
    if (!needsShippedAnswer(delivered, num(row.qty), qtyAfter)) continue;
    cuts.push({
      orderItemId: line.id,
      description: (row.description ?? "").trim(),
      delivered,
      qtyBefore: num(row.qty),
      qtyAfter,
      ...(line.countFromInvoice ? { countFromInvoice: true as const } : {}),
    });
  }
  return cuts;
}

/** One answer's dry run: the engine's figures, or the refusal the save would give, or "ask again" (a transient error). */
export interface SaleAnswerRun {
  figures: SaleEditDryRunFigures | null;
  wouldRefuse: string | null;
  /** W-2581: the refusal's own details, when the save's body carries them. */
  heldBy?: ExcessHold;
  reason?: string;
  delivered?: number;
  billed?: number;
  lineId?: string;
  /** W-2582: `ORDER_EDIT_BELOW_CREDIT`'s fields, for the screen's own words. */
  floor?: {
    by?: string;
    productName?: string;
    creditNoteId?: string | null;
    creditedTotal?: number;
    uncited?: boolean;
  };
  retryable: boolean;
  notice?: string;
}
export interface SalePreview {
  shippedCuts: ShippedCut[];
  byAnswer: Record<ShippedLineAnswer, SaleAnswerRun>;
}

/** A busy lock, a timeout or a save that landed in between: the same edit may pass on a second ask, so it is no refusal. */
const TRANSIENT_CODES: ReadonlySet<string> = new Set([
  API_ERROR_CODES.LOCK_UNAVAILABLE,
  API_ERROR_CODES.INVOICE_STALE,
  "INVOICE_BUSY",
]);

/** One edit run as a dry run: its figures, the refusal the save would give, or "ask again". Not rolled back is a bug: throws. */
async function dryRunOf(edit: () => Promise<unknown>): Promise<SaleAnswerRun> {
  try {
    await edit();
  } catch (e) {
    if (e instanceof SaleEditDryRun)
      return { figures: e.figures, wouldRefuse: null, retryable: false };
    type RefusalBody = Pick<
      SaleAnswerRun,
      "heldBy" | "reason" | "delivered" | "billed" | "lineId"
    > & {
      code?: string;
    } & NonNullable<SaleAnswerRun["floor"]>;
    const body = e instanceof HttpException ? (e.getResponse() as RefusalBody) : null;
    const code = body?.code;
    if (!code) throw e;
    if (TRANSIENT_CODES.has(code) || (e as HttpException).getStatus() === 503)
      return { figures: null, wouldRefuse: null, retryable: true };
    const { heldBy, reason, by, productName, creditNoteId, creditedTotal, uncited } = body;
    return {
      figures: null,
      wouldRefuse: code,
      ...(heldBy ? { heldBy } : {}),
      ...(reason ? { reason } : {}),
      ...(body.delivered
        ? { delivered: body.delivered, billed: body.billed, lineId: body.lineId }
        : {}),
      ...(code === API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT
        ? { floor: { by, productName, creditNoteId, creditedTotal, uncited } }
        : {}),
      retryable: false,
    };
  }
  throw new Error("sale edit preview was not rolled back"); // never reached: every dry run is stopped
}

/**
 * IF-1S.4 PR 4a: the read-only "What changes" answer of an invoice-led sale edit. It runs the order edit the save would
 * run, once with the lines' own answers when the request sends them (W-2581), else once per answer to a shipped cut (once
 * when nothing shipped is cut), each as a dry run the engine rolls back after restating the invoice (`SaleRevisionInput.dryRun`), so the figures are the order engine's own, never a second planner.
 * A refusal the save would answer (HttpException with a code) is `wouldRefuse`, not an error. `null`: not a sale edit
 * (`readSaleEdit`): the caller's answer stands. W-2580: with every line as stored it is the details' own dry run.
 */
export async function previewSaleEdit(
  deps: SaleEditDeps,
  inv: Record<string, any>,
  dto: UpdateInvoiceDto,
  actor: JwtPayload | undefined,
): Promise<SalePreview | null> {
  const reads = await readSaleEdit(deps, inv, dto, actor, true);
  if (!reads) return null;
  dto = reads.dto;
  const { header, lineEdit, mirror } = reads;
  const expectedUpdatedAt = new Date(inv.updatedAt).toISOString();
  if (!lineEdit) {
    const only =
      header && !mirror
        ? await dryRunOf(() =>
            saveSaleHeader(deps.prisma, inv.id, dto, header, { expectedUpdatedAt, dryRun: true }),
          )
        : {
            figures: await storedFigures(deps.prisma.forTenant(), inv.id),
            wouldRefuse: null,
            retryable: false,
          };
    return { shippedCuts: [], byAnswer: { KEPT: only, CAME_BACK: only } };
  }
  const { orderId, live, lines, stored, units, typed, asIs } = lineEdit;
  const shippedCuts = shippedCutsOf(stored, lines, dto.items ?? [], units);
  const run = async (answers: ReadonlyMap<string, ShippedLineAnswer>) => {
    const items = toOrderEdit(
      stored,
      lines,
      dto.items ?? [],
      answers,
      units,
      header?.wording?.texts,
    );
    if (items.length === 0 && !asIs) return null;
    const said: string[] = [];
    const answer = await dryRunOf(() =>
      editOrderOfSale(deps, orderId, items, actor, stored, said, {
        invoiceId: inv.id,
        expectedUpdatedAt,
        reason: null,
        siblings: siblingTokens(live, inv.id),
        header,
        // W-3353: `{}` has the right read also where a save would not ask, so the review's question is the person's own
        paidCut: dto.paidCut ?? ({} as PaidCutChoice),
        typed,
        dryRun: true,
        ...(mirror ? { mirror: { orderRevision: dto.expectedOrderRevisionNumber } } : {}),
      }),
    );
    return { ...answer, notice: (answer.figures && said.join(" ")) || undefined };
  };
  const all = (answer: ShippedLineAnswer) =>
    run(new Map(shippedCuts.map((c) => [c.orderItemId, answer])));
  const sent = shippedAnswersOf(dto);
  const kept = await (sent.size > 0 ? run(sent) : all("KEPT"));
  if (!kept) return null; // only a fee line was left out: the save's own answer
  const both = shippedCuts.length > 0 && sent.size === 0;
  const came = both ? ((await all("CAME_BACK")) ?? kept) : kept;
  return { shippedCuts, byAnswer: { KEPT: kept, CAME_BACK: came } };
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
    return underSaleLock(prisma, inv, dto, () =>
      translateInvoiceEdit({ prisma, featureConfig, orders, invoices }, inv, dto, actor),
    );
  }

  preview(inv: Record<string, any>, dto: UpdateInvoiceDto, actor?: JwtPayload) {
    const { prisma, featureConfig, orders, invoices } = this;
    return previewSaleEdit({ prisma, featureConfig, orders, invoices }, inv, dto, actor);
  }
}
