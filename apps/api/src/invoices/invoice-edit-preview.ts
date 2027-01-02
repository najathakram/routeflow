import { BadRequestException, ConflictException, Logger, NotFoundException } from "@nestjs/common";
import { InvoiceStatus } from "@prisma/client";
import { roundMoney, uncreditedExcess, unitNameKey, type LadderUnit } from "@routeflow/pricing";
import type {
  InvoiceEditPreview,
  SaleEditAnswerPreview,
  ShippedLineAnswerValue,
} from "@routeflow/types";
import type { SalePreview } from "./correction/invoice-line-to-order-edit";
import type { EntitlementsService } from "../billing/entitlements.service";
import type { PolicyService } from "../policy/policy.service";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { DISCOUNT_SOURCE_SELECT } from "../common/discount-tax-mode";
import { assertNoDuplicateLineIds } from "../common/duplicate-line-ids";
import {
  assertFiniteInvoiceInput,
  assertInvoiceTotalsSane,
  assertNoNegativeLineSubtotal,
  storedInvoiceTotals,
} from "../common/money-invariants.util";
import { tenantTimeZone } from "../common/tenant-time-zone";
import type { PrismaService } from "../prisma/prisma.service";
import { assertSalesNotLockedForEdit } from "../regulated/filing-lock";
import {
  correctionRoute,
  reductionLinesOf,
  stockEffectOf,
  stockOwnerFor,
} from "./correction/correction-plan";
import type { SaleEditPort } from "./correction/sale-revision";
import type { UpdateInvoiceDto } from "./dto/update-invoice.dto";
import { dueDateStamps } from "./invoice-due-dates";
import {
  assertNoUnitLineOnIssuedEdit,
  editedItemsTotals,
  isFigureFreeEdit,
  planEditedLines,
  splitPaidBack,
} from "./invoice-edit-figures";
import { assertEditAuthoredPrices, editedIssueDate, loadEditCatalog } from "./invoice-edit-plan";
import { assertIssuedRaiseCredit, issuedEditCreditCheck } from "./invoice-credit-gate";
import { issuedEditVerdict } from "./issued-edit-verdict";
import { assertNsfLinesUntaxed } from "./nsf-line-tax-guard";
import { loadOverride } from "./invoice-line-override";
import { creditedOnInvoice, invoiceEditRefusal } from "./invoice-edit-policy";
import { sentPieces } from "./order-carriable";
import { loadUnitLadders, requestsUnit } from "../orders/unit-line-build";
import { mayEditIssuedInvoice } from "./issued-edit-permission";
import { assertNoCustomerChangeInEdit } from "./invoice-customer-move";
import { statusFromPayments } from "./invoice-status";
import { planOrderlessCut } from "./orderless-cut";
import { correctsPayment, paidCutAnswerOf, paidCutChoices } from "./paid-cut-choice";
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
 * Who may preview an issued invoice is who may edit it (`mayEditIssuedInvoice`, IF-2c), with the save's own refusal; the
 * status rules stay the save's call, so a cut below what was paid answers 200 with the credit-note route and the excess,
 * never the save's 409.
 *
 * W-1757: it also says what the save would REFUSE (`wouldRefuse`), from the save's own judge (`issuedEditVerdict`, one
 * module for both) and its credit-limit step, so the review never offers Save on an edit the save refuses. It is still
 * not a full dry run: a unit-line rewrite refusal and a race (a payment, a second editor) stay the save's, and the
 * filed-month answer is the route (`dated_note`). A consent ask is never a refusal.
 */
