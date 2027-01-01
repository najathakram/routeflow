import {
  BadRequestException,
  Injectable,
  NotFoundException,
  OnModuleInit,
  Optional,
} from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { createReplay } from "../common/create-replay";
import { IdempotencyService } from "../common/idempotency.service";
import { invoiceListOrderBy } from "../invoices/invoice-list-query";
import { assertStaffPaymentMethod } from "../invoices/payment-method-rules";
import { createPaymentRowInTx, type PaymentRecorder } from "../invoices/payment-row-writer";
import { toCollectByCustomer, toCollectState } from "../invoices/to-collect";
import { assertRefsInTenant } from "../common/assert-refs-in-tenant";
import { landedCostTrueUp } from "../common/landed-cost-true-up";
import { billCashOut, withoutBilledPurchases } from "../common/purchase-once";
import { returnedCost } from "../common/returned-cost";
import { packIntrosByProduct } from "../products/pack-intro-undo";
import { aiKeyRefusedException, aiNotAvailableException } from "../common/ai-key-failure";
import { flagUnconfirmedOverReserved } from "../invoices/confirmed-basis";
import { lockBillRows } from "../vendor-bills/bill-locks";
import {
  auditBillEvent,
  staffActor,
  type SupplierAuditActor,
} from "../vendor-bills/supplier-audit";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { PrismaService } from "../prisma/prisma.service";
import {
  calendarDayRange,
  collectedDayOf,
  collectedInPeriod,
  daysLateOn,
  overdueCutoff,
  tenantPeriod,
  type TenantPeriod,
} from "../common/calendar-date";
import { tenantTimeZone } from "../common/tenant-time-zone";
import { readCustomerCreditHeld } from "./customer-credit-held";
import { readBackorderReport } from "./backorder-report";
import type { BackorderReportQueryDto } from "./dto/backorder-report-query.dto";
import type { BulkExpenseRowDto } from "./dto/create-expense.dto";
import {
  CheckStatus,
  InvoiceStatus,
  TxnStatus,
  PaymentStatus,
  CreditNoteStatus,
} from "@prisma/client";
import {
  AGING_BUCKETS,
  AGING_INTERVAL_DAYS,
  agingBucketRanges,
  roundMoney,
  summarizeReceivables,
  sumMoney,
  sumSignedMoney,
  type AgingBucket,
} from "@routeflow/pricing";
import type { ArAgingColumnWire, ArAgingCustomerRowWire } from "@routeflow/types";
import { buildRefundHistory, voidDatedIn } from "./refund-history";
import { loadMoneyReceived } from "../invoices/money-received";
import { paidPayoutsInWindow, paidPayoutsOfNotes, payoutTotal } from "../refunds/refund-reader";
import {
  readReceivables,
  type ReceivableRow,
  type ReceivablesScope,
} from "../receivables/receivables-reader";
import { oldestOverdue, topOwers } from "../receivables/receivables-rank";
import { isOpenCreditNote } from "../credit-notes/sourced-credit-guard";
import {
  ACCRUAL_REVENUE_STATUSES,
  EXCLUDE_OPENING_INVOICES,
  estimateCogs,
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchBadDebtExpense,
  fetchBadDebtTotals,
  fetchCostIndex,
  fetchInvoicedSaleLines,
  fetchProductCostFacts,
  soldProductIds,
} from "../common/invoiced-sales";
import { ListTransactionsDto } from "./dto/list-transactions.dto";
import { RecordPaymentDto } from "./dto/record-payment.dto";
import { BulkMarkPaidDto } from "../vendor-bills/dto/bulk-mark-paid.dto";
import { InvoicePdfService } from "../invoices/invoice-pdf.service";
import { StorageService } from "../storage/storage.service";
import { VendorBillsService } from "../vendor-bills/vendor-bills.service";
import { PlatformConfigService } from "../platform-admin/platform-config.service";
import { AI_SCAN_MAX_TOKENS, firstText } from "../platform-admin/ai-response";
import Anthropic from "@anthropic-ai/sdk";
import { compressDocument } from "../storage/compress.util";
import { IRS_SYSTEM_CATEGORIES } from "./irs-categories.constant";
import {
  CONFIRMED_PAYMENT,
  RECEIVED_METHOD_FILTER,
  splitConfirmed,
  sumConfirmed,
} from "../invoices/payment-predicates";
import { settledDateFilter, settledInPeriodFilter } from "../invoices/settled-date-filter";
import { assertPayable, lockInvoicesForPayment } from "../invoices/invoice-send-guard";
import { statusFromPayments } from "../invoices/invoice-status";
import { counterPay } from "../invoices/counter-payment-guard";
import {
  createPaymentRefGuard,
  withPaymentRefLock,
  type PaymentRefOpts,
} from "../invoices/payment-ref-dedupe";
import { overdueInvoiceCount } from "../invoices/invoice-balance-sql";
import { RECEIVABLE_DRAFT_WHERE } from "../customers/open-balance-basis";
import { confirmedBalance, signedBalance } from "../invoices/invoice-balance-classify";
import { emailedByInvoice } from "../invoices/invoice-send-state";
import { paidInstantOf } from "../common/paid-instant";
import { assertOrderReviewed } from "../orders/offline/order-review-gate";
import { resolveSystemExpenseCategoryInTx } from "./system-expense-category";