export async function previewInvoiceEdit(
  deps: {
    prisma: PrismaService;
    entitlements?: EntitlementsService;
    saleEditor?: SaleEditPort;
    policies?: PolicyService;
  },
  id: string,
  dto: UpdateInvoiceDto,
  actor: { sub?: string; role?: string | null; tenantId?: string | null } | undefined,
): Promise<InvoiceEditPreview> {
  const items = dto.items ?? [];
  // The save's refusals, from the save's own checks and in its order: the preview is a dry run of the save, so the same
  // body gets the same answer (only the save's below-paid 409 becomes the credit-note route, by design).
  assertFiniteInvoiceInput(dto); // N4
  assertNoDuplicateLineIds(items, { keys: ["id"] }); // F3
  const db: any = deps.prisma.forTenant();
  const tenantId = deps.prisma.getTenantId() as string;
  const invoice = await db.invoice.findUnique({ where: { id }, include: DISCOUNT_SOURCE_SELECT });
  if (!invoice) throw new NotFoundException("Invoice not found");
  assertNoCustomerChangeInEdit(invoice, dto); // W-1850 F4: the save's own 400
  // IF-1S.4 PR 4a: an invoice-led sale edit is priced by the order engine's own dry run (rolled back), never planned here.
  // Asked first, as the save does (W-2580): the sale edit asks who may edit itself and takes a line by its own unit.
  const sale =
    invoice.orderId && items.length ? await deps.saleEditor?.preview(invoice, dto, actor) : null;
  if (!sale) assertNoUnitLineOnIssuedEdit(items, invoice); // units_v1 (VU-4a, D3)
  // IF-2c: the preview states edit consequences (the filed period, the ledger resync, credit and stock), so it answers
  // only a caller the save would let edit this issued invoice, asked once before any line, payment or catalog read. The
  // refusal is the save's own (editModeOf). A DRAFT never asks; the status rules stay the save's (a cut below paid
  // still answers 200 with the credit-note route).
  if (
    invoice.status !== InvoiceStatus.DRAFT &&
    !(await mayEditIssuedInvoice(deps.prisma, actor as any, tenantId))
  )
    throw invoiceEditRefusal({
      reason: "NOT_ADMIN",
      ...(invoice.orderId ? { orderId: invoice.orderId, orderNumber: null } : {}),
    });
  const storedRows: any[] = await db.invoiceItem.findMany({ where: { invoiceId: id } });
  // W-3415: only an invoice that has none (a shipping fee alone) is checked without lines
  if (!items.length && (invoice.orderId || storedRows.length))
    throw new BadRequestException("Send the invoice's lines to see what the edit changes.");
  const payments = await db.invoicePayment.findMany({
    where: { invoiceId: id },
    select: { amount: true, status: true, method: true },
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
    creditedBefore: 0, // each branch below reads the live memos
    wouldRefuse: null,
    refusal: null,
  };

  // An order-linked invoice is corrected through its order: the order editor owns its figures and its stock.
  if (invoice.orderId) {
    const lineIds = storedRows.map((r) => r.id);
    base.creditedBefore = await creditedOnInvoice(db, id, invoice.orderId, lineIds);
    if (sale) {
      const named = items.filter(requestsUnit);
      const ladders = await loadUnitLadders(
        db,
        named.map(
          (i: any) => i.productId ?? storedRows.find((r) => r.id === i.id)?.productId ?? "",
        ),
      );
      return saleEditPreview(base, sale, storedRows, items, ladders);
    }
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

  // B297 PR5 (D4a), the save's DRAFT rule: a line edit of a draft whose regulated sale sits in a filed month is refused
  // outright (an issued edit instead takes the dated-note route below).
  if (invoice.status === InvoiceStatus.DRAFT)
    await assertSalesNotLockedForEdit(db, { tenantId, invoiceId: id });
  await assertRefsInTenant(deps.prisma, { productIds: items.map((it: any) => it.productId) }); // 681 (R5-5)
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
    // The save's beforeBuild refusals (its carrier check needs an order, and an order-linked invoice answered above).
    beforeBuild: (m) => {
      assertEditAuthoredPrices(items, m, override); // SA-1034 rule 4
      assertNsfLinesUntaxed(
        items,
        m.map((x) => x.row),
      ); // #2656
    },
  });
  // The save takes the figure-free shortcut only for an issued invoice (writeIfFigureFree); a DRAFT always runs its tax
  // guard and totals.
  const figureFree =
    invoice.status !== InvoiceStatus.DRAFT && isFigureFreeEdit(editLines, storedRows, invoice, dto);
  let figures = {
    subtotal: roundMoney(Number(invoice.subtotal ?? 0)),
    tax: taxBefore,
    total: totalBefore,
  };
  let split: ReturnType<typeof splitPaidBack> = null;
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
    // B1026: the save's discount-exceeds-line guard over the lines the edit writes (changed or new)
    assertNoNegativeLineSubtotal(editLines.filter((l) => !l.untouched).map((l) => l.data as any));
    split = splitPaidBack({ invoice, storedRows, isTaxExempt }, editLines, dto); // W-3415: the save's own split
    const t =
      split?.sum ??
      editedItemsTotals(
        editLines.map((l) => l.data),
        invoice,
        dto,
        isTaxExempt,
      );
    // B1030 / SA-651: not worse than stored
    assertInvoiceTotalsSane(
      { discount: t.discount, subtotal: t.subtotal, total: t.total },
      storedInvoiceTotals(invoice),
    );
    figures = { subtotal: t.subtotal, tax: t.tax, total: t.total };
  }
  // W-1757: what the save would refuse, from its own judge (a DRAFT is judged by the save's draft rules, not here).
  const refused =
    invoice.status === InvoiceStatus.DRAFT
      ? null
      : await wouldRefuseOf(deps, db, {
          locked: { invoice, storedRows, payments, recompute, isTaxExempt },
          edit: {
            mayEdit: true, // asked and answered above: only a caller the save lets edit gets this far
            tenantId,
            dto,
            issueDate: editedIssueDate(dto.issueDate, invoice.issueDate),
            due: dueDateStamps(dto),
          },
          change:
            figureFree || split?.sameBill
              ? { money: false }
              : { money: true, newTotal: figures.total, newTax: figures.tax, lines: editLines },
        });
  const filedPeriodKey = figureFree ? null : await lockedPeriodOf(db, tenantId, id);
  const zone = await tenantTimeZone(
    { tenantConfig: db.tenantConfig, getTenantId: () => tenantId } as any,
    { tenantId },
  );
  const dueDate = dueDateStamps(dto).dueDate ?? invoice.dueDate ?? null;
  // W-1884: the route stays on the save's basis (raw paid); the excess offered is what no memo of this invoice credited yet.
  const ownNotes = await db.creditNote.findMany({
    where: { invoiceId: id, status: { not: "VOID" } },
    select: { amount: true },
  });
  // W-3638: a credit memo is no way around a payment still waiting
  const newTotal = refused?.reason === "PENDING_PAYMENT" ? null : figures.total;
  const raw = correctionRoute({ orderId: null, filedPeriodKey, paid, newTotal });
  // W-2600: the save keeps the part paid over the new total as customer credit, so nothing is left to memo.
  // W-3415: judged on what stays on this invoice; what goes on its own invoice is owed there.
  const own = split?.own?.total ?? figures.total;
  const goods = split?.goods?.total ?? 0;
  const plan =
    raw.route !== "dated_note" && !refused
      ? await planOrderlessCut(db, invoice, payments, own, tenantId, goods)
      : null;
  // W-3353: a payment changed instead leaves no credit; figures that no longer hold are what the save would ask again
  const answer = await paidCutAnswerOf(deps.prisma, actor as any, dto.paidCut);
  const corrected = await correctsPayment(db, {
    answer,
    pending: plan?.move ? [plan.move] : [],
  }).catch((e) => {
    if (!(e instanceof ConflictException)) throw e;
    return { reason: String((e.getResponse() as { code?: string }).code) };
  });
  const refusal = typeof corrected === "object" ? corrected : refused;
  const move = refusal ? null : plan;
  if (corrected === true) delete move?.said.creditCreated;
  const route = move
    ? { ...raw, route: "in_place" as const, excess: 0, ...move.said }
    : { ...raw, excess: uncreditedExcess({ payments, total: figures.total, ownNotes }) };
  // the question Save answers, from the same function; `{}` reads the person's Finance right
  const cut = move?.move;
  const asker = cut ? await paidCutAnswerOf(deps.prisma, actor as any, {}) : undefined;
  const choices = asker ? await paidCutChoices(db, [cut!], asker.mayCorrect) : undefined;
  // What this invoice becomes; the goods' own invoice is said beside it. A save sent another way is judged on both.
  const two = route.route === "in_place" ? split?.own : undefined;
  const shown = two ?? figures;
  const regulated = (r: any) => !!r?.trackedCategoryId;
  const moved = editLines.filter((l) => !l.untouched);
  const keptIds = new Set(editLines.flatMap((l) => (l.rowId ? [l.rowId] : [])));
  const stockLines = editLines.map((l) => ({
    rowId: l.rowId,
    productId: (l.data as any).productId,
    description: (l.data as any).description,
    qty: Number((l.data as any).qty),
  }));
  const stockEffect = stockEffectOf(storedRows, stockLines);
  return {
    ...base,
    ...route,
    ...(choices ? { choices } : {}),
    creditedBefore: roundMoney(ownNotes.reduce((s: number, n: any) => s + Number(n.amount), 0)),
    wouldRefuse: refusal?.reason ?? null,
    refusal,
    periodKey: filedPeriodKey,
    // W-2707: after a move the payments are lower by what became credit.
    statusAfter: statusFromPayments(
      move ? own : paid,
      own,
      dueDate,
      invoice.status,
      zone,
      "NOT_PAID",
    ),
    totalAfter: shown.total,
    subtotalAfter: shown.subtotal,
    taxAfter: shown.tax,
    taxDifference: roundMoney(shown.tax - taxBefore),
    balanceAfter: roundMoney(Math.max(0, own - paid) + (two ? 0 : goods)),
    ...(two
      ? { goodsInvoice: { total: goods, owed: roundMoney(goods - (move?.moved ?? 0)) } }
      : {}),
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
    stockEffect,
    ...(route.route === "credit_note"
      ? { reductionLines: reductionLinesOf(storedRows, stockLines) }
      : {}),
  };
}