@Injectable()
export class BookkeepingService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly invoicePdfService: InvoicePdfService,
    private readonly storage: StorageService,
    private readonly vendorBillsService: VendorBillsService,
    private readonly platformConfig: PlatformConfigService,
    private readonly commissionEngine: CommissionEngineService,
    @Optional() private readonly idempotency?: IdempotencyService,
  ) {}

  async onModuleInit() {
    // These helpers were designed for a single-tenant setup. In multi-tenant
    // mode there is no tenant context at startup, so they would run unscoped
    // across ALL tenants — potentially hanging on large data sets. Skip them
    // at boot; they will be lazily called per-tenant on first request instead.
  }

  /**
   * B440 fix-round finding 2: the accrual-net-sales helpers (invoiced-sales.ts)
   * fail CLOSED on tenant scoping — they take `tenantId: string`, not
   * `string | null`, and put it in every where-clause explicitly rather than
   * relying solely on `forTenant()`'s ambient injection (which silently
   * returns the UNSCOPED client under a null tenant context). Every caller
   * of those helpers resolves its tenantId through here first.
   */
  private requireTenantId(): string {
    const tenantId = this.prisma.getTenantId();
    if (!tenantId) throw new Error("No tenant context for bookkeeping read");
    return tenantId;
  }

  /**
   * SA-1551 (row 38) R2: the scope of one `readReceivables` call on this request. Every receivables figure here (aging,
   * dashboards, summary tiles, the per-customer balance) is read through that ONE reader and summed in
   * `@routeflow/pricing`; `receivables-readers.inventory.spec.ts` fails on a new inline sum.
   */
  private receivablesScope(
    zone: string | null,
    now: Date,
    opts: Pick<ReceivablesScope, "customerIds" | "intervalDays" | "order"> = {},
  ): ReceivablesScope {
    return {
      tenantId: this.requireTenantId(),
      now,
      zone,
      customerIds: opts.customerIds,
      order: opts.order,
      intervalDays: opts.intervalDays,
      tenantContext: { getOrNull: () => this.prisma.getTenantId() ?? null },
    };
  }

  /** Display names for the reader's rows: names only, never a balance (one read for the whole set). */
  private async customerNames(ids: readonly string[]): Promise<Map<string, string>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await this.prisma.forTenant().customer.findMany({
      where: { id: { in: unique } },
      select: { id: true, businessName: true },
    });
    return new Map(rows.map((c) => [c.id, c.businessName]));
  }

  /** W-3675: a report's expenses without the stock purchases that stand as a supplier bill (purchase-once.ts). */
  private countedExpenses<T extends { vendorBillId: string | null; amount: unknown }>(
    expenses: T[],
  ): Promise<T[]> {
    return withoutBilledPurchases(this.prisma.forTenant(), this.requireTenantId(), expenses);
  }

  async findAll(query: ListTransactionsDto) {
    const { status, customerId, dateFrom, dateTo, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;

    // Base filter: exclude drafts and voided invoices
    const where: any = {
      status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] },
    };

    // Map TxnStatus filter values to InvoiceStatus
    if (status === "PAID") {
      where.status = InvoiceStatus.PAID;
    } else if (status === "PARTIAL") {
      where.status = InvoiceStatus.PARTIAL;
    } else if (status === "UNPAID") {
      where.status = { in: [InvoiceStatus.SENT, InvoiceStatus.VIEWED, InvoiceStatus.OVERDUE] };
    }

    if (customerId) where.customerId = customerId;
    if (dateFrom || dateTo) where.issueDate = calendarDayRange(dateFrom, dateTo);

    const [invoices, total] = await Promise.all([
      // census: I invoice list: every issued invoice is a row
      this.prisma.forTenant().invoice.findMany({
        where,
        include: {
          customer: { select: { id: true, businessName: true } },
          // W-2951: every row, as findOne reads them: `splitConfirmed` sums this array.
          payments: { orderBy: { createdAt: "desc" } },
          order: { select: { id: true, orderNumber: true, status: true } },
        },
        skip,
        take: limit,
        // W-2946: a day of invoices ties on issueDate; a page needs a total order.
        orderBy: invoiceListOrderBy(),
      }),
      // census: I invoice list count
      this.prisma.forTenant().invoice.count({ where }),
    ]);

    const data = invoices.map((inv) => {
      // F03/R1: the ledger's paid total counts CONFIRMED (PAID) money only — a
      // DRAFT payment isn't collected, nor is a VOID (bounced) one (P5-12). The
      // rows themselves are still returned unfiltered so the UI can badge them.
      // B421: totalPaid is cash-only — a CREDIT_NOTE or ADVANCE application
      // must not render as cash the tenant collected on this transaction.
      const { cash: paid, creditApplied, advanceApplied } = splitConfirmed(inv.payments);
      let ledgerStatus: TxnStatus;
      if (inv.status === InvoiceStatus.PAID) ledgerStatus = TxnStatus.PAID;
      else if (inv.status === InvoiceStatus.PARTIAL) ledgerStatus = TxnStatus.PARTIAL;
      else ledgerStatus = TxnStatus.UNPAID;
      return {
        id: inv.id,
        status: ledgerStatus,
        customerId: inv.customerId,
        createdAt: inv.issueDate,
        totalOwed: Number(inv.total),
        totalPaid: paid,
        creditApplied,
        advanceApplied,
        customer: inv.customer,
        invoiceNumber: inv.invoiceNumber,
        order: inv.order ?? { orderNumber: inv.invoiceNumber },
        payments: inv.payments,
      };
    });

    return { data, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async findOne(id: string) {
    const inv = await this.prisma.forTenant().invoice.findUnique({
      where: { id },
      include: {
        customer: { select: { id: true, businessName: true, contactName: true } },
        order: { select: { id: true, orderNumber: true, status: true } },
        payments: { orderBy: { createdAt: "desc" } },
      },
    });
    if (!inv) throw new NotFoundException("Transaction not found");
    // F03/R1: the ledger's paid total counts CONFIRMED (PAID) money only — a
    // DRAFT payment isn't collected, nor is a VOID (bounced) one (P5-12). The
    // rows themselves are still returned unfiltered so the UI can badge them.
    // B421: totalPaid is cash-only — a CREDIT_NOTE or ADVANCE application
    // must not render as cash the tenant collected on this transaction.
    const { cash: paid, creditApplied, advanceApplied } = splitConfirmed(inv.payments);
    let ledgerStatus: TxnStatus;
    if (inv.status === InvoiceStatus.PAID) ledgerStatus = TxnStatus.PAID;
    else if (inv.status === InvoiceStatus.PARTIAL) ledgerStatus = TxnStatus.PARTIAL;
    else ledgerStatus = TxnStatus.UNPAID;
    return {
      id: inv.id,
      status: ledgerStatus,
      customerId: inv.customerId,
      createdAt: inv.issueDate,
      totalOwed: Number(inv.total),
      totalPaid: paid,
      creditApplied,
      advanceApplied,
      customer: inv.customer,
      invoiceNumber: inv.invoiceNumber,
      order: inv.order ?? { orderNumber: inv.invoiceNumber },
      payments: inv.payments,
      items: [],
    };
  }

  /**
   * Row 498: the same reference predicate and `payment-ref` lock as the invoice writers (payment-ref-dedupe.ts); this
   * ledger writer has no SA-824 key, so its single payment row is its own attempt.
   */
  recordPayment(id: string, dto: RecordPaymentDto, by: PaymentRecorder, opts?: PaymentRefOpts) {
    return withPaymentRefLock(this.prisma, dto, () => this.writeLedgerPayment(id, dto, by, opts));
  }

  private async writeLedgerPayment(
    id: string,
    dto: RecordPaymentDto,
    by: PaymentRecorder,
    opts?: PaymentRefOpts,
  ) {
    // B1602: CREDIT_NOTE / ADVANCE are written only by the dedicated apply actions (they debit the source balance): refused
    // with the invoice record's message, before any read or write.
    assertStaffPaymentMethod(dto.method, "record");
    // G4: the same end-of-day-close door the office recordPayment uses. The counter scope is read BEFORE the transaction so the
    // shared close lock is its FIRST statement; a non-counter invoice gets null here and every counterPay helper is a no-op.
    const till = await counterPay.scope(this.prisma, id);
    // W-1446 (SA-1326): a payment never issues a DRAFT (B1396), here as on every payment writer. SA-827 / SA-1029's "a DRAFT paid
    // through this ledger path becomes an issued invoice" is retired: a DRAFT is issued only by the send path (which freezes its
    // display units and base words) and by the delivery writer's ruled issue-first path.
    const tz = await tenantTimeZone(this.prisma); // SA-495a: the tenant's due day, for the shared status rule below
    const refGuard = createPaymentRefGuard({ ...dto, invoiceId: id, opts });
    return this.prisma.tenantTransaction(async (tx) => {
      await counterPay.lock(tx, till);
      // Review M5: the reference check comes AFTER the G4 close lock, so the shared close lock stays this transaction's
      // first statement; it is a read, and the `payment-ref` session lock around this transaction serialises same-reference
      // recordings, so a duplicate is still a 409 with nothing written.
      await refGuard.check(tx);
      // SA-404f F1: FIRST lock (Order →) Invoice, so the status read below sees a committed VOID
      // and refuses, instead of writing PAID/PARTIAL back over it.
      await lockInvoicesForPayment(tx, [id]);
      const inv = await tx.invoice.findUnique({
        where: { id },
        // F03/R1: this sum ADVANCES invoice state (the status write below is
        // derived from it), so it counts CONFIRMED (PAID) money only — a DRAFT
        // payment would mark the invoice PAID off money nobody has, and a VOID
        // (bounced) one would wrongly reject a legitimate re-payment (P5-12).
        include: { payments: { where: CONFIRMED_PAYMENT } },
      });
      if (!inv) throw new NotFoundException("Transaction not found");
      // W-1446 (SA-1326) / B1396: the ONE refusal every payment writer uses, judged on the row read under the lock (never a
      // pre-read: an order edit's revert can bring a SENT row back to DRAFT while the page still shows it). A DRAFT, VOID or
      // WRITTEN_OFF invoice is the coded 400 INVOICE_NOT_PAYABLE with its reason, before any write. (B312: a WRITTEN_OFF
      // invoice's `remaining` is still > 0, so without this it would be resurrected as collectible.)
      assertPayable(inv.status);

      if (inv.orderId) await assertOrderReviewed(tx, inv.orderId); // SA-1124 PR-1b: staff money waits for the price review

      // B812: round every monetary write — summing already-rounded payments can
      // still land off-cent in float (0.70 + 0.10 === 0.7999999999999999), which
      // left a fully-paid invoice stuck at PARTIAL and refused every further
      // payment as an overpayment (matches payBillFully's own pattern below).
      const alreadyPaid = roundMoney(inv.payments.reduce((sum, p) => sum + Number(p.amount), 0));
      const totalOwed = Number(inv.total);
      const remaining = roundMoney(totalOwed - alreadyPaid);
      if (remaining <= 0) {
        throw new BadRequestException("Transaction is already fully paid");
      }
      // B801/SA-121: round every monetary write — a sub-cent dto.amount (e.g.
      // 10.005) would otherwise land off-cent in the stored payment.
      const paymentAmount = roundMoney(dto.amount);
      if (paymentAmount > remaining + 0.001) {
        throw new BadRequestException(
          `Payment of ${paymentAmount} exceeds remaining balance of ${roundMoney(remaining).toFixed(2)}`,
        );
      }

      // Counter invoice: the instant is the DATABASE clock read under the lock, and a till-CASH row dated before a standing
      // close is refused DAY_CLOSED_FOR_PAYMENT_DATE. Any other invoice keeps the app clock.
      const paidAt = await counterPay.assertDatedOk(
        tx,
        till,
        inv.orderId,
        { method: dto.method },
        PaymentStatus.PAID,
      );
      const recorded = await createPaymentRowInTx(
        tx,
        {
          invoiceId: id,
          amount: paymentAmount,
          method: dto.method as any,
          reference: dto.reference,
          notes: dto.notes,
          status: PaymentStatus.PAID,
          paidAt,
          checkStatus: dto.method === "CHECK" ? CheckStatus.RECORDED : null,
        },
        by,
      );
      await refGuard.recorded(tx, [recorded?.id], id);
      // W-769: the confirmed basis stays (REG-B11); the unconfirmed rows this real money displaced are flagged
      await flagUnconfirmedOverReserved(
        tx,
        { id, tenantId: inv.tenantId, total: totalOwed },
        recorded.id,
      );

      const totalPaid = roundMoney(alreadyPaid + paymentAmount);
      // W-1446 (SA-1326): one status rule for every payment writer (OVERDUE and the shared tolerance included), as the invoice page
      const newInvStatus = statusFromPayments(
        totalPaid,
        totalOwed,
        inv.dueDate,
        inv.status,
        tz,
        "NOT_PAID",
      );

      const updated = await tx.invoice.update({
        where: { id },
        data: {
          status: newInvStatus,
          ...(newInvStatus === InvoiceStatus.PAID ? { paidAt: new Date() } : {}),
        },
        include: {
          customer: { select: { id: true, businessName: true } },
          payments: { orderBy: { createdAt: "desc" } },
          order: { select: { id: true, orderNumber: true, status: true } },
        },
      });

      // Commission hook: this ledger path creates a PAID payment directly —
      // the accrual's payable must move with the cash in the same tx.
      await this.commissionEngine.syncInvoiceCommissionSafe(id, tx);

      let ledgerStatus: TxnStatus;
      if (updated.status === InvoiceStatus.PAID) ledgerStatus = TxnStatus.PAID;
      else if (updated.status === InvoiceStatus.PARTIAL) ledgerStatus = TxnStatus.PARTIAL;
      else ledgerStatus = TxnStatus.UNPAID;

      // F03/R1: same CONFIRMED basis as findAll/findOne above. B421: cash-only
      // totalPaid, same as findAll/findOne above.
      const {
        cash: paid2,
        creditApplied: creditApplied2,
        advanceApplied: advanceApplied2,
      } = splitConfirmed(updated.payments);
      return {
        id: updated.id,
        status: ledgerStatus,
        customerId: updated.customerId,
        createdAt: updated.issueDate,
        totalOwed: Number(updated.total),
        totalPaid: paid2,
        creditApplied: creditApplied2,
        advanceApplied: advanceApplied2,
        customer: updated.customer,
        invoiceNumber: updated.invoiceNumber,
        order: updated.order ?? { orderNumber: updated.invoiceNumber },
        payments: updated.payments,
      };
    });
  }

  /** B444/B1023: `id` is an Invoice id; the file is the tenant renderer's (forTenant(), so another tenant's id is a 404). */
  async getPdfUrl(id: string): Promise<{ url: string }> {
    const url = await this.invoicePdfService.getOrGenerate(id);
    return { url };
  }

  // ── Expense Categories ──
  async listExpenseCategories() {
    // Include both tenant-specific AND system-wide default categories (tenantId = null).
    // Exclude INVENTORY_PURCHASE — those expenses are handled in the Vendor Bills /
    // Inventory Purchases tab and should never appear in the Other Expenses filter.
    const tenantId = this.prisma.getTenantId();

    // Defensive lazy seed: if this tenant has no system (non-custom) categories,
    // bring in the IRS Schedule C list. Cheap and idempotent.
    if (tenantId) {
      const systemCount = await this.prisma.expenseCategory.count({
        where: { tenantId, isCustom: false },
      });
      if (systemCount === 0) {
        await this.ensureSystemCategories(tenantId);
      }
    }

    const rows = await this.prisma.expenseCategory.findMany({
      where: {
        OR: [{ tenantId }, { tenantId: null }],
        NOT: { code: "INVENTORY_PURCHASE" },
      },
      orderBy: [
        // tenant-specific rows first so they win deduplication
        { tenantId: "desc" },
        { name: "asc" },
      ],
    });

    // Deduplicate by code, keeping the tenant-specific row over any global null-tenant copy
    const seen = new Set<string>();
    return rows.filter((c) => {
      const key = c.code ?? c.id;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  }

  async createExpenseCategory(dto: { name: string; code: string }) {
    return this.prisma.forTenant().expenseCategory.create({
      data: { name: dto.name, code: dto.code, isCustom: true },
    });
  }

  /**
   * Idempotent per-tenant seed of the IRS Schedule C category list.
   * Safe to call multiple times: only inserts codes that don't already
   * exist for this tenant.
   */
  async ensureSystemCategories(tenantId?: string): Promise<{ inserted: number }> {
    const tid = tenantId ?? this.prisma.getTenantId();
    if (!tid) return { inserted: 0 };
    const existing = await this.prisma.expenseCategory.findMany({
      where: { tenantId: tid },
      select: { code: true },
    });
    const have = new Set(existing.map((c) => c.code));
    const toInsert = IRS_SYSTEM_CATEGORIES.filter((c) => !have.has(c.code));
    if (toInsert.length === 0) return { inserted: 0 };
    await this.prisma.expenseCategory.createMany({
      data: toInsert.map((c) => ({
        name: c.name,
        code: c.code,
        isCustom: false,
        tenantId: tid,
      })),
      skipDuplicates: true,
    });
    return { inserted: toInsert.length };
  }

  // ── Mileage Rates ──
  async listMileageRates() {
    return this.prisma.forTenant().mileageRate.findMany({ orderBy: { startDate: "desc" } });
  }

  async createMileageRate(dto: { startDate: string; ratePerUnit: number; unit?: string }) {
    return this.prisma.forTenant().mileageRate.create({
      data: {
        startDate: new Date(dto.startDate),
        ratePerUnit: dto.ratePerUnit,
        unit: dto.unit ?? "MILE",
      },
    });
  }

  async deleteMileageRate(id: string) {
    const rate = await this.prisma.forTenant().mileageRate.findUnique({ where: { id } });
    if (!rate) throw new NotFoundException("Mileage rate not found");
    return this.prisma.forTenant().mileageRate.delete({ where: { id } });
  }

  /** Find the applicable mileage rate for a given date: the most recent rate with startDate <= expenseDate */
  async getApplicableMileageRate(expenseDate: Date, unit = "MILE") {
    return this.prisma.forTenant().mileageRate.findFirst({
      where: { unit, startDate: { lte: expenseDate } },
      orderBy: { startDate: "desc" },
    });
  }

  // ── Expenses ──
  private get expenseInclude() {
    return {
      category: true,
      supplier: { select: { id: true, name: true } },
      customer: { select: { id: true, businessName: true } },
      lineItems: { orderBy: { createdAt: "asc" as const } },
    };
  }

  async listExpenses(query: {
    categoryId?: string;
    supplierId?: string;
    customerId?: string;
    from?: string;
    to?: string;
    type?: string;
    page?: number;
    limit?: number;
  }) {
    const { categoryId, supplierId, customerId, from, to, type, page = 1, limit = 20 } = query;
    const skip = (page - 1) * limit;
    const where: any = { deletedAt: null };
    if (categoryId) {
      where.categoryId = categoryId;
    } else {
      // Exclude inventory-purchase expenses from the general list — they belong in vendor bills
      const invCat = await this.prisma
        .forTenant()
        .expenseCategory.findFirst({ where: { code: "INVENTORY_PURCHASE" } });
      if (invCat) where.NOT = { category: { code: "INVENTORY_PURCHASE" } };
    }
    if (supplierId) where.supplierId = supplierId;
    if (customerId) where.customerId = customerId;
    if (type === "mileage") where.isMileage = true;
    if (type === "itemized") where.isItemized = true;
    if (from || to) where.date = calendarDayRange(from, to);
    const [data, sums] = await Promise.all([
      this.prisma.forTenant().expense.findMany({
        where,
        include: this.expenseInclude,
        skip,
        take: limit,
        orderBy: [{ date: "desc" }, { createdAt: "desc" }, { id: "desc" }],
      }),
      // Count and money for the whole filter, not the page, from one read so they agree.
      this.prisma.forTenant().expense.aggregate({ where, _count: true, _sum: { amount: true } }),
    ]);
    const total = sums._count;
    const totalAmount = roundMoney(Number(sums._sum.amount ?? 0));
    const totalPages = Math.ceil(total / limit);
    return { data, meta: { total, page, limit, totalPages, totalAmount } };
  }

  async createExpense(dto: any, userId: string, idempotencyKey?: string) {
    const replay = createReplay({
      prisma: this.prisma,
      idempotency: this.idempotency,
      key: idempotencyKey,
      scope: "expenseCreate",
      body: dto,
      conflict: {
        code: API_ERROR_CODES.EXPENSE_KEY_CONFLICT,
        idField: "savedExpenseId",
        message:
          "Your first try was saved as an expense, so these changes were not saved. Open your expenses to make them.",
      },
      gone: {
        code: API_ERROR_CODES.EXPENSE_REPLAY_TARGET_REMOVED,
        message:
          "The expense saved from your first try has since been deleted. Start a new expense to enter it again.",
      },
      load: (id) =>
        this.prisma
          .forTenant()
          .expense.findFirst({ where: { id, deletedAt: null }, include: this.expenseInclude }),
    });
    // A replay also finishes a first try that stopped before its supplier bill was made.
    const finish = async (saved: any) => {
      await this.maybeConvertToVendorBill(saved, `expense:${saved.id}`).catch((e) => {
        // Its bill was saved and has since been voided or deleted: the expense stands, no second bill.
        if (e.response?.code !== API_ERROR_CODES.VENDOR_BILL_REPLAY_TARGET_REMOVED) throw e;
      });
      return saved;
    };
    const saved = await replay.before();
    if (saved) return finish(saved);

    const { lineItems, isMileage, isItemized, ...rest } = dto;

    // For mileage expenses, auto-lookup the applicable rate if not provided
    let computedAmount = rest.amount;
    let rateSnapshot = rest.mileageRateSnapshot;
    if (isMileage && rest.distance && !rateSnapshot) {
      const date = new Date(rest.date);
      const rate = await this.getApplicableMileageRate(date, rest.mileageUnit ?? "MILE");
      if (rate) {
        rateSnapshot = Number(rate.ratePerUnit);
        // B781: round every monetary write — distance x a sub-cent rate (e.g. $0.335/mi)
        // lands off-cent in float (3 x 0.335 === 1.0050000000000001).
        computedAmount = roundMoney(Number(rest.distance) * rateSnapshot);
      }
    }

    // For itemized expenses, amount = sum of the ROUNDED line items — each line
    // is rounded below at write time too, so the header total always equals
    // the sum of the stored lines (never a mismatch from summing raw floats).
    const roundedLineItems = isItemized
      ? lineItems?.map((li: any) => ({ ...li, amount: roundMoney(Number(li.amount)) }))
      : undefined;
    if (isItemized && roundedLineItems?.length) {
      computedAmount = roundedLineItems.reduce((s: number, li: any) => s + li.amount, 0);
    }

    // B781: round every monetary write, on every path — including a plain
    // passthrough `rest.amount` and a mileage expense whose rate the CLIENT
    // already snapshotted (the web form always sends mileageRateSnapshot, so
    // the auto-lookup branch above never rounds it there; distance x a
    // sub-cent rate still lands off-cent in float either way).
    computedAmount = roundMoney(Number(computedAmount));

    await assertRefsInTenant(this.prisma, {
      expenseCategoryIds: [rest.categoryId],
      supplierIds: [rest.supplierId],
      customerIds: [rest.customerId],
    });

    const args = {
      data: {
        categoryId: rest.categoryId ?? null,
        supplierId: rest.supplierId ?? null,
        customerId: rest.customerId ?? null,
        amount: computedAmount,
        date: new Date(rest.date),
        description: rest.description,
        paymentMethod: rest.paymentMethod,
        notes: rest.notes,
        referenceNumber: rest.referenceNumber,
        performedById: userId,
        isItemized: isItemized ?? false,
        isMileage: isMileage ?? false,
        isBillable: rest.isBillable ?? false,
        employeeName: rest.employeeName,
        mileageUnit: rest.mileageUnit,
        distance: rest.distance ?? null,
        mileageRateSnapshot: rateSnapshot ?? null,
        ...(isItemized && roundedLineItems?.length
          ? {
              lineItems: {
                create: roundedLineItems.map((li: any) => ({
                  account: li.account,
                  notes: li.notes,
                  amount: li.amount,
                  tenantId: this.prisma.getTenantId(), // nested creates bypass forTenant() extension
                })),
              },
            }
          : {}),
      },
      include: this.expenseInclude,
    };
    const write = (db: any) => db.expense.create(args);
    const expense: any = idempotencyKey
      ? await this.prisma.tenantTransaction((tx) => replay.inTx(tx, () => write(tx)))
      : await write(this.prisma.forTenant());
    if (expense.twin) return finish(await replay.replay(expense.twin));
    await this.maybeConvertToVendorBill(expense, idempotencyKey && `expense:${expense.id}`);
    return expense;
  }

  async bulkCreateExpenses(rows: BulkExpenseRowDto[], userId: string) {
    let created = 0;
    let replayed = 0;
    const errors: string[] = [];
    const failed: { rowKey?: string; code?: string; savedExpenseId?: string }[] = [];
    // One after another: a keyed row holds a connection for its own transaction.
    for (const { rowKey, ...dto } of rows) {
      try {
        const row: { replayed?: boolean } = await this.createExpense(dto, userId, rowKey);
        if (row.replayed) replayed++;
        else created++;
      } catch (e: any) {
        errors.push(e?.message ?? "Unknown error");
        const { code, savedExpenseId } = e?.response ?? {};
        failed.push({ rowKey, code, savedExpenseId });
      }
    }
    return { created, replayed, errors, failed };
  }

  async updateExpense(id: string, dto: any) {
    const existing = await this.prisma.forTenant().expense.findFirst({
      where: { id, deletedAt: null },
      select: { id: true, status: true, receivedAt: true, paidAt: true, vendorBillId: true },
    });
    if (!existing) throw new NotFoundException("Expense not found");

    const statusPatch = this.buildStatusPatch(existing, dto);
    await assertRefsInTenant(this.prisma, { expenseCategoryIds: [dto.categoryId] });

    const updated = await this.prisma.forTenant().expense.update({
      where: { id },
      data: {
        // SA-121/B801: round every monetary write.
        ...(dto.amount != null && { amount: roundMoney(dto.amount) }),
        ...(dto.date && { date: new Date(dto.date) }),
        ...(dto.description !== undefined && { description: dto.description }),
        ...(dto.notes !== undefined && { notes: dto.notes }),
        ...(dto.referenceNumber !== undefined && { referenceNumber: dto.referenceNumber }),
        ...(dto.isBillable !== undefined && { isBillable: dto.isBillable }),
        ...(dto.employeeName !== undefined && { employeeName: dto.employeeName }),
        ...(dto.categoryId !== undefined && { categoryId: dto.categoryId }),
        ...statusPatch,
      },
      include: this.expenseInclude,
    });
    await this.maybeConvertToVendorBill(updated);
    return updated;
  }

  /**
   * Derive the {status, receivedAt, paidAt} patch from an update DTO.
   * Auto-stamps timestamps on first transition into RECEIVED or PAID.
   */
  private buildStatusPatch(
    existing: { status: string; receivedAt: Date | null; paidAt: Date | null },
    dto: { status?: string; receivedAt?: string | Date | null; paidAt?: string | Date | null },
  ): { status?: string; receivedAt?: Date | null; paidAt?: Date | null } {
    const patch: { status?: string; receivedAt?: Date | null; paidAt?: Date | null } = {};
    if (dto.status && dto.status !== existing.status) {
      patch.status = dto.status;
      if (dto.status === "RECEIVED" && !existing.receivedAt) patch.receivedAt = new Date();
      if (dto.status === "PAID") {
        if (!existing.receivedAt) patch.receivedAt = new Date();
        if (!existing.paidAt) patch.paidAt = new Date();
      }
    }
    if (dto.receivedAt !== undefined) {
      patch.receivedAt = dto.receivedAt ? new Date(dto.receivedAt as string) : null;
    }
    if (dto.paidAt !== undefined) {
      patch.paidAt = dto.paidAt ? new Date(dto.paidAt as string) : null;
    }
    return patch;
  }

  /** Bulk status transition — used by the expenses-page selection action bar. */
  async batchUpdateExpenseStatus(
    ids: string[],
    status: "PENDING" | "RECEIVED" | "PAID" | "VOID",
  ): Promise<{ updated: number; failed: { id: string; reason: string }[] }> {
    const failed: { id: string; reason: string }[] = [];
    let updated = 0;
    for (const id of ids) {
      try {
        await this.updateExpense(id, { status });
        updated++;
      } catch (e: any) {
        failed.push({ id, reason: e?.message ?? "unknown" });
      }
    }
    return { updated, failed };
  }

  /**
   * Bulk "mark paid" — each eligible id gets one full-remaining `BillPayment`
   * through the SAME ledger every other payment writes (no special status
   * jump straight to PAID). Follows the vendor-bills `bulkDelete`
   * partition-and-report convention: eligibility is precomputed, an
   * ineligible id is reported in `skipped`, never thrown.
   *
   * `ids` may be VendorBill ids (the vendor-bills list) or Expense ids (the
   * expenses list). Landmine 2: `Expense.vendorBillId` is a bare unique
   * column with no Prisma relation, so a bill-linked expense needs a manual
   * second lookup — marking it paid pays off the underlying BILL (the money
   * side) via the same ledger, while `updateExpense`/`buildStatusPatch` still
   * stamps the expense's own status/receivedAt/paidAt exactly as before. An
   * unlinked expense has no bill ledger to pay against, so it just flips
   * status — unchanged from what `batchUpdateExpenseStatus` already does.
   */
  async bulkMarkPaid(
    dto: BulkMarkPaidDto,
    performedById?: string,
  ): Promise<{
    paid: number;
    totalAmount: number;
    skipped: { id: string; billNumber: string; reason: string }[];
  }> {
    const ids = Array.from(new Set(dto.ids));
    const paidAt = paidInstantOf(dto.paidAt, await tenantTimeZone(this.prisma)); // SA-943: tenant-local day, today = now
    const skipped: { id: string; billNumber: string; reason: string }[] = [];
    let paid = 0;
    let totalAmount = 0;

    if (ids.length === 0) return { paid, totalAmount, skipped };

    // Identity only — the money side (status/owed/paid) is re-read inside
    // payBillFully's transaction, never carried over from this snapshot.
    const bills = await this.prisma.forTenant().vendorBill.findMany({
      where: { id: { in: ids } },
      select: { id: true, billNumber: true },
    });
    const billsById = new Map(bills.map((b) => [b.id, b]));

    // Whatever didn't resolve to a bill might be an expense (landmine 2).
    const expenseIds = ids.filter((id) => !billsById.has(id));
    const expenses = expenseIds.length
      ? await this.prisma.forTenant().expense.findMany({
          where: { id: { in: expenseIds }, deletedAt: null },
          select: { id: true, status: true, vendorBillId: true },
        })
      : [];
    const expensesById = new Map(expenses.map((e) => [e.id, e]));

    for (const id of ids) {
      try {
        const bill = billsById.get(id);
        if (bill) {
          const result = await this.payBillFully(bill.id, dto, paidAt, staffActor(performedById));
          if (result.ok) {
            paid++;
            totalAmount = roundMoney(totalAmount + result.amount);
          } else {
            skipped.push({ id: bill.id, billNumber: bill.billNumber, reason: result.reason });
          }
          continue;
        }

        const expense = expensesById.get(id);
        if (!expense) {
          skipped.push({ id, billNumber: "", reason: "Not found" });
          continue;
        }

        if (expense.vendorBillId) {
          const linkedBill = await this.prisma.forTenant().vendorBill.findFirst({
            where: { id: expense.vendorBillId },
            select: { id: true, billNumber: true },
          });
          if (!linkedBill) {
            skipped.push({ id, billNumber: "", reason: "Linked bill not found" });
            continue;
          }
          const result = await this.payBillFully(
            linkedBill.id,
            dto,
            paidAt,
            staffActor(performedById),
          );
          if (!result.ok) {
            skipped.push({ id, billNumber: linkedBill.billNumber, reason: result.reason });
            continue;
          }
          // Bill is paid through the ledger; keep the expense's own status
          // truthful too — buildStatusPatch's auto-stamping is untouched.
          await this.updateExpense(expense.id, { status: "PAID" });
          paid++;
          totalAmount = roundMoney(totalAmount + result.amount);
          continue;
        }

        // Unlinked expense — no bill ledger to pay against. Unchanged from
        // batchUpdateExpenseStatus: flip status, no BillPayment row.
        await this.updateExpense(expense.id, { status: "PAID" });
        paid++;
      } catch (e: any) {
        skipped.push({ id, billNumber: "", reason: e?.message ?? "Unknown error" });
      }
    }

    return { paid, totalAmount, skipped };
  }

  /**
   * Full-remaining payment for one bill — the exact math `recordPayment`
   * uses (`newPaid >= totalOwed - 0.001 ? PAID : PARTIAL`), so a bulk
   * mark-paid bill reaches the same state a manual full payment would.
   * Landmine 1: eligibility is `totalOwed − totalPaid > 0.001`, arithmetic
   * only — VendorBillStatus.PARTIAL is overloaded (short-received OR
   * part-paid) so it is never trusted here, only used to exclude VOID.
   *
   * The bill is re-read INSIDE the transaction and what it already owes is
   * totalled off the BillPayment ledger (exactly as `recordPayment` does),
   * never off the caller's pre-loop snapshot: one request can reach the same
   * bill twice — a bill id AND the expense linked to it — and a stale
   * `totalPaid` would write a second full payment against a bill this very
   * loop just settled, leaving the ledger double what the column says.
   */
  private async payBillFully(
    billId: string,
    dto: BulkMarkPaidDto,
    paidAt: Date,
    actor: SupplierAuditActor,
  ): Promise<{ ok: true; amount: number } | { ok: false; reason: string }> {
    return this.prisma.tenantTransaction(async (tx) => {
      // B285: lock the bill before reading its payments (a concurrent payment/void otherwise
      // leaves this write planning from a stale balance).
      await lockBillRows(tx, this.prisma.getTenantId(), [billId]);
      const bill = await tx.vendorBill.findUnique({
        where: { id: billId },
        include: { payments: true },
      });
      if (!bill) return { ok: false as const, reason: "Bill not found" };
      if (bill.status === "VOID") return { ok: false as const, reason: "Bill is void" };

      const alreadyPaid = roundMoney(
        (bill.payments ?? []).reduce((s: number, p: any) => s + Number(p.amount), 0),
      );
      const remaining = roundMoney(Number(bill.totalOwed) - alreadyPaid);
      if (remaining <= 0.001) return { ok: false as const, reason: "No outstanding balance" };

      const payment = await tx.billPayment.create({
        data: {
          vendorBillId: bill.id,
          amount: remaining,
          method: dto.method,
          reference: dto.reference,
          paidAt,
        },
      });
      const newPaid = roundMoney(alreadyPaid + remaining);
      const newStatus = newPaid >= Number(bill.totalOwed) - 0.001 ? "PAID" : "PARTIAL";
      const updated = await tx.vendorBill.update({
        where: { id: bill.id },
        data: { totalPaid: newPaid, status: newStatus as any },
      });
      // W-1504 R8: `bill` was read under the row lock above.
      await auditBillEvent(tx, {
        tenantId: this.prisma.getTenantId(),
        action: "supplier-bill.payment-recorded",
        bill,
        actor,
        before: bill,
        after: updated,
        refs: [{ type: "BillPayment", id: payment.id }],
      });

      return { ok: true as const, amount: remaining };
    });
  }

  async deleteExpense(id: string) {
    return this.prisma
      .forTenant()
      .expense.update({ where: { id }, data: { deletedAt: new Date() } });
  }

  // ── Expense Receipt Management ─────────────────────────────────────────────

  async getExpense(id: string) {
    return this.findExpenseOrThrow(id);
  }

  private async findExpenseOrThrow(id: string) {
    const expense = await this.prisma.forTenant().expense.findFirst({
      where: { id, deletedAt: null },
      include: this.expenseInclude,
    });
    if (!expense) throw new NotFoundException("Expense not found");
    return expense;
  }

  async uploadExpenseReceipt(
    id: string,
    buffer: Buffer,
    originalName: string,
    mimeType: string,
  ): Promise<{ url: string }> {
    await this.findExpenseOrThrow(id);

    const compressed = await compressDocument(buffer, mimeType);
    const key = `expenses/${id}/receipt.${compressed.ext}`;
    await this.storage.upload(key, compressed.buffer, compressed.mimeType);

    await this.prisma.forTenant().expense.update({
      where: { id },
      data: {
        receiptKey: key,
        receiptOriginalName: originalName,
        receiptMimeType: compressed.mimeType,
      },
    });

    const url = await this.storage.presignedUrl(key);
    return { url };
  }

  async getExpenseReceiptUrl(id: string): Promise<{ url: string }> {
    const expense = await this.findExpenseOrThrow(id);
    if (!expense.receiptKey) throw new NotFoundException("No receipt uploaded for this expense");
    const url = await this.storage.presignedUrl(expense.receiptKey);
    return { url };
  }

  async deleteExpenseReceipt(id: string): Promise<{ success: boolean }> {
    const expense = await this.findExpenseOrThrow(id);
    if (!expense.receiptKey) throw new NotFoundException("No receipt to delete");
    await this.storage.delete(expense.receiptKey);
    await this.prisma.forTenant().expense.update({
      where: { id },
      data: { receiptKey: null, receiptOriginalName: null, receiptMimeType: null },
    });
    return { success: true };
  }

  async extractExpenseItems(id: string) {
    // SA-1102 A-4 M3: tenant first. A tenantless call is refused before any read, so a request id is never looked up
    // in another business and a 404 cannot tell the caller whether it exists anywhere.
    this.platformConfig.requireAiTenant();
    const expense = await this.findExpenseOrThrow(id);
    if (!expense.receiptKey)
      throw new BadRequestException("Upload a receipt first before extracting items");

    // Fetch receipt from storage
    const receiptBuffer = await this.storage.download(expense.receiptKey);
    const mimeType = (expense as any).receiptMimeType ?? "image/jpeg";

    // SA-1102 A-1: one entry for every AI call: a business is required, a receipt scan runs on RouteFlow's key (a
    // business key is for bill scans only), the monthly budget is checked, and the model comes back with it.
    // SA-1035: the model is read once; the call and both usage records use this one value. Sonnet (no picker).
    const { key: apiKey, model } = await this.platformConfig.prepareAiCall("receipt_scan");
    // F-1102-T: no key at all is not something the business can set up; it reads as "not available right now".
    if (!apiKey) throw aiNotAvailableException();
    const anthropic = new Anthropic({ apiKey });
    const base64 = receiptBuffer.toString("base64");
    const isPdf = mimeType === "application/pdf";

    const fileBlock = isPdf
      ? ({
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: base64 },
        } as any)
      : { type: "image", source: { type: "base64", media_type: mimeType, data: base64 } };

    let response: Anthropic.Message;
    try {
      response = await anthropic.messages.create({
        model,
        max_tokens: AI_SCAN_MAX_TOKENS,
        messages: [
          {
            role: "user",
            content: [
              fileBlock,
              {
                type: "text",
                text: `Extract all line items from this receipt/invoice. Return valid JSON only:\n{"vendor":"...","date":"YYYY-MM-DD or null","total":0.00,"items":[{"description":"...","qty":1,"unitCost":0.00,"amount":0.00}]}`,
              },
            ],
          },
        ],
      });
    } catch (err) {
      await this.platformConfig.recordAiUsage({
        tenantId: this.prisma.getTenantId(),
        feature: "ocr.expense_receipt",
        model,
        success: false,
      });
      // F-1102-T: a receipt scan always runs on RouteFlow's key, so a refusal reads as "not available right now".
      const status = (err as { status?: number })?.status;
      if (status === 401 || status === 403) throw aiKeyRefusedException("routeflow");
      throw err;
    }

    // The call succeeded, so the spend is real — record it even if parsing
    // the response fails below.
    await this.platformConfig.recordAiUsage({
      tenantId: this.prisma.getTenantId(),
      feature: "ocr.expense_receipt",
      model,
      inputTokens: response.usage?.input_tokens ?? 0,
      outputTokens: response.usage?.output_tokens ?? 0,
    });

    let parsed: any = {};
    try {
      // The answer is the first text block (a thinking block may come first); none at all is a failed read, not an
      // empty receipt.
      const text = firstText(response.content);
      if (text === null) throw new Error("no text block");
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      parsed = jsonMatch ? JSON.parse(jsonMatch[0]) : {};
    } catch {
      throw new BadRequestException("Could not parse receipt — please check the image quality");
    }

    const items: any[] = parsed.items ?? [];
    // B801: round every monetary write — an OCR-extracted amount (or a
    // distance/rate-style value) can land off-cent in float, exactly like
    // B781's mileage/itemized case. Round each line here, once, and reuse the
    // SAME rounded value for both the stored line and the header total below,
    // so the header always equals the sum of the stored lines.
    const roundedAmounts = items.map((item: any) =>
      roundMoney(Number(item.amount ?? item.unitCost ?? 0)),
    );

    // Replace existing line items with extracted ones
    await this.prisma.forTenant().expenseLineItem.deleteMany({ where: { expenseId: id } });
    if (items.length > 0) {
      await this.prisma.forTenant().expenseLineItem.createMany({
        data: items.map((item: any, idx: number) => ({
          expenseId: id,
          account: item.description ?? "Item",
          notes: null,
          amount: roundedAmounts[idx],
          unitCost: item.unitCost != null ? Number(item.unitCost) : null,
          qty: item.qty != null ? Number(item.qty) : null,
        })),
      });
    }

    const totalFromItems = roundMoney(roundedAmounts.reduce((s: number, a: number) => s + a, 0));

    const updated = await this.prisma.forTenant().expense.update({
      where: { id },
      data: {
        isItemized: items.length > 0,
        ...(totalFromItems > 0 && { amount: totalFromItems }),
        ...(parsed.vendor && !(expense as any).description ? { description: parsed.vendor } : {}),
      },
      include: this.expenseInclude,
    });

    return updated;
  }

  // ── Inventory Purchase Auto-Routing ────────────────────────────────────────

  /** `billKey` makes two conversions of one keyed expense the same bill. */
  private async maybeConvertToVendorBill(expense: any, billKey?: string): Promise<void> {
    if (!expense.categoryId) return;
    const category = await this.prisma
      .forTenant()
      .expenseCategory.findUnique({ where: { id: expense.categoryId } });
    if (!category || category.code !== "INVENTORY_PURCHASE") return;
    if (expense.vendorBillId) return; // already converted

    const lineItems = await this.prisma
      .forTenant()
      .expenseLineItem.findMany({ where: { expenseId: expense.id } });

    const body = {
      requireSupplier: false,
      supplierId: expense.supplierId ?? undefined,
      totalOwed: Number(expense.amount),
      billDate: expense.date?.toISOString(),
      notes: expense.description ?? undefined,
      items: lineItems.map((li) => ({
        description: li.account,
        qty: li.qty != null ? Number(li.qty) : 1,
        unitCost: li.unitCost != null ? Number(li.unitCost) : Number(li.amount),
        productId: (li as any).productId ?? undefined,
      })),
    };
    const bill = await this.vendorBillsService.create(body, undefined, billKey);

    await this.prisma.forTenant().expense.update({
      where: { id: expense.id },
      data: { vendorBillId: bill.id },
    });
  }

  async ensureInventoryPurchaseCategory(): Promise<void> {
    // W-1894: reuse a business's own "Inventory Purchase" category instead of a unique-name P2002.
    await resolveSystemExpenseCategoryInTx(this.prisma.forTenant(), {
      code: "INVENTORY_PURCHASE",
      name: "Inventory Purchase",
    });
  }

  /** Convert any pre-existing INVENTORY_PURCHASE expenses that were never turned into vendor bills. */
  async backfillInventoryPurchaseExpenses(): Promise<void> {
    const category = await this.prisma
      .forTenant()
      .expenseCategory.findFirst({ where: { code: "INVENTORY_PURCHASE" } });
    if (!category) return;
    const unconverted = await this.prisma.forTenant().expense.findMany({
      where: { categoryId: category.id, vendorBillId: null, deletedAt: null },
    });
    for (const expense of unconverted) {
      await this.maybeConvertToVendorBill(expense).catch(() => {});
    }
  }

  // ── P&L Report ──
  /**
   * B440: revenue is accrual net sales (issued, non-void/draft, net of
   * credit notes and external refunds — see `fetchAccrualNetSales`), never
   * cash. COGS is estimated from the SAME accrual invoice set as revenue
   * (ACCRUAL_REVENUE_STATUSES, windowed on issueDate — one collection with
   * revenue, L-119) so both sides of gross profit share a basis. Each line
   * is costed at its pieces × the product's point-in-time average cost at the
   * invoice's issueDate (invoice lines carry no cost of their own;
   * `StockMovement type:"SALE"` rows are a stock-ledger record, not a COGS source — see common/invoiced-sales.ts).
   * W-2565: goods back on the shelf on a credit memo or a refund come out of
   * COGS in the memo's or refund's month (`returnedCost`). No tobacco exclusion here: accounting records
   * always reflect real financials. B456: `netProfit` also subtracts `badDebtExpense` — the
   * unpaid balance of any invoice WRITTEN_OFF in this window — a cost
   * `revenue` (WRITTEN_OFF *is* revenue at issue) makes necessary the
   * instant it's counted.
   */
  async getProfitAndLoss(from?: string, to?: string) {
    const { zone, period, fromDate, toDate } = await this.reportPeriod(from, to);
    const window = { gte: fromDate, lte: toDate };
    const tenantId = this.requireTenantId();

    const [netSales, cogsLines, expenses, badDebtExpense, landedCostTrueUpAmount, returned] =
      await Promise.all([
        fetchAccrualNetSales(this.prisma.forTenant(), tenantId, window, { timeZone: zone }),
        fetchInvoicedSaleLines(this.prisma.forTenant(), {
          from: fromDate,
          to: toDate,
          dateBasis: "issueDate",
          status: ACCRUAL_REVENUE_STATUSES,
        }),
        this.prisma
          .forTenant()
          .expense.findMany({
            where: { deletedAt: null, date: { gte: fromDate, lte: toDate } },
            include: { category: true },
          })
          .then((rows) => this.countedExpenses(rows)),
        fetchBadDebtExpense(this.prisma.forTenant(), tenantId, window, { timeZone: zone }),
        landedCostTrueUp(this.prisma.forTenant(), { from: fromDate, to: toDate }),
        returnedCost(this.prisma.forTenant(), { from: fromDate, to: toDate, timeZone: zone }),
      ]);

    const revenue = netSales.net;
    const productIds = soldProductIds(cogsLines);
    const [costIndex, costFacts, intros] = await Promise.all([
      // effectiveAt is a real instant: as of the last moment of the tenant's last day
      fetchCostIndex(
        this.prisma.forTenant(),
        productIds,
        new Date(period.instants.lt.getTime() - 1),
      ),
      fetchProductCostFacts(this.prisma.forTenant(), productIds),
      packIntrosByProduct(this.prisma.forTenant(), productIds),
    ]);
    const cogs = sumSignedMoney([
      roundMoney(estimateCogs(cogsLines, costIndex, costFacts, intros)),
      landedCostTrueUpAmount,
      -returned,
    ]);
    const grossProfit = roundMoney(revenue - cogs);
    const opEx = roundMoney(expenses.reduce((s, e) => s + Number(e.amount), 0));
    const netProfit = roundMoney(grossProfit - opEx - badDebtExpense);

    const byCategory = expenses.reduce((acc: any, e) => {
      const cat = e.category?.name ?? "Uncategorized";
      acc[cat] = (acc[cat] ?? 0) + Number(e.amount);
      return acc;
    }, {});

    return {
      revenue,
      grossRevenue: netSales.gross,
      creditNotes: netSales.creditNotes,
      externalRefunds: netSales.externalRefunds,
      cogs,
      landedCostTrueUp: landedCostTrueUpAmount,
      returnedCost: returned,
      grossProfit,
      operatingExpenses: opEx,
      badDebtExpense,
      netProfit,
      netMarginPct: revenue > 0 ? (netProfit / revenue) * 100 : 0,
      expensesByCategory: byCategory,
      period: { from: fromDate, to: toDate },
    };
  }

  // ── AR Aging Report ──
  /** @deprecated Use getArAgingInvoices() instead — this now delegates to it */
  async getArAging() {
    return this.getArAgingInvoices();
  }

  // ── Cash Flow ──
  async getCashFlow(from?: string, to?: string) {
    // W-3064: money in and out on the business's own days. `Expense.date` is a calendar day, a refund's `refundedAt` a
    // real moment, and the payment dates hold either (collectedInPeriod).
    const { period, fromDate, toDate } = await this.reportPeriod(from, to);

    const money = await loadMoneyReceived(this.prisma.forTenant()); // W-2567
    const [payments, expenses, bills, supplierCredits, payouts] = await Promise.all([
      this.prisma.forTenant().invoicePayment.findMany({
        where: money.where(settledInPeriodFilter(period)),
        orderBy: { paidAt: "asc" },
      }),
      this.prisma.forTenant().expense.findMany({
        where: { deletedAt: null, date: { gte: fromDate, lte: toDate } },
        orderBy: { date: "asc" },
      }),
      // SA-814n / B288: cash out to suppliers is what left the operator's hand. A CREDIT_NOTE BillPayment is a
      // DRAW of on-account credit (not new money: the credit was counted when it was created, below), so it is
      // excluded exactly as RECEIVED_METHOD_FILTER excludes a credit-note application on the money-in side.
      // Payments on VOID bills stay counted: the cash really left (B288 makes a paid bill unvoidable anyway).
      this.prisma.forTenant().billPayment.findMany({
        where: { OR: collectedInPeriod("paidAt", period), method: RECEIVED_METHOD_FILTER },
        orderBy: { paidAt: "asc" },
      }),
      // The other half: a SupplierCredit is cash that left on an overpayment or a move-to-credit, counted on
      // its `receivedAt` (a moved payment keeps the original payment's date, so cash out does not move).
      // ASSUMPTION: SupplierCredit has no origin field, so every credit is cash-origin (recordSupplierPayment's
      // excess and move-to-credit are its only writers); a CREDIT_NOTE-method credit is excluded as a guard.
      this.prisma.forTenant().supplierCredit.findMany({
        where: { OR: collectedInPeriod("receivedAt", period), method: RECEIVED_METHOD_FILTER },
        orderBy: { receivedAt: "asc" },
      }),
      // SA-1552 R1 + W-2567: credit paid out is money out. A plain deposit's payout stays out while B441 stands (its cash
      // in is not counted either).
      paidPayoutsInWindow(this.prisma.forTenant(), this.requireTenantId(), {
        from: period.instants.gte,
        to: period.instants.lt,
      }).then((rows) =>
        rows.filter((r) => r.sourceKind === "CREDIT_NOTE" || r.advancePayment?.sourcePaymentId),
      ),
    ]);

    // W-3675: a payment on an expense's own bill is money the expense above already counts
    const billsOut = await billCashOut(this.prisma.forTenant(), this.requireTenantId(), bills);

    const totalIn = payments.reduce((s, p) => s + money.amountOf(p), 0);
    const totalOut =
      expenses.reduce((s, e) => s + Number(e.amount), 0) +
      billsOut +
      supplierCredits.reduce((s, c) => s + Number(c.amount), 0) +
      payoutTotal(payouts);
    return {
      totalIn,
      totalOut,
      netCashFlow: totalIn - totalOut,
      period: { from: fromDate, to: toDate },
    };
  }

  async getSummary() {
    const now = new Date();
    const tz = await tenantTimeZone(this.prisma); // SA-488: the tenant's due day
    const month = tenantPeriod("month", tz, now); // SA-906: this month to date on the tenant's own calendar
    const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);

    const money = await loadMoneyReceived(this.prisma.forTenant()); // W-2567
    const [netSales, receivables, paymentsThisWeek, overdueCount] = await Promise.all([
      // B440: totalRevenue is accrual net sales (this month to date), never
      // a cash/paidAt-windowed aggregate.
      fetchAccrualNetSales(this.prisma.forTenant(), this.requireTenantId(), this.windowOf(month), {
        timeZone: tz,
      }),
      // SA-1551 R2: what is owed is the one reader's `owed` (CONFIRMED payments only, each invoice clamped at 0), the
      // same figure as getMobileDashboard and getFinanceDashboard's aging total.
      readReceivables(this.prisma, this.receivablesScope(tz, now)),
      // F03/R1/T-B11s + W-2567: money received (CONFIRMED only), on the settledAt ?? paidAt basis (M2).
      money.total(settledDateFilter({ gte: sevenDaysAgo, lte: now })),
      // SA-770 (row 294): overdue = past its due day AND a balance is owed (the one SQL predicate),
      // so an overpaid or exactly-paid invoice that is not yet PAID is not counted.
      overdueInvoiceCount(this.prisma, this.requireTenantId(), overdueCutoff(now, tz), {
        statuses: [
          InvoiceStatus.SENT,
          InvoiceStatus.VIEWED,
          InvoiceStatus.PARTIAL,
          InvoiceStatus.OVERDUE,
        ],
      }),
    ]);

    // SA-770 row 310: each open invoice adds its CLAMPED balance (summed in cents by @routeflow/pricing)
    const outstandingReceivables = receivables.summary.owed;

    return {
      totalRevenue: netSales.net,
      grossRevenue: netSales.gross,
      creditNotes: netSales.creditNotes,
      externalRefunds: netSales.externalRefunds,
      outstandingReceivables,
      paymentsThisWeek,
      overdueCount,
    };
  }

  // ── Mobile Analytics Dashboard ──
  /**
   * Returns the six KPI numbers the mobile analytics screen needs.
   * Uses current calendar year as the aggregation window.
   */
  async getMobileDashboard() {
    const tz = await tenantTimeZone(this.prisma); // SA-906: the tenant's own year
    const year = tenantPeriod("year", tz);
    const startOfYear = year.days.gte;
    const window = this.windowOf(year);
    const tenantId = this.requireTenantId();

    const money = await loadMoneyReceived(this.prisma.forTenant()); // W-2567
    const [invoiceAgg, totalCollected, expenseAgg, receivables, netSales, badDebtExpense] =
      await Promise.all([
        // Total invoiced (YTD, non-draft/void)
        // census: X YTD total invoiced is sales
        this.prisma.forTenant().invoice.aggregate({
          where: {
            ...EXCLUDE_OPENING_INVOICES,
            issueDate: { gte: startOfYear },
            status: {
              notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF],
            },
          },
          _sum: { total: true },
        }),
        // Total collected (YTD): money received (W-2567), CONFIRMED only (F03), settledAt ?? paidAt (M2)
        money.total(settledInPeriodFilter(year)),
        // Total expenses (YTD). W-3675: every one, a stock purchase too: this screen has no cost of goods.
        this.prisma.forTenant().expense.aggregate({
          where: { deletedAt: null, date: { gte: startOfYear } },
          _sum: { amount: true },
        }),
        // Outstanding receivables: the one reader's `owed` (SA-1551 R2), the same figure as getSummary
        readReceivables(this.prisma, this.receivablesScope(tz, new Date())),
        // B440: revenue = accrual net sales, never totalCollected.
        fetchAccrualNetSales(this.prisma.forTenant(), tenantId, window, { timeZone: tz }),
        // B456: an invoice WRITTEN_OFF this year is a P&L expense the instant
        // its total counts as revenue (ACCRUAL_REVENUE_STATUSES includes
        // WRITTEN_OFF).
        fetchBadDebtExpense(this.prisma.forTenant(), tenantId, window, { timeZone: tz }),
      ]);

    const totalInvoiced = Number(invoiceAgg._sum.total ?? 0);
    const totalExpenses = Number(expenseAgg._sum.amount ?? 0);
    const totalOutstanding = receivables.summary.owed;

    return {
      revenue: netSales.net,
      expenses: totalExpenses,
      netIncome: roundMoney(netSales.net - totalExpenses - badDebtExpense),
      totalInvoiced,
      totalCollected,
      totalOutstanding,
    };
  }

  /** The period as the readers' calendar-day window (`gte` stamp .. last ms of the `to` day). */
  private windowOf(p: TenantPeriod) {
    return { gte: p.days.gte, lte: new Date(p.days.lt.getTime() - 1) };
  }

  /**
   * SA-906 / W-728: the tenant's own period for a report. The zone is resolved ONCE per report (SA-488); `from`/`to` are
   * the client's days, defaulting to the tenant's year to date (or all time). `fromDate`/`toDate` are the CALENDAR-DATE column
   * window (UTC-midnight stamps, no zone shift; `toDate` = the last millisecond of the `to` day); the readers take `zone` and
   * derive the real-instant window themselves (credits, refunds, write-offs).
   */
  private async reportPeriod(from?: string, to?: string, opts?: { allTime?: boolean }) {
    const zone = await tenantTimeZone(this.prisma);
    const period = tenantPeriod(
      { fromDay: opts?.allTime && !from ? "1970-01-01" : from, toDay: to },
      zone,
    );
    return {
      zone,
      period,
      fromDate: period.days.gte,
      toDate: new Date(period.days.lt.getTime() - 1),
    };
  }

  // ── Finance Dashboard ──
  async getFinanceDashboard() {
    const now = new Date();
    const tz = await tenantTimeZone(this.prisma); // SA-488: the tenant's due day
    // SA-906: the sales periods are the TENANT's own (zone, once per report); getPeriodSummary resolves each kind
    const yearPeriod = tenantPeriod("year", tz, now);
    const startOfYear = yearPeriod.days.gte;
    const todayPeriod = tenantPeriod("today", tz, now);
    const todayEnd = this.windowOf(todayPeriod).lte; // end of the tenant's today
    const tenantId = this.requireTenantId();

    // SA-1551 R2: ONE receivables read for the whole dashboard (the aging and every period's "due"). Owed money only:
    // a delivered, unsent DRAFT is its own line (deliveredNotInvoiced), never aged. Buckets are on the tenant's day (B331).
    const receivables = await readReceivables(this.prisma, this.receivablesScope(tz, now));
    const aging = receivables.summary;
    // W-1492: the two ranking cards, from the same rows (the top owers tie to the total only when there are 5 or fewer); names are one read.
    const topOwersRaw = topOwers(aging.byCustomer);
    const oldestRaw = oldestOverdue(receivables.rows);
    const rankNames = await this.customerNames([
      ...topOwersRaw.map((o) => o.customerId),
      ...oldestRaw.map((o) => o.customerId),
    ]);
    const nameOf = (id: string) => rankNames.get(id) ?? "";
    const money = await loadMoneyReceived(this.prisma.forTenant()); // W-2567: once, for all 17 windows
    // the year's expenses, once, for the month bars and the top list
    const expenses = await this.countedExpenses(
      await this.prisma.forTenant().expense.findMany({
        where: { deletedAt: null, date: { gte: startOfYear } },
        include: { category: true },
      }),
    );
    const monthlyData: Array<{ month: string; sales: number; receipts: number; expenses: number }> =
      [];
    // B440: gross/creditNotes/externalRefunds summed across the 12 buckets,
    // for the top-level breakdown below (mirrors getSummary/getProfitAndLoss's
    // own additive breakdown fields).
    let grossSalesYtd = 0,
      creditNotesYtd = 0,
      externalRefundsYtd = 0;
    for (let m = 0; m < 12; m++) {
      // Opus review of check-payments PR-2b: cap the CURRENT (in-progress) month's bucket at the tenant's today, not the
      // month's last day — otherwise it disagrees with getPeriodSummary's "thisMonth" figure below. A finished month is
      // unaffected; a month that has not started has an empty bucket.
      const monthPeriod = tenantPeriod({ month: m }, tz, now);
      const mStart = monthPeriod.days.gte;
      const rawMEnd = this.windowOf(monthPeriod).lte;
      const mEnd = rawMEnd > todayEnd ? todayEnd : rawMEnd;
      // W-3064: the same cap for receipts; a month not begun ends before it starts, so it stays empty
      const toToday = monthPeriod.toDay < todayPeriod.toDay ? monthPeriod.toDay : todayPeriod.toDay;
      const receiptsBucket = tenantPeriod(
        { fromDay: monthPeriod.fromDay, toDay: toToday },
        tz,
        now,
      );
      const [netSales, receipts] = await Promise.all([
        // B440: sales is accrual net sales, not the inline gross aggregate.
        fetchAccrualNetSales(
          this.prisma.forTenant(),
          tenantId,
          { gte: mStart, lte: mEnd },
          { timeZone: tz },
        ),
        // F03/R1/T-B11s + W-2567: receipts are money received, on the settledAt ?? paidAt basis (M2)
        money.total(settledInPeriodFilter(receiptsBucket)),
      ]);
      grossSalesYtd = roundMoney(grossSalesYtd + netSales.gross);
      creditNotesYtd = roundMoney(creditNotesYtd + netSales.creditNotes);
      externalRefundsYtd = roundMoney(externalRefundsYtd + netSales.externalRefunds);
      monthlyData.push({
        month: mStart.toLocaleString("default", { month: "short" }),
        sales: netSales.net,
        receipts,
        expenses: sumSignedMoney(
          expenses.filter((e) => e.date >= mStart && e.date <= mEnd).map((e) => Number(e.amount)),
        ),
      });
    }
    const totalSales = monthlyData.reduce((s, m) => s + m.sales, 0);
    const totalReceipts = monthlyData.reduce((s, m) => s + m.receipts, 0);
    const totalExpenses = monthlyData.reduce((s, m) => s + m.expenses, 0);

    const byCat: Record<string, number> = {};
    for (const e of expenses) {
      const catName = e.category?.name ?? "Uncategorized";
      byCat[catName] = (byCat[catName] ?? 0) + Number(e.amount);
    }
    const topExpenses = Object.entries(byCat)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6)
      .map(([name, amount]) => ({ name, amount }));

    const getPeriodSummary = async (kind: "today" | "week" | "month" | "quarter" | "year") => {
      const period = tenantPeriod(kind, tz, now); // the tenant's period
      const from = period.days.gte; // sales and due
      const [netSales, receipts] = await Promise.all([
        // B440: sales is accrual net sales, not the inline gross aggregate —
        // same fix as the monthlySales loop above.
        fetchAccrualNetSales(
          this.prisma.forTenant(),
          tenantId,
          { gte: from, lte: todayEnd },
          { timeZone: tz },
        ),
        // same money-received rule as monthlySales.totalReceipts
        money.total(settledInPeriodFilter(period)),
      ]);
      // what is still owed on the invoices issued in this period: the same rows as the aging, from the
      // period's start to the end of today, the window Sales uses (W-2737)
      const due = summarizeReceivables(
        receivables.rows.filter(
          (r) => r.kind === "OWED" && r.issueDate >= from && r.issueDate <= todayEnd,
        ),
      ).owed;
      return { sales: netSales.net, receipts, due };
    };
    const [today, thisWeek, thisMonth, thisQuarter, thisYear] = await Promise.all([
      getPeriodSummary("today"),
      getPeriodSummary("week"),
      getPeriodSummary("month"),
      getPeriodSummary("quarter"),
      getPeriodSummary("year"),
    ]);

    return {
      arAging: {
        total: aging.owed,
        over30: aging.over30, // W-1492: "more than 30 days late", one server figure (pricing summarizeReceivables)
        overdue: aging.overdue, // W-1492 PR-2: the one server overdue figure (every non-current bucket), so the web sums nothing
        current: aging.byBucket.current,
        days1_30: aging.byBucket.b1,
        days31_60: aging.byBucket.b2,
        days61_90: aging.byBucket.b3,
        days90plus: aging.byBucket.b4,
        deliveredNotInvoiced: aging.deliveredNotInvoiced,
        topOwers: topOwersRaw.map((o) => ({ ...o, customerName: nameOf(o.customerId) })),
        oldestOverdue: oldestRaw.map((o) => ({ ...o, customerName: nameOf(o.customerId) })),
      },
      monthlySales: { data: monthlyData, totalSales, totalReceipts, totalExpenses },
      topExpenses,
      summaryTable: { today, thisWeek, thisMonth, thisQuarter, thisYear },
      // B440: additive breakdown of totalSales into its accrual components,
      // mirroring getSummary/getProfitAndLoss's own breakdown fields.
      grossSales: grossSalesYtd,
      creditNotes: creditNotesYtd,
      externalRefunds: externalRefundsYtd,
    };
  }

  async getArAgingInvoices(intervalDays = AGING_INTERVAL_DAYS) {
    const now = new Date();
    const tz = await tenantTimeZone(this.prisma); // SA-488: the tenant's due day
    const interval = Number.isFinite(intervalDays)
      ? Math.max(1, Math.trunc(intervalDays))
      : AGING_INTERVAL_DAYS;
    // SA-1551 R2: the one reader. Owed rows (SENT / VIEWED / PARTIAL / OVERDUE) are aged on the tenant's day (B331); a
    // delivered, unsent DRAFT (SA-1164) is its own line, never in a bucket or the total.
    const { rows, summary } = await readReceivables(
      this.prisma,
      this.receivablesScope(tz, now, { intervalDays: interval }),
    );
    const names = await this.customerNames(rows.map((r) => r.customerId));

    // The wire keys as shipped (dynamic on the interval): current, days1_N, daysN+1_2N, days2N+1_3N, days3Nplus.
    // W-1503 R2w: each key is built from its pricing range (`agingBucketRanges`), so key and day edges cannot disagree.
    const ranges = agingBucketRanges(interval);
    const keyOf = Object.fromEntries(
      ranges.map((r) => [
        r.bucket,
        r.bucket === "current"
          ? "current"
          : r.toDay === null
            ? `days${r.fromDay - 1}plus`
            : `days${r.fromDay}_${r.toDay}`,
      ]),
    ) as Record<AgingBucket, string>;
    const columns: ArAgingColumnWire[] = ranges.map((r) => ({
      key: keyOf[r.bucket],
      fromDay: r.fromDay,
      toDay: r.toDay,
    }));
    const buckets: Record<string, any[]> = {};
    const totals: Record<string, number> = {};
    for (const b of AGING_BUCKETS) {
      buckets[keyOf[b]] = [];
      totals[keyOf[b]] = summary.byBucket[b];
    }
    totals.total = summary.owed;

    const entryOf = (r: ReceivableRow) => ({
      id: r.invoiceId,
      invoiceNumber: r.invoiceNumber,
      customer: { id: r.customerId, businessName: names.get(r.customerId) ?? "" },
      total: r.total,
      balance: r.balance,
      dueDate: r.dueDate,
      status: r.status,
      // #1529: the deposit rides each row (an overdue deposit on a not-yet-due invoice stays in Current)
      depositAmount: r.depositAmount,
      depositDueDate: r.depositDueDate,
      depositOverdue: r.depositOverdue,
      toCollect: toCollectState(r), // SA-1026: staff only; derived by the one rule (invoices/to-collect.ts)
    });
    const deliveredInvoices: ReturnType<typeof entryOf>[] = [];
    const depositOverdue = { count: 0, outstanding: 0 };
    const counted: Array<{
      customerId: string;
      businessName: string;
      balance: number;
      toCollect: ReturnType<typeof toCollectState>;
    }> = [];
    for (const r of rows) {
      if (r.kind === "OTHER_DRAFT") continue; // counted in nothing (SA-1551 section 4)
      const entry = entryOf(r);
      counted.push({
        ...entry,
        customerId: r.customerId,
        businessName: entry.customer.businessName,
      });
      if (r.kind === "DELIVERED_NOT_INVOICED") {
        deliveredInvoices.push(entry);
        continue;
      }
      buckets[keyOf[r.bucket ?? "current"]].push(entry);
      if (r.depositOverdue) {
        depositOverdue.count += 1;
        depositOverdue.outstanding = roundMoney(
          depositOverdue.outstanding + roundMoney((r.depositAmount ?? 0) - r.confirmedPaid),
        );
      }
    }

    // W-1503 R2w: the Summary's per-customer rows come from the reader (`byCustomerBucket`, `byCustomer`), so no client
    // sums invoice balances. The deposit marker is a flag on the rows, never an amount.
    const depositCustomers = new Set(rows.filter((r) => r.depositOverdue).map((r) => r.customerId));
    const customerRows: ArAgingCustomerRowWire[] = Object.entries(summary.byCustomerBucket)
      .map(([customerId, perBucket]) => ({
        customerId,
        businessName: names.get(customerId) ?? "",
        buckets: Object.fromEntries(
          AGING_BUCKETS.filter((b) => perBucket[b] !== undefined).map((b) => [
            keyOf[b],
            perBucket[b] as number,
          ]),
        ),
        owed: summary.byCustomer[customerId]?.owed ?? 0,
        depositOverdue: depositCustomers.has(customerId),
      }))
      .sort((a, b) => b.owed - a.owed || a.businessName.localeCompare(b.businessName));

    // #1529: `depositOverdue` is its own top-level key, never a `totals` key (totals stay the owed buckets, the finance
    // dashboard's aging to the cent). SA-1026: the To collect column, per customer (staff only).
    return {
      buckets,
      totals,
      intervalDays: interval,
      depositOverdue,
      toCollectByCustomer: toCollectByCustomer(counted),
      deliveredNotInvoiced: summary.deliveredNotInvoiced,
      deliveredInvoices,
      byCustomer: summary.byCustomer,
      customerRows,
      columns,
    };
  }

  async getSalesByCustomer(from?: string, to?: string) {
    const { zone, fromDate, toDate } = await this.reportPeriod(from, to);
    const tenantId = this.requireTenantId();
    // B440: salesAmount is accrual net (gross - creditNotes - externalRefunds)
    // per customer, never clamped at 0 — a CN-only customer (no invoices of
    // its own) legitimately nets negative.
    const [netByCustomer, invoices, customers] = await Promise.all([
      fetchAccrualNetSalesByCustomer(
        this.prisma.forTenant(),
        tenantId,
        { gte: fromDate, lte: toDate },
        { timeZone: zone },
      ),
      // B440 Fable review of #791: invoiceCount uses the SAME predicate as
      // salesAmount (ACCRUAL_REVENUE_STATUSES — WRITTEN_OFF counts, only
      // DRAFT/VOID excluded), not the narrower REAL_INVOICE_STATUSES-style
      // filter — otherwise a customer's row could show sales from an invoice
      // its own invoiceCount didn't count.
      // census: X sales by customer
      this.prisma.forTenant().invoice.findMany({
        where: {
          ...EXCLUDE_OPENING_INVOICES,
          status: { notIn: [...ACCRUAL_REVENUE_STATUSES.notIn] },
          issueDate: { gte: fromDate, lte: toDate },
        },
        include: { customer: { select: { id: true, businessName: true } } },
      }),
      this.prisma.forTenant().customer.findMany({ select: { id: true, businessName: true } }),
    ]);
    const businessNameById = new Map(customers.map((c) => [c.id, c.businessName]));
    const invoiceCountById = new Map<string, number>();
    for (const inv of invoices) {
      invoiceCountById.set(inv.customerId, (invoiceCountById.get(inv.customerId) ?? 0) + 1);
    }
    const data = [...netByCustomer.entries()].map(([customerId, net]) => ({
      customerId,
      businessName: businessNameById.get(customerId) ?? "Unknown",
      invoiceCount: invoiceCountById.get(customerId) ?? 0,
      salesAmount: net.net,
    }));
    return {
      data: data.sort((a, b) => b.salesAmount - a.salesAmount),
      period: { from: fromDate, to: toDate },
    };
  }

  async getSalesByItem(from?: string, to?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);
    // Query via Invoice (correct tenantId) and include items via relation.
    // Direct invoiceItem.findMany with forTenant() would inject tenantId on InvoiceItem,
    // but older nested-created items (written before nested creates were stamped) may have
    // tenantId=null, so we go through Invoice.
    // census: X sales by item
    const invoices = await this.prisma.forTenant().invoice.findMany({
      where: {
        ...EXCLUDE_OPENING_INVOICES,
        status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF] },
        issueDate: { gte: fromDate, lte: toDate },
      },
      include: {
        items: { include: { product: { select: { id: true, name: true } } } },
      },
    });
    const byItem: Record<
      string,
      { productId: string | null; name: string; qty: number; amount: number }
    > = {};
    for (const inv of invoices) {
      for (const item of inv.items) {
        const key = item.productId ?? `desc:${item.description}`;
        const name = item.product?.name ?? item.description;
        if (!byItem[key]) byItem[key] = { productId: item.productId, name, qty: 0, amount: 0 };
        byItem[key].qty += Number(item.qty);
        byItem[key].amount += Number(item.subtotal);
      }
    }
    return {
      data: Object.values(byItem).sort((a, b) => b.amount - a.amount),
      period: { from: fromDate, to: toDate },
    };
  }

  /** W-2476: the Backorder report (backorder-report.ts): order lines short at order time, through the tenant-scoped client. */
  async getBackorderReport(q: BackorderReportQueryDto) {
    const { period, fromDate, toDate } = await this.reportPeriod(q.from, q.to);
    return readBackorderReport(this.prisma.forTenant(), {
      ...q,
      fromDate,
      toDate,
      instants: period.instants,
    });
  }

  async getCustomerBalanceSummary() {
    const now = new Date();
    const tz = await tenantTimeZone(this.prisma); // SA-488: the tenant's due day
    // SA-1551 R2: what each customer owes (balance = the open balance, overdue, delivered-not-invoiced) is the one
    // reader's per-customer figure. The read below stays for the SIGNED net position only (invoiced - received).
    // Get all non-void invoices (a DRAFT only when delivered, RECEIVABLE_DRAFT_WHERE) for full invoiced + received calculation
    const [receivables, allInvoices] = await Promise.all([
      readReceivables(this.prisma, this.receivablesScope(tz, now)),
      // census: I customer balances: the customer owes it
      this.prisma.forTenant().invoice.findMany({
        where: {
          // SA-1164 22:05Z: plus a delivered, unsent DRAFT (RECEIVABLE_DRAFT_WHERE)
          OR: [
            { status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] } },
            RECEIVABLE_DRAFT_WHERE,
          ],
        },
        include: {
          customer: { select: { id: true, businessName: true, contactName: true, phone: true } },
          // F03/R1: received counts CONFIRMED (PAID) payments only —
          // a DRAFT one isn't money received, same as a VOID (bounced) one (P5-12).
          payments: { where: CONFIRMED_PAYMENT },
        },
      }),
    ]);

    const byCustomer: Record<
      string,
      {
        customerId: string;
        businessName: string;
        contactName?: string;
        phone?: string;
        invoiceCount: number;
        balance: number;
        overdue: number;
        deliveredNotInvoiced: number;
        invoicedAmount: number;
        receivedAmount: number;
        closingBalance: number;
        indicator: string;
      }
    > = {};
    for (const inv of allInvoices) {
      const key = inv.customerId;
      if (!byCustomer[key])
        byCustomer[key] = {
          customerId: key,
          businessName: inv.customer.businessName,
          contactName: inv.customer.contactName ?? undefined,
          phone: inv.customer.phone ?? undefined,
          invoiceCount: 0,
          balance: 0,
          overdue: 0,
          deliveredNotInvoiced: 0,
          invoicedAmount: 0,
          receivedAmount: 0,
          closingBalance: 0,
          indicator: "\u2014",
        };

      const paid = sumConfirmed(inv.payments);
      byCustomer[key].invoicedAmount += Number(inv.total);
      byCustomer[key].receivedAmount += paid;
    }

    // SA-770 row 310 / SA-1551: each invoice's CLAMPED balance, summed per customer in @routeflow/pricing, so an overpaid
    // invoice never nets against the customer's others. `invoiceCount` = the invoices that still owe (owed + delivered).
    for (const r of receivables.rows)
      if (r.kind !== "OTHER_DRAFT" && byCustomer[r.customerId])
        byCustomer[r.customerId].invoiceCount++;
    for (const cust of Object.values(byCustomer)) {
      const owes = receivables.summary.byCustomer[cust.customerId];
      cust.balance = owes?.openBalance ?? 0;
      cust.overdue = owes?.overdue ?? 0;
      cust.deliveredNotInvoiced = owes?.deliveredNotInvoiced ?? 0;
    }

    // Compute closing balance and indicator for each customer. SIGNED BY DESIGN (a NET position, never
    // clamped): invoiced minus received over every invoice read above (non-void; a DRAFT only when delivered), shown with a Dr/Cr indicator, so an
    // overpayment reads as a credit (Cr).
    for (const cust of Object.values(byCustomer)) {
      // rounded to cents BEFORE the sign picks Dr/Cr, so float dust (1.1 - 11 x 0.1 = 2e-16) reads as zero
      cust.closingBalance = roundMoney(cust.invoicedAmount - cust.receivedAmount);
      if (cust.closingBalance > 0) cust.indicator = "Dr";
      else if (cust.closingBalance < 0) cust.indicator = "Cr";
      else cust.indicator = "\u2014";
    }

    // W-1503 R2w: the footer's figures, summed by the reader (pricing), never in the browser.
    return {
      data: Object.values(byCustomer).sort((a, b) => b.balance - a.balance),
      totals: { balance: receivables.summary.openBalance, overdue: receivables.summary.overdue },
    };
  }

  async getInvoiceDetailsReport(from?: string, to?: string, status?: string, customerId?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);
    const where: any = { issueDate: { gte: fromDate, lte: toDate } };
    if (status) where.status = status as (typeof InvoiceStatus)[keyof typeof InvoiceStatus];
    if (customerId) where.customerId = customerId;
    // census: I invoice details report lists every invoice
    const invoices = await this.prisma.forTenant().invoice.findMany({
      where,
      include: {
        customer: { select: { id: true, businessName: true } },
        // F03/R1: paid/balance count CONFIRMED (PAID) payments only — a DRAFT one
        // hasn't been collected, same as a VOID (bounced) one (P5-12).
        payments: { where: CONFIRMED_PAYMENT },
      },
      orderBy: { issueDate: "desc" },
    });
    const emailed = await this.emailed(invoices.map((i) => i.id));
    return {
      data: invoices.map((inv) => {
        const paid = sumConfirmed(inv.payments);
        return {
          id: inv.id,
          invoiceNumber: inv.invoiceNumber,
          customer: inv.customer,
          issueDate: inv.issueDate,
          dueDate: inv.dueDate,
          status: inv.status,
          emailed: emailed.get(inv.id) ?? null,
          total: Number(inv.total),
          paid,
          // display: the owed balance, clamped (an overpayment stays visible as paid > total)
          balance: confirmedBalance(inv.total, inv.payments),
        };
      }),
      period: { from: fromDate, to: toDate },
    };
  }

  /** W-1473 C7: the "Customer credit held" report (customer-credit-held.ts; figures from available-credit.ts). */
  getCustomerCreditHeld() {
    return readCustomerCreditHeld(this.prisma.forTenant());
  }

  /**
   * B456: `expense` and `periodTotals` are sourced through `fetchBadDebtTotals` (`fetchBadDebtExpense` is its
   * `.preTax`) — the SAME expression the P&L's `badDebtExpense` uses — so the two figures always
   * agree for the same window. `from`/`to` are optional and default to
   * full-tenant-history (this method had no window before B440); `data`'s
   * own listing query is intentionally left unwindowed (unlike `periodTotals`) so a
   * legacy WRITTEN_OFF invoice with no `writtenOffAt` timestamp still shows
   * up in the human-readable list even though it can't be windowed. `total` is the gross
   * balance the `data` rows sum to, not a period figure.
   */
  async getBadDebtsReport(from?: string, to?: string) {
    const { zone, fromDate, toDate } = await this.reportPeriod(from, to, { allTime: true });

    const [invoices, totals] = await Promise.all([
      // census: I bad debt: a write-off after cutover is a real expense (lead 12-06)
      this.prisma.forTenant().invoice.findMany({
        where: { status: InvoiceStatus.WRITTEN_OFF },
        include: {
          customer: { select: { id: true, businessName: true } },
          // F03/R1: bad-debt paid/balance totals count CONFIRMED (PAID)
          // payments only — a DRAFT one isn't recovered money, nor is a VOID
          // one (P5-12).
          payments: { where: CONFIRMED_PAYMENT },
        },
        orderBy: { writtenOffAt: "desc" },
      }),
      // B456/Fable review of #791: this is the P&L's pre-tax, windowed
      // expense figure — NOT the same number as `total` below, which is the
      // gross balance the `data` rows sum to (what the web footer displays).
      fetchBadDebtTotals(
        this.prisma.forTenant(),
        this.requireTenantId(),
        { gte: fromDate, lte: toDate },
        { timeZone: zone },
      ),
    ]);
    const data = invoices.map((inv) => {
      const paid = sumConfirmed(inv.payments);
      return {
        id: inv.id,
        invoiceNumber: inv.invoiceNumber,
        customer: inv.customer,
        issueDate: inv.issueDate,
        dueDate: inv.dueDate,
        writtenOffAt: inv.writtenOffAt,
        writeOffReason: inv.writeOffReason,
        total: Number(inv.total),
        paid,
        balance: confirmedBalance(inv.total, inv.payments),
      };
    });
    return {
      data,
      // Gross — Σ balance over `data`, so the web footer always equals the
      // column it's summing. Never the pre-tax/windowed `expense` figure.
      total: roundMoney(data.reduce((sum, d) => sum + d.balance, 0)),
      expense: totals.preTax,
      periodTotals: totals,
    };
  }

  async getPaymentsReceivedReport(from?: string, to?: string) {
    const { period, fromDate, toDate } = await this.reportPeriod(from, to); // W-3064: the business's own days
    // B421 + W-2567: the rows are money received; a payment's row carries the credit made from it.
    const money = await loadMoneyReceived(this.prisma.forTenant());
    const payments = await this.prisma.forTenant().invoicePayment.findMany({
      where: money.where(settledInPeriodFilter(period)),
      include: {
        invoice: {
          select: {
            id: true,
            invoiceNumber: true,
            customerId: true,
            customer: { select: { id: true, businessName: true } },
          },
        },
      },
      orderBy: { paidAt: "desc" },
    });
    const effectiveDate = (p: (typeof payments)[number]) => p.settledAt ?? p.paidAt ?? p.createdAt;
    payments.sort((a, b) => effectiveDate(b).getTime() - effectiveDate(a).getTime());
    return {
      data: payments.map((p) => ({
        id: p.id,
        createdAt: effectiveDate(p),
        amount: money.amountOf(p),
        method: p.method,
        reference: p.reference,
        invoiceId: p.invoiceId,
        invoiceNumber: p.invoice.invoiceNumber,
        customer: p.invoice.customer,
      })),
      total: payments.reduce((s, p) => s + money.amountOf(p), 0),
      period: { from: fromDate, to: toDate },
    };
  }

  async getTimeToGetPaid(from?: string, to?: string) {
    const { zone, period, fromDate, toDate } = await this.reportPeriod(from, to);
    // census: X time to get paid is sales activity (same as DSO)
    const invoices = await this.prisma.forTenant().invoice.findMany({
      where: {
        ...EXCLUDE_OPENING_INVOICES,
        status: InvoiceStatus.PAID,
        OR: collectedInPeriod("paidAt", period),
      },
      select: {
        id: true,
        invoiceNumber: true,
        issueDate: true,
        paidAt: true,
        total: true,
        customerId: true,
        customer: { select: { id: true, businessName: true } },
      },
    });
    const withDays = invoices.map((inv) => ({
      ...inv,
      total: Number(inv.total),
      // calendar days from the issue day to the day the money was collected, 0 when paid before the issue day (as DSO)
      daysToPayment:
        inv.paidAt && inv.issueDate
          ? daysLateOn(collectedDayOf(inv.paidAt, zone), inv.issueDate)
          : null,
    }));
    const withDaysFiltered = withDays.filter((i) => i.daysToPayment !== null);
    const avg =
      withDaysFiltered.length > 0
        ? withDaysFiltered.reduce((s, i) => s + (i.daysToPayment ?? 0), 0) / withDaysFiltered.length
        : 0;

    // Distribution across day buckets
    const total = withDaysFiltered.length;
    const bucketCounts = { "0-15d": 0, "16-30d": 0, "31-45d": 0, ">45d": 0 };
    for (const inv of withDaysFiltered) {
      const d = inv.daysToPayment!;
      if (d <= 15) bucketCounts["0-15d"]++;
      else if (d <= 30) bucketCounts["16-30d"]++;
      else if (d <= 45) bucketCounts["31-45d"]++;
      else bucketCounts[">45d"]++;
    }
    const distribution = {
      "0-15d": total > 0 ? Math.round((bucketCounts["0-15d"] / total) * 10000) / 100 : 0,
      "16-30d": total > 0 ? Math.round((bucketCounts["16-30d"] / total) * 10000) / 100 : 0,
      "31-45d": total > 0 ? Math.round((bucketCounts["31-45d"] / total) * 10000) / 100 : 0,
      ">45d": total > 0 ? Math.round((bucketCounts[">45d"] / total) * 10000) / 100 : 0,
    };

    return {
      data: withDays,
      averageDays: Math.round(avg),
      distribution,
      period: { from: fromDate, to: toDate },
    };
  }

  async getExpenseDetailsReport(from?: string, to?: string, categoryId?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);
    const where: any = { deletedAt: null, date: { gte: fromDate, lte: toDate } };
    if (categoryId) where.categoryId = categoryId;
    const expenses = await this.countedExpenses(
      await this.prisma.forTenant().expense.findMany({
        where,
        include: { category: true, supplier: { select: { id: true, name: true } } },
        orderBy: { date: "desc" },
      }),
    );
    return {
      data: expenses.map((e) => ({
        id: e.id,
        date: e.date,
        category: e.category,
        supplier: e.supplier,
        amount: Number(e.amount),
        description: e.description,
        paymentMethod: e.paymentMethod,
        notes: e.notes,
      })),
      total: expenses.reduce((s, e) => s + Number(e.amount), 0),
      period: { from: fromDate, to: toDate },
    };
  }

  async getExpensesByCategoryReport(from?: string, to?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);
    const expenses = await this.countedExpenses(
      await this.prisma.forTenant().expense.findMany({
        where: { deletedAt: null, date: { gte: fromDate, lte: toDate } },
        include: { category: true },
      }),
    );
    const byCat: Record<
      string,
      { categoryId: string; categoryName: string; count: number; total: number }
    > = {};
    for (const e of expenses) {
      const key = e.categoryId ?? "uncategorized";
      if (!byCat[key])
        byCat[key] = {
          categoryId: key,
          categoryName: e.category?.name ?? "Uncategorized",
          count: 0,
          total: 0,
        };
      byCat[key].count++;
      byCat[key].total += Number(e.amount);
    }
    return {
      data: Object.values(byCat).sort((a, b) => b.total - a.total),
      grandTotal: expenses.reduce((s, e) => s + Number(e.amount), 0),
      period: { from: fromDate, to: toDate },
    };
  }

  async getExpensesByCustomerReport(from?: string, to?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);
    const expenses = await this.countedExpenses(
      await this.prisma.forTenant().expense.findMany({
        where: {
          deletedAt: null,
          date: { gte: fromDate, lte: toDate },
          customerId: { not: null },
        },
        include: { customer: { select: { id: true, businessName: true } } },
      }),
    );
    const byCust: Record<
      string,
      { customerId: string; customerName: string; count: number; totalAmount: number }
    > = {};
    for (const e of expenses) {
      const key = e.customerId!;
      if (!byCust[key])
        byCust[key] = {
          customerId: key,
          customerName: e.customer?.businessName ?? "Unknown",
          count: 0,
          totalAmount: 0,
        };
      byCust[key].count++;
      byCust[key].totalAmount += Number(e.amount);
    }
    return {
      data: Object.values(byCust).sort((a, b) => b.totalAmount - a.totalAmount),
      period: { from: fromDate, to: toDate },
    };
  }

  // ── Sales by Driver Report ──
  async getSalesByDriver(from?: string, to?: string) {
    const { fromDate, toDate } = await this.reportPeriod(from, to);

    // census: X sales by driver
    const invoices = await this.prisma.forTenant().invoice.findMany({
      where: {
        ...EXCLUDE_OPENING_INVOICES,
        status: { notIn: [InvoiceStatus.VOID, InvoiceStatus.DRAFT] },
        issueDate: { gte: fromDate, lte: toDate },
      },
      include: {
        order: {
          select: {
            routeRun: {
              select: {
                driverId: true,
                driver: {
                  select: { id: true, contactName: true, user: { select: { username: true } } },
                },
              },
            },
          },
        },
      },
    });

    const byDriver: Record<
      string,
      {
        driverId: string;
        driverName: string;
        invoiceCount: number;
        salesTotal: number;
        salesWithTax: number;
      }
    > = {};
    for (const inv of invoices) {
      const driver = inv.order?.routeRun?.driver;
      if (!driver) continue;
      const key = driver.id;
      if (!byDriver[key])
        byDriver[key] = {
          driverId: driver.id,
          driverName: driver.contactName ?? driver.user.username,
          invoiceCount: 0,
          salesTotal: 0,
          salesWithTax: 0,
        };
      byDriver[key].invoiceCount++;
      byDriver[key].salesTotal += Number(inv.subtotal);
      byDriver[key].salesWithTax += Number(inv.total);
    }

    return {
      data: Object.values(byDriver).sort((a, b) => b.salesWithTax - a.salesWithTax),
      period: { from: fromDate, to: toDate },
    };
  }

  /** W-3600: which of these invoices were emailed (the word "Sent"); one read per report. */
  private emailed(ids: string[]) {
    return emailedByInvoice(this.prisma, this.prisma.getTenantId(), ids);
  }

  // ── AR Aging Details Report ──
  async getArAgingDetails(from?: string, to?: string, customerId?: string) {
    const now = new Date();
    const tz = await tenantTimeZone(this.prisma); // B331: age on the tenant's calendar day
    // SA-1551 R2: the one reader. Every owed status (VIEWED too, which this report used to drop); a row with no due date
    // is 0 days late (it ages from its due date, never from its issue date).
    const { rows } = await readReceivables(
      this.prisma,
      // newest issue date first, invoice number as the tiebreak: in SQL, the order master had with its Prisma orderBy
      this.receivablesScope(tz, now, {
        customerIds: customerId ? [customerId] : undefined,
        order: "issuedNewestFirst",
      }),
    );
    const window = from || to ? calendarDayRange(from, to) : null; // issue-date window, calendar days
    const owed = rows
      .filter((r) => r.kind === "OWED")
      .filter(
        (r) =>
          !window ||
          ((!window.gte || r.issueDate >= window.gte) && (!window.lt || r.issueDate < window.lt)),
      );
    const [names, emailed] = await Promise.all([
      this.customerNames(owed.map((r) => r.customerId)),
      this.emailed(owed.map((r) => r.invoiceId)),
    ]);

    const data = owed.map((r) => ({
      id: r.invoiceId,
      date: r.issueDate,
      dueDate: r.dueDate,
      invoiceNumber: r.invoiceNumber,
      status: r.status,
      emailed: emailed.get(r.invoiceId) ?? null,
      customerName: names.get(r.customerId) ?? "",
      customerId: r.customerId,
      ageDays: r.daysPastDue,
      amount: r.total,
      balance: r.balance,
      toCollect: toCollectState(r), // SA-1026: staff only
    }));

    // W-1503 R2w: the footer's figures for the rows shown (window and customer filter applied), summed in cents.
    return {
      data,
      totals: {
        amount: sumMoney(data.map((d) => d.amount)),
        balance: sumMoney(data.map((d) => d.balance)),
      },
    };
  }

  // ── Estimate Details Report ──
  async getEstimateDetails(from?: string, to?: string, status?: string) {
    const { period, fromDate, toDate } = await this.reportPeriod(from, to);
    const where: any = { createdAt: period.instants };
    if (status) where.status = status;

    const estimates = await this.prisma.forTenant().estimate.findMany({
      where,
      include: { customer: { select: { id: true, businessName: true } } },
      orderBy: { createdAt: "desc" },
    });

    return {
      data: estimates.map((est) => ({
        id: est.id,
        status: est.status,
        date: est.createdAt,
        expiresAt: est.expiresAt,
        estimateNumber: est.estimateNumber,
        customerName: est.customer.businessName,
        customerId: est.customerId,
        total: Number(est.total),
      })),
      period: { from: fromDate, to: toDate },
    };
  }

  // ── Refund History Report ──
  // W-1503 H-2b (NEW-1): refunds are applied credit notes; voided payments and returned checks are their own
  // sections, outside the refund total, dated by voidDateOf (refund-history.ts).
  async getRefundHistory(from?: string, to?: string) {
    const { period, fromDate, toDate } = await this.reportPeriod(from, to); // createdAt is a real instant: the tenant's days (SA-1057 F-2)

    const tenantId = this.requireTenantId();
    const [voidPayments, appliedCreditNotes, payouts] = await Promise.all([
      this.prisma.forTenant().invoicePayment.findMany({
        where: { status: PaymentStatus.VOID, ...voidDatedIn(period.instants) },
        include: {
          invoice: {
            select: {
              invoiceNumber: true,
              customer: { select: { id: true, businessName: true } },
            },
          },
        },
        orderBy: { createdAt: "desc" },
      }),
      this.prisma.forTenant().creditNote.findMany({
        where: { status: CreditNoteStatus.APPLIED, createdAt: period.instants },
        include: {
          customer: { select: { id: true, businessName: true } },
        },
        orderBy: { createdAt: "desc" },
      }),
      paidPayoutsInWindow(this.prisma.forTenant(), tenantId, {
        from: period.instants.gte,
        to: period.instants.lt,
      }),
    ]);
    const notePayouts = await paidPayoutsOfNotes(
      this.prisma.forTenant(),
      tenantId,
      appliedCreditNotes.map((n) => n.id),
    );

    return {
      ...buildRefundHistory(voidPayments, appliedCreditNotes, payouts, notePayouts),
      period: { from: fromDate, to: toDate },
    };
  }

  // ── Receivable Summary Report ──
  async getReceivableSummary(from?: string, to?: string) {
    const { period, fromDate, toDate } = await this.reportPeriod(from, to);

    const [invoices, creditNotes, payments] = await Promise.all([
      // census: I receivable summary and aging
      this.prisma.forTenant().invoice.findMany({
        where: {
          status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] },
          issueDate: { gte: fromDate, lte: toDate },
        },
        include: {
          customer: { select: { id: true, businessName: true } },
          // F03/R1: invoice balances net out CONFIRMED (PAID) payments only — a
          // DRAFT one hasn't been collected, same as a VOID one (P5-12). The
          // separate payment LISTING below deliberately keeps every row and
          // carries `status` through to the renderer.
          payments: { where: CONFIRMED_PAYMENT },
        },
      }),
      this.prisma.forTenant().creditNote.findMany({
        where: { createdAt: period.instants }, // a credit is a real instant (SA-1057 F-2)
        include: { customer: { select: { id: true, businessName: true } } },
      }),
      this.prisma.forTenant().invoicePayment.findMany({
        // check-payments PR-2b (M2): stays on createdAt intentionally — this
        // is a raw LISTING of payment rows for display, not a collected-
        // money total, so it isn't one of the collected readers M2 governs.
        where: { createdAt: period.instants },
        include: {
          invoice: {
            select: {
              invoiceNumber: true,
              customer: { select: { id: true, businessName: true } },
            },
          },
        },
      }),
    ]);

    const rows: Array<{
      customerName: string;
      date: Date;
      transactionNumber: string;
      type: string;
      status: string;
      emailed?: boolean | null;
      total: number;
      balance: number;
    }> = [];

    const emailed = await this.emailed(invoices.map((i) => i.id));
    for (const inv of invoices) {
      rows.push({
        customerName: inv.customer.businessName,
        date: inv.issueDate,
        transactionNumber: inv.invoiceNumber,
        type: "INVOICE",
        status: inv.status,
        emailed: emailed.get(inv.id) ?? null,
        total: Number(inv.total),
        // OWNER RULING 2026-10-11 (Receivable Summary only): an overpaid invoice shows its NEGATIVE
        // balance (-10.00 when paid $10 over). Every other report stays on the clamped
        // confirmedBalance (row 310). The web footer total stays clamped per row
        // (receivableSummaryBalanceTotal), so the surplus never nets against what is owed.
        balance: signedBalance(inv.total, inv.payments),
      });
    }

    // UX guide B7: only OPEN credit is unused credit (not VOID, not expired, something left): the one predicate every
    // other credit surface reads. A voided or expired note stays listed with its status; its balance is 0.
    const now = new Date();
    for (const cn of creditNotes) {
      rows.push({
        customerName: cn.customer.businessName,
        date: cn.createdAt,
        transactionNumber: cn.creditNoteNumber,
        type: "CREDIT_NOTE",
        status: cn.status,
        total: Number(cn.amount),
        balance: isOpenCreditNote(cn, now)
          ? roundMoney(Number(cn.amount) - Number(cn.amountUsed))
          : 0,
      });
    }

    for (const p of payments) {
      rows.push({
        customerName: p.invoice.customer.businessName,
        date: p.createdAt,
        transactionNumber: p.paymentNumber ?? p.id,
        type: "PAYMENT",
        status: p.status,
        total: Number(p.amount),
        balance: 0,
      });
    }

    rows.sort((a, b) => a.date.getTime() - b.date.getTime());

    return {
      data: rows,
      period: { from: fromDate, to: toDate },
    };
  }
}