/**
 * The order-linked answer of an invoice-led sale edit: each answer's dry-run figures or the refusal the save would
 * answer (`in_place` only when that answer passes). The top-level figures are the KEPT answer's (the
 * preselected one), or the lines' own answers when the request sends them (W-2581).
 */
function saleEditPreview(
  base: Pick<
    InvoiceEditPreview,
    | "orderId"
    | "stockOwner"
    | "statusBefore"
    | "totalBefore"
    | "taxBefore"
    | "paid"
    | "creditedBefore"
    | "wouldRefuse"
    | "refusal"
  >,
  sale: NonNullable<Awaited<ReturnType<SaleEditPort["preview"]>>>,
  storedRows: any[],
  items: any[],
  /** W-3149 / W-3151: the server ladders of the products named by a unit: no row holds a new unit's size. */
  ladders: ReadonlyMap<string, LadderUnit[]>,
): InvoiceEditPreview {
  const sizeOf = (productId: string, unitLabel: string) =>
    ladders.get(productId)?.find((u) => unitNameKey(u.label) === unitNameKey(unitLabel))
      ?.factorToBase;
  // the stored row while the line keeps its product and unit, else the new unit's size
  const heldSize = (it: any, row: any) =>
    row &&
    (!it.productId || it.productId === row.productId) &&
    unitNameKey(it.unitLabel ?? "") === unitNameKey(row.unitLabel ?? "")
      ? row
      : { unitsPerBox: sizeOf(it.productId ?? row?.productId, it.unitLabel ?? "") };
  const lines = items.map((it) => {
    const row = storedRows.find((r) => r.id === it.id);
    return {
      rowId: row ? (it.id as string) : null,
      productId: it.productId,
      description: it.description,
      qty: sentPieces(it, heldSize(it, row)),
    };
  });
  const answer = (r: SalePreview["byAnswer"][ShippedLineAnswerValue]): SaleEditAnswerPreview => {
    const f = r.figures;
    return {
      route: f ? "in_place" : "through_order",
      wouldRefuse: r.wouldRefuse,
      ...(r.heldBy ? { heldBy: r.heldBy } : {}),
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.delivered ? { delivered: r.delivered, billed: r.billed, lineId: r.lineId } : {}),
      ...r.floor,
      retryable: r.retryable,
      statusAfter: f ? f.status : null,
      totalAfter: f ? f.total : null,
      subtotalAfter: f ? f.subtotal : null,
      taxAfter: f ? f.tax : null,
      taxDifference: f ? roundMoney(f.tax - base.taxBefore) : null,
      balanceAfter: f ? f.balance : null,
      stock: f ? f.stock : [],
      ...(f?.creditCreated ? { creditCreated: f.creditCreated } : {}),
      ...(f?.creditInAll ? { creditInAll: f.creditInAll } : {}),
      ...(f?.choices ? { choices: f.choices } : {}),
      ...(f?.creditReturned ? { creditReturned: f.creditReturned } : {}),
      ...(f?.creditUsed ? { creditUsed: f.creditUsed } : {}),
      ...(f?.memoUsed ? { memoUsed: f.memoUsed } : {}),
      ...(f?.orderBackToPending ? { orderBackToPending: true } : {}),
      notice: r.notice,
    };
  };
  const byAnswer = { KEPT: answer(sale.byAnswer.KEPT), CAME_BACK: answer(sale.byAnswer.CAME_BACK) };
  const top = byAnswer.KEPT;
  return {
    ...base,
    route: top.route,
    excess: 0,
    periodKey: null,
    statusAfter: top.statusAfter,
    totalAfter: top.totalAfter,
    subtotalAfter: top.subtotalAfter,
    taxAfter: top.taxAfter,
    taxDifference: top.taxDifference,
    balanceAfter: top.balanceAfter,
    resyncs: {
      commission: top.totalAfter != null && roundMoney(top.totalAfter - base.totalBefore) !== 0,
      ledger: false, // known: not read on a sale edit yet
    },
    stockEffect: stockEffectOf(storedRows, lines), // known: the order-owner rows; `saleEdit.byAnswer[x].stock` is the real effect
    saleEdit: { shippedCuts: sale.shippedCuts, byAnswer },
  };
}

/**
 * W-1757: the save's refusal for this body, or null. The policy's verdict first (a consent ask, TOTAL_NOT_FROM_LINES,
 * is not a refusal: the save's 409 opens the consent step), then the save's own credit-limit step on a money edit,
 * through `issuedEditCreditCheck` and `assertIssuedRaiseCredit` on the plain client (reads only).
 */
async function wouldRefuseOf(
  deps: { prisma: PrismaService; entitlements?: EntitlementsService; policies?: PolicyService },
  db: any,
  a: {
    locked: Parameters<typeof issuedEditVerdict>[1];
    edit: Parameters<typeof issuedEditVerdict>[2];
    change: Parameters<typeof issuedEditVerdict>[3];
  },
): Promise<InvoiceEditPreview["refusal"]> {
  const verdict = await issuedEditVerdict(db, a.locked, a.edit, a.change);
  if (verdict.blocked)
    return verdict.blocked.reason === "TOTAL_NOT_FROM_LINES"
      ? null
      : {
          reason: verdict.blocked.reason,
          ...(verdict.blocked.creditedTotal !== undefined
            ? { creditedTotal: verdict.blocked.creditedTotal }
            : {}),
        };
  if (!a.change.money) return null;
  const creditDeps = () => ({
    prisma: deps.prisma,
    entitlements: deps.entitlements ?? { hasFlag: async () => false },
    logger: new Logger("InvoiceEditPreview"),
    policies: deps.policies,
  });
  try {
    const enabled = await issuedEditCreditCheck(creditDeps as any, "ISSUED");
    await assertIssuedRaiseCredit(db, a.locked.invoice, enabled, a.change.newTotal, true);
    return null;
  } catch (e) {
    const body = e instanceof ConflictException ? (e.getResponse() as any) : null;
    if (
      body?.code !== API_ERROR_CODES.CREDIT_LIMIT_EXCEEDED &&
      body?.code !== API_ERROR_CODES.CREDIT_LIMIT_REFUSED
    )
      throw e;
    // The figures are the refusal's own: a hidden figure stays absent (never coerced to NaN).
    return {
      reason: String(body.code),
      ...(typeof body.limit === "number" ? { limit: body.limit } : {}),
      ...(typeof body.exposure === "number" ? { exposure: body.exposure } : {}),
    };
  }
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
