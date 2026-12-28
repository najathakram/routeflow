import { readFileSync } from "fs";
import { join } from "path";
import { CreditNoteStatus, InvoiceStatus, Prisma } from "@prisma/client";
import { CONFIRMED_PAYMENT } from "../invoices/payment-predicates";
import {
  ACCRUAL_REVENUE_STATUSES,
  REAL_INVOICE_STATUSES,
  buildCostIndex,
  costAt,
  estimateCogs,
  fetchAccrualNetSales,
  fetchAccrualNetSalesByCustomer,
  fetchBadDebtExpense,
  fetchBadDebtTotals,
  fetchCostIndex,
  fetchInvoicedSaleLines,
  fetchProductCostFacts,
  knownPieceCostAt,
  netOf,
  resolveUnitCost,
  roundQty,
  soldProductIds,
} from "./invoiced-sales";

const D = (n: number | string) => new Prisma.Decimal(n);

/** Stub db with ONLY the models the helpers may touch — a query against
 *  anything else (e.g. invoiceItem) is structurally impossible, pinning the
 *  through-Invoice rule at the type/shape level. `invoiceAgg`/`creditNoteAgg`/
 *  `returnAgg` back the B440/B455/B456 accrual-net-sales aggregates
 *  (`creditNote`/`return` added 2026-09-16, B440); `*GroupBy` back
 *  `fetchAccrualNetSalesByCustomer`. */
const stubDb = (
  opts: {
    invoices?: any[];
    movements?: any[];
    products?: any[];
    /** The products' pack answers, oldest first. */
    answers?: any[];
    invoiceAgg?: any;
    creditNoteAgg?: any;
    returnAgg?: any;
    invoiceGroupBy?: any[];
    creditNoteGroupBy?: any[];
    returnGroupBy?: any[];
    /** Σ preTax of the write-off events in the window (SA-1050 ledger term). */
    eventPreTax?: any;
  } = {},
) => ({
  invoice: {
    findMany: jest.fn().mockResolvedValue(opts.invoices ?? []),
    aggregate: jest.fn().mockResolvedValue(opts.invoiceAgg ?? { _sum: {} }),
    groupBy: jest.fn().mockResolvedValue(opts.invoiceGroupBy ?? []),
  },
  stockMovement: { findMany: jest.fn().mockResolvedValue(opts.movements ?? []) },
  product: { findMany: jest.fn().mockResolvedValue(opts.products ?? []) },
  auditLog: { findMany: jest.fn().mockResolvedValue(opts.answers ?? []) },
  creditNote: {
    aggregate: jest.fn().mockResolvedValue(opts.creditNoteAgg ?? { _sum: {} }),
    groupBy: jest.fn().mockResolvedValue(opts.creditNoteGroupBy ?? []),
  },
  return: {
    aggregate: jest.fn().mockResolvedValue(opts.returnAgg ?? { _sum: {} }),
    groupBy: jest.fn().mockResolvedValue(opts.returnGroupBy ?? []),
  },
  invoiceWriteOffEvent: {
    aggregate: jest.fn().mockResolvedValue({ _sum: { preTax: opts.eventPreTax ?? null } }),
  },
});

describe("fetchInvoicedSaleLines", () => {
  const win = { from: new Date("2026-06-01"), to: new Date("2026-06-30") };

  it("queries THROUGH invoice.findMany with the real-sale statuses by default", async () => {
    const db = stubDb();

    await fetchInvoicedSaleLines(db, { ...win, dateBasis: "issueDate" });

    const args = db.invoice.findMany.mock.calls[0][0];
    expect(args.where.status).toBe(REAL_INVOICE_STATUSES);
    expect(args.where.status).toEqual({ notIn: ["DRAFT", "VOID", "WRITTEN_OFF"] });
    expect(args.where.issueDate).toEqual({ gte: win.from, lte: win.to });
    expect(args.where.paidAt).toBeUndefined();
  });

  it("windows on paidAt (not issueDate) for the paidAt basis, and passes PAID through", async () => {
    const db = stubDb();

    await fetchInvoicedSaleLines(db, { ...win, dateBasis: "paidAt", status: "PAID" as any });

    const args = db.invoice.findMany.mock.calls[0][0];
    expect(args.where.status).toBe("PAID");
    expect(args.where.paidAt).toEqual({ gte: win.from, lte: win.to });
    expect(args.where.issueDate).toBeUndefined();
  });

  it("flattens lines, Number()s Decimals, and carries the parent invoice's dates", async () => {
    const issueDate = new Date("2026-06-10");
    const paidAt = new Date("2026-06-20");
    const db = stubDb({
      invoices: [
        {
          issueDate,
          paidAt,
          items: [
            {
              productId: "p1",
              qty: D(27),
              subtotal: D(43.75),
              product: { name: "Water", isTobacco: false },
            },
            { productId: null, qty: D(1), subtotal: D(9.99), product: null },
          ],
        },
      ],
    });

    const lines = await fetchInvoicedSaleLines(db, { ...win, dateBasis: "issueDate" });

    expect(lines).toEqual([
      {
        productId: "p1",
        qty: 27,
        pieces: 27,
        costPieces: 27,
        subtotal: 43.75,
        productName: "Water",
        isTobacco: false,
        issueDate,
        paidAt,
      },
      {
        productId: null,
        qty: 1,
        pieces: 1,
        costPieces: 1,
        subtotal: 9.99,
        productName: null,
        isTobacco: false,
        issueDate,
        paidAt,
      },
    ]);
  });
});

describe("accrual net sales (B440/B455/B456)", () => {
  const window = { gte: new Date("2026-06-01"), lte: new Date("2026-06-30") };

  it("REG-B440-predicate: ACCRUAL_REVENUE_STATUSES excludes only DRAFT/VOID (WRITTEN_OFF is revenue at issue); REAL_INVOICE_STATUSES (units/COGS predicate) is unchanged", () => {
    expect(ACCRUAL_REVENUE_STATUSES).toEqual({
      notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID],
    });
    expect(REAL_INVOICE_STATUSES).toEqual({
      notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID, InvoiceStatus.WRITTEN_OFF],
    });
  });

  it("REG-B440-net: nets gross - creditNotes - externalRefunds, windowed on issueDate/createdAt/refundedAt -- never paidAt/appliedAt", async () => {
    const db = stubDb({
      invoiceAgg: { _sum: { total: D(500), taxAmount: D(0) } },
      creditNoteAgg: { _sum: { amount: D(200) } },
      returnAgg: { _sum: { refundAmount: D(50) } },
    });

    const result = await fetchAccrualNetSales(db, "tenant-1", window);

    const invoiceArgs = db.invoice.aggregate.mock.calls[0][0];
    // Pinned against the LITERAL shape (not the `ACCRUAL_REVENUE_STATUSES`
    // import) so a corrupted constant is caught here independently of
    // REG-B440-predicate — P1's revert-probe requires both to go red.
    expect(invoiceArgs.where).toEqual({
      tenantId: "tenant-1",
      status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] },
      legacyDocumentId: null,
      issueDate: window,
    });
    expect(invoiceArgs.where.paidAt).toBeUndefined();

    const cnArgs = db.creditNote.aggregate.mock.calls[0][0];
    expect(cnArgs.where.tenantId).toBe("tenant-1");
    expect(cnArgs.where.createdAt).toEqual(window);
    expect(cnArgs.where.status).toEqual({ not: CreditNoteStatus.VOID });
    expect(cnArgs.where.appliedAt).toBeUndefined();

    expect(result).toEqual({ gross: 500, creditNotes: 200, externalRefunds: 50, net: 250 });
  });

  it("REG-B455-refund: nets EXTERNAL_REFUND-method returns via Return.refundAmount, filtered by refundMethod+refundedAt, value passed through unmodified", async () => {
    const shared = {
      invoiceAgg: { _sum: { total: D(500), taxAmount: D(0) } },
      creditNoteAgg: { _sum: { amount: D(200) } },
    };

    const noReturn = stubDb({ ...shared, returnAgg: { _sum: { refundAmount: null } } });
    expect((await fetchAccrualNetSales(noReturn, "tenant-1", window)).net).toBe(300);

    const withReturn = stubDb({ ...shared, returnAgg: { _sum: { refundAmount: D(50) } } });
    const result = await fetchAccrualNetSales(withReturn, "tenant-1", window);
    expect(result.net).toBe(250);
    expect(result.externalRefunds).toBe(50);

    const returnArgs = withReturn.return.aggregate.mock.calls[0][0];
    expect(returnArgs.where).toEqual({
      tenantId: "tenant-1",
      refundMethod: "EXTERNAL_REFUND",
      refundedAt: window,
    });
    expect(returnArgs._sum).toEqual({ refundAmount: true });
  });

  it("REG-B456-basis (legacy term, SA-1050 rule 4): an invoice with NO event keys on {status:WRITTEN_OFF, writtenOffAt:window, no events} -- never issueDate -- reads only CONFIRMED payments, and sums the unpaid balance at write-off (payments include credit-note-applied amounts, same relation getBadDebtsReport already reads)", async () => {
    const db = stubDb({
      invoices: [
        {
          total: D(500),
          taxAmount: D(0),
          issueDate: new Date("2026-01-01"), // outside `window` -- must not gate this query
          // cash 150 + credit-note-applied 50, both CONFIRMED (PAID).
          payments: [{ amount: D(150) }, { amount: D(50) }],
        },
      ],
    });

    const total = await fetchBadDebtExpense(db, "tenant-1", window);

    const args = db.invoice.findMany.mock.calls[0][0];
    expect(args.where.tenantId).toBe("tenant-1");
    expect(args.where.status).toBe(InvoiceStatus.WRITTEN_OFF);
    expect(args.where.writtenOffAt).toEqual(window);
    expect(args.where.writeOffEvents).toEqual({ none: {} }); // an evented invoice is read from the ledger, once
    expect(args.where.issueDate).toBeUndefined();
    // Fix-round finding 1: a VOIDed (bounced) or DRAFT (unconfirmed) payment
    // row must never look like recovered money.
    expect(args.select.payments.where).toEqual(CONFIRMED_PAYMENT);
    expect(total).toBe(300);
  });

  it("SA-1050 rule 4 (ledger term): Σ preTax of the events whose `at` is in the window, scoped to the tenant", async () => {
    const db = stubDb({ eventPreTax: D("50.00"), invoices: [] });

    const total = await fetchBadDebtExpense(db, "tenant-1", window);

    expect(db.invoiceWriteOffEvent.aggregate).toHaveBeenCalledWith({
      where: { tenantId: "tenant-1", at: window },
      _sum: { preTax: true },
    });
    expect(total).toBe(50);
  });

  it("SA-1050 rule 4: ledger + legacy add, a reinstate's negative row reduces the window it lands in, and the sum is never below the rows", async () => {
    const db = stubDb({
      eventPreTax: D("-100.00"), // a March reinstate of a January write-off, plus its re-write-off of +50
      invoices: [{ total: D(107), taxAmount: D(7), payments: [{ amount: D(53.5) }] }],
    });

    expect(await fetchBadDebtExpense(db, "tenant-1", window)).toBe(-50); // -100.00 + 50.00 (legacy 53.50 owing, 50.00 pre-tax)
  });

  it("SA-1050 rule 4: per-invoice rounding -- three 10.70 invoices (tax 0.70, 0.03 paid) are 9.97 each, 29.91, where sum-then-round read 29.92", async () => {
    const one = { total: D("10.70"), taxAmount: D("0.70"), payments: [{ amount: D("0.03") }] };
    const db = stubDb({ invoices: [one, one, one] });

    expect(await fetchBadDebtExpense(db, "tenant-1", window)).toBe(29.91);
  });

  it("REG-B456-tax (fix-round finding 3): bad-debt expense is the PRE-TAX share of the unpaid balance -- uncollected sales tax is a liability reversal, not an expense", async () => {
    const db = stubDb({
      invoices: [
        {
          total: D(500),
          taxAmount: D(50),
          issueDate: new Date("2026-01-01"),
          payments: [], // fully unpaid
        },
      ],
    });

    const total = await fetchBadDebtExpense(db, "tenant-1", window);

    // unpaid 500 * (500-50)/500 -> 450, not the tax-inclusive 500.
    expect(total).toBe(450);
  });

  it("REG-B440-tax (2026-09-16 amendment): gross excludes BOTH regular and category tax via one taxAmount subtraction; shipping/discount stay in gross", async () => {
    // subtotal 400, discount 20, shippingFee 15, regularTax 20, categoryTax 30
    // -> taxAmount 50, total 445. gross = total - taxAmount = subtotal - discount + shippingFee = 395.
    const db = stubDb({
      invoiceAgg: { _sum: { total: D(445), taxAmount: D(50) } },
      creditNoteAgg: { _sum: { amount: D(0) } },
      returnAgg: { _sum: { refundAmount: D(0) } },
    });

    const result = await fetchAccrualNetSales(db, "tenant-1", window);

    expect(result.gross).toBe(395);
  });

  it("REG-B440-bycustomer (fix-round finding 4): fetchAccrualNetSalesByCustomer groups by customerId across all three reads, unions the customer set, and never clamps a CN-only customer's negative net", async () => {
    const db = stubDb({
      invoiceGroupBy: [{ customerId: "c1", _sum: { total: D(500), taxAmount: D(0) } }],
      creditNoteGroupBy: [
        { customerId: "c1", _sum: { amount: D(200) } },
        { customerId: "c2", _sum: { amount: D(200) } },
      ],
      returnGroupBy: [{ customerId: "c1", _sum: { refundAmount: D(50) } }],
    });

    const result = await fetchAccrualNetSalesByCustomer(db, "tenant-1", window);

    const invoiceArgs = db.invoice.groupBy.mock.calls[0][0];
    expect(invoiceArgs.by).toEqual(["customerId"]);
    expect(invoiceArgs.where).toEqual({
      tenantId: "tenant-1",
      status: { notIn: [InvoiceStatus.DRAFT, InvoiceStatus.VOID] },
      legacyDocumentId: null,
      issueDate: window,
    });

    const cnArgs = db.creditNote.groupBy.mock.calls[0][0];
    expect(cnArgs.by).toEqual(["customerId"]);
    expect(cnArgs.where).toEqual({
      tenantId: "tenant-1",
      createdAt: window,
      status: { not: CreditNoteStatus.VOID },
      OR: [{ invoiceId: null }, { invoice: { legacyDocumentId: null } }],
    });

    const returnArgs = db.return.groupBy.mock.calls[0][0];
    expect(returnArgs.by).toEqual(["customerId"]);
    expect(returnArgs.where).toEqual({
      tenantId: "tenant-1",
      refundMethod: "EXTERNAL_REFUND",
      refundedAt: window,
    });

    expect(result.size).toBe(2); // union of c1 (all 3 reads) and c2 (CN only)
    expect(result.get("c1")).toEqual({
      gross: 500,
      creditNotes: 200,
      externalRefunds: 50,
      net: 250,
    });
    expect(result.get("c2")).toEqual({ gross: 0, creditNotes: 200, externalRefunds: 0, net: -200 });
  });

  describe("SA-840 R6 (B704 / #1477, B1226): a refund that includes tax takes only its NET off net sales", () => {
    // The R1 invoice: 50.00 net + 4.00 tax + 10.00 levy = 64.00; gross (pre-tax) sales = 64 - 14 = 50.
    const invoiceAgg = { _sum: { total: D(64), taxAmount: D(14) } };
    const SPLIT = { _sum: { creditTax: D(4), creditCategoryTax: D(10) } };

    it("REG-B704 R6: a cash EXTERNAL_REFUND of 64.00 (split 50 / 4 / 10) nets -50.00 of sales, never -64.00", async () => {
      // wrong today: externalRefunds 64 and net -14 (the tax is subtracted from a pre-tax figure)
      const db = stubDb({ invoiceAgg, creditNoteAgg: { _sum: { amount: D(0) } } });
      db.return.aggregate.mockImplementation(async (args: any) => {
        if (args.where.refundMethod === "CREDIT_NOTE") return { _sum: {} };
        if (args.where.creditSubtotal) return SPLIT; // the rows that carry a frozen split
        return { _sum: { refundAmount: D(64) } };
      });
      const result = await fetchAccrualNetSales(db, "tenant-1", window);
      expect(result).toEqual({ gross: 50, creditNotes: 0, externalRefunds: 50, net: 0 });
    });

    it("REG-B704 R6: a legacy EXTERNAL_REFUND row (no split) still nets its refundAmount (it was NET-only)", async () => {
      // guard: rows written before this fix have no creditSubtotal; they keep subtracting refundAmount
      const db = stubDb({ invoiceAgg, creditNoteAgg: { _sum: { amount: D(0) } } });
      db.return.aggregate.mockImplementation(async (args: any) =>
        args.where.creditSubtotal || args.where.refundMethod === "CREDIT_NOTE"
          ? { _sum: {} }
          : { _sum: { refundAmount: D(50) } },
      );
      expect((await fetchAccrualNetSales(db, "tenant-1", window)).externalRefunds).toBe(50);
    });

    it("REG-B704 R6: the store-credit note of 64.00 nets -50.00, the tax of its CREDIT_NOTE return read by refundedAt", async () => {
      // wrong today: creditNotes 64 and net -14
      const db = stubDb({ invoiceAgg, creditNoteAgg: { _sum: { amount: D(64) } } });
      db.return.aggregate.mockImplementation(async (args: any) =>
        args.where.refundMethod === "CREDIT_NOTE" ? SPLIT : { _sum: {} },
      );
      const result = await fetchAccrualNetSales(db, "tenant-1", window);
      expect(result).toEqual({ gross: 50, creditNotes: 50, externalRefunds: 0, net: 0 });
      const cnReturnArgs = db.return.aggregate.mock.calls
        .map((c: any) => c[0])
        .find((a: any) => a.where.refundMethod === "CREDIT_NOTE");
      expect(cnReturnArgs.where).toMatchObject({ tenantId: "tenant-1", refundedAt: window });
    });

    it("REG-B704 R6: the per-customer reader agrees with the aggregate reader", async () => {
      const db = stubDb({
        invoiceGroupBy: [{ customerId: "c1", _sum: { total: D(64), taxAmount: D(14) } }],
      });
      db.return.groupBy.mockImplementation(async (args: any) => {
        if (args.where.refundMethod === "CREDIT_NOTE") return [];
        if (args.where.creditSubtotal) return [{ customerId: "c1", ...SPLIT }];
        return [{ customerId: "c1", _sum: { refundAmount: D(64) } }];
      });
      const result = await fetchAccrualNetSalesByCustomer(db, "tenant-1", window);
      expect(result.get("c1")).toEqual({ gross: 50, creditNotes: 0, externalRefunds: 50, net: 0 });
    });

    describe("SA-980: the store-credit term is keyed on how the return was settled, never on its kind", () => {
      // 10.00 + 8% = 10.80. The invoice's pre-tax sales are 10.00 and the credit note is the GROSS 10.80.
      const invoice10 = { _sum: { total: D(10.8), taxAmount: D(0.8) } };
      const returnRows = (rows: Array<Record<string, unknown>>) => async (args: any) => {
        const w = args.where;
        const hit = rows.filter(
          (r) =>
            (w.kind === undefined || r.kind === w.kind) &&
            (w.refundMethod === undefined || r.refundMethod === w.refundMethod) &&
            (w.creditNoteId === undefined || r.creditNoteId != null) &&
            (w.status === undefined || r.status === w.status) &&
            (w.creditSubtotal === undefined || r.creditSubtotal != null),
        );
        const sum = (k: string) => hit.reduce((t, r) => t + Number(r[k] ?? 0), 0);
        return {
          _sum: {
            refundAmount: D(sum("refundAmount")),
            creditTax: D(sum("creditTax")),
            creditCategoryTax: D(sum("creditCategoryTax")),
          },
        };
      };
      const noteReturn = (kind: "STANDARD" | "INLINE", status = "REFUNDED") => ({
        kind,
        status,
        refundMethod: "CREDIT_NOTE",
        creditNoteId: "cn-1",
        refundAmount: 10.8,
        creditTax: 0.8,
        creditCategoryTax: 0,
      });

      it("REG-B704 SA-980: an INLINE store-credit return of 10.00 + 8% takes 10.00 off net sales, not 10.80", async () => {
        // wrong at 9e50ad230: the INLINE return's tax is not read back (kind STANDARD filter), so creditNotes is 10.80 and net -0.80
        const db = stubDb({ invoiceAgg: invoice10, creditNoteAgg: { _sum: { amount: D(10.8) } } });
        db.return.aggregate.mockImplementation(returnRows([noteReturn("INLINE")]));
        const result = await fetchAccrualNetSales(db, "tenant-1", window);
        expect(result).toEqual({ gross: 10, creditNotes: 10, externalRefunds: 0, net: 0 });
      });

      it("SA-980 guard: the STANDARD store-credit case is unchanged (10.00 off)", async () => {
        const db = stubDb({ invoiceAgg: invoice10, creditNoteAgg: { _sum: { amount: D(10.8) } } });
        db.return.aggregate.mockImplementation(returnRows([noteReturn("STANDARD")]));
        const result = await fetchAccrualNetSales(db, "tenant-1", window);
        expect(result).toEqual({ gross: 10, creditNotes: 10, externalRefunds: 0, net: 0 });
      });

      it("REG-B704 SA-980: a CANCELLED inline store-credit return takes nothing off net sales (the cancel voids the note, the frozen tax stays on the row)", async () => {
        // wrong at 0072e9ef2: the filter still matches the CANCELLED row, so its 0.80 is read as a credit-note tax and net is 10.80
        const db = stubDb({ invoiceAgg: invoice10, creditNoteAgg: { _sum: { amount: D(0) } } });
        db.return.aggregate.mockImplementation(returnRows([noteReturn("INLINE", "CANCELLED")]));
        const result = await fetchAccrualNetSales(db, "tenant-1", window);
        expect(result).toEqual({ gross: 10, creditNotes: 0, externalRefunds: 0, net: 10 });
      });

      it("SA-980 guard: an INLINE external refund of 10.80 with a frozen split takes 10.00 off", async () => {
        const db = stubDb({ invoiceAgg: invoice10, creditNoteAgg: { _sum: { amount: D(0) } } });
        db.return.aggregate.mockImplementation(
          returnRows([
            {
              kind: "INLINE",
              refundMethod: "EXTERNAL_REFUND",
              refundAmount: 10.8,
              creditSubtotal: 10,
              creditTax: 0.8,
              creditCategoryTax: 0,
            },
          ]),
        );
        const result = await fetchAccrualNetSales(db, "tenant-1", window);
        expect(result).toEqual({ gross: 10, creditNotes: 0, externalRefunds: 10, net: 0 });
      });

      it("REG-B704 SA-980 pin: refund-net-terms.ts has no `kind:` literal (a return's kind never decides its tax term)", () => {
        const src = readFileSync(join(__dirname, "refund-net-terms.ts"), "utf8");
        expect(src).not.toMatch(/\bkind\s*:/);
      });
    });
  });
});

// #2118: the B440 arithmetic lives in ONE pure function the sales-facts layer shares with
// the two fetchers above (whose own pins stay untouched — they are the "signatures and stubs
// unchanged" proof).
describe("netOf — the one B440 net composition (#2118)", () => {
  it("REG-netOf-compose: net = gross - creditNotes - externalRefunds", () => {
    expect(netOf({ gross: 500, creditNotes: 200, externalRefunds: 50 })).toEqual({
      gross: 500,
      creditNotes: 200,
      externalRefunds: 50,
      net: 250,
    });
  });

  it("REG-netOf-round: every term is rounded to cents BEFORE it is subtracted (no float drift)", () => {
    // 0.1 + 0.2 = 0.30000000000000004 — must never reach a term or the net.
    expect(netOf({ gross: 0.1 + 0.2, creditNotes: 0.1, externalRefunds: 0 })).toEqual({
      gross: 0.3,
      creditNotes: 0.1,
      externalRefunds: 0,
      net: 0.2,
    });
    // Half a cent rounds away from zero on EACH term (roundMoney's policy), then the net is
    // taken from the ROUNDED terms: 2.14 - 0.01 - 1.01 = 1.12. Subtracting the raw values
    // first (2.135 - 0.005 - 1.005 = 1.125) would round to 1.13 — the order is the contract.
    expect(netOf({ gross: 2.135, creditNotes: 0.005, externalRefunds: 1.005 })).toEqual({
      gross: 2.14,
      creditNotes: 0.01,
      externalRefunds: 1.01,
      net: 1.12,
    });
  });

  it("REG-netOf-negative: never clamped — a credit-heavy window nets negative", () => {
    expect(netOf({ gross: 0, creditNotes: 200, externalRefunds: 0.5 }).net).toBe(-200.5);
  });

  it("REG-netOf-shared: both fetchers return exactly netOf of their own sums", async () => {
    const db = stubDb({
      invoiceAgg: { _sum: { total: D("100.10"), taxAmount: D("0.20") } },
      creditNoteAgg: { _sum: { amount: D("0.30") } },
      returnAgg: { _sum: { refundAmount: D("0.60") } },
      invoiceGroupBy: [{ customerId: "c1", _sum: { total: D("100.10"), taxAmount: D("0.20") } }],
      creditNoteGroupBy: [{ customerId: "c1", _sum: { amount: D("0.30") } }],
      returnGroupBy: [{ customerId: "c1", _sum: { refundAmount: D("0.60") } }],
    });
    const window = { gte: new Date("2026-06-01"), lte: new Date("2026-06-30") };
    const expected = netOf({ gross: 100.1 - 0.2, creditNotes: 0.3, externalRefunds: 0.6 });

    expect(expected).toEqual({ gross: 99.9, creditNotes: 0.3, externalRefunds: 0.6, net: 99 });
    expect(await fetchAccrualNetSales(db, "tenant-1", window)).toEqual(expected);
    expect((await fetchAccrualNetSalesByCustomer(db, "tenant-1", window)).get("c1")).toEqual(
      expected,
    );
  });
});

describe("cost index", () => {
  const rows = [
    { productId: "p1", effectiveAt: new Date("2026-06-10"), avgCostAfter: D(3) },
    { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(2) }, // out of order
    { productId: "p2", effectiveAt: new Date("2026-06-05"), avgCostAfter: D(7) },
    { productId: "p1", effectiveAt: new Date("2026-06-20"), avgCostAfter: null }, // skipped
  ];

  it("buildCostIndex groups by product, sorts, Number()s, and skips null snapshots", () => {
    const index = buildCostIndex(rows);

    expect(index.get("p1")).toEqual([
      { t: new Date("2026-06-01").getTime(), cost: 2 },
      { t: new Date("2026-06-10").getTime(), cost: 3 },
    ]);
    expect(index.get("p2")).toHaveLength(1);
  });

  it("costAt picks the latest snapshot at or before the date (inclusive <=)", () => {
    const index = buildCostIndex(rows);

    expect(costAt(index, "p1", new Date("2026-05-31"))).toBeNull(); // before first
    expect(costAt(index, "p1", new Date("2026-06-01"))).toBe(2); // exact match inclusive
    expect(costAt(index, "p1", new Date("2026-06-05"))).toBe(2); // between → earlier
    expect(costAt(index, "p1", new Date("2026-06-10"))).toBe(3);
    expect(costAt(index, "p1", new Date("2026-07-01"))).toBe(3); // after last → last
    expect(costAt(index, "unknown", new Date("2026-06-05"))).toBeNull();
  });
});

describe("resolveUnitCost fallback ladder", () => {
  const at = new Date("2026-06-05");
  const index = buildCostIndex([
    { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(2) },
  ]);

  it("a point-in-time snapshot wins even for STANDARD products", () => {
    const facts = { costingMethod: "STANDARD", standardCost: D(9), averageCost: D(5) };
    expect(resolveUnitCost(index, "p1", at, facts)).toBe(2);
  });

  it("no snapshot + STANDARD → standardCost", () => {
    const facts = { costingMethod: "STANDARD", standardCost: D(9), averageCost: D(5) };
    expect(resolveUnitCost(index, "p2", at, facts)).toBe(9);
  });

  it("no snapshot + non-STANDARD → current averageCost", () => {
    const facts = { costingMethod: "FIFO", standardCost: null, averageCost: D(5) };
    expect(resolveUnitCost(index, "p2", at, facts)).toBe(5);
  });

  it("nothing at all → 0; missing facts → 0", () => {
    expect(
      resolveUnitCost(index, "p2", at, {
        costingMethod: "FIFO",
        standardCost: null,
        averageCost: null,
      }),
    ).toBe(0);
    expect(resolveUnitCost(index, "p2", at, undefined)).toBe(0);
  });
});

describe("estimateCogs", () => {
  const index = buildCostIndex([
    { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(2) },
    { productId: "p1", effectiveAt: new Date("2026-06-10"), avgCostAfter: D(3) },
  ]);
  const facts = new Map([
    ["p1", { costingMethod: "FIFO", standardCost: null, averageCost: D(99) }],
  ]);

  it("costs each line at its OWN issueDate (lines straddling a snapshot differ)", () => {
    const lines = [
      { productId: "p1", costPieces: 5, issueDate: new Date("2026-06-05"), isTobacco: false },
      { productId: "p1", costPieces: 3, issueDate: new Date("2026-06-15"), isTobacco: false },
    ];
    expect(estimateCogs(lines, index, facts)).toBe(19); // 5×2 + 3×3
  });

  it("ad-hoc lines (null productId) contribute nothing", () => {
    const lines = [
      { productId: null, costPieces: 100, issueDate: new Date("2026-06-05"), isTobacco: false },
    ];
    expect(estimateCogs(lines, index, facts)).toBe(0);
  });

  it("excludeTobacco skips tobacco lines", () => {
    const lines = [
      { productId: "p1", costPieces: 5, issueDate: new Date("2026-06-05"), isTobacco: true },
      { productId: "p1", costPieces: 1, issueDate: new Date("2026-06-05"), isTobacco: false },
    ];
    expect(estimateCogs(lines, index, facts, { excludeTobacco: true })).toBe(2);
    expect(estimateCogs(lines, index, facts)).toBe(12);
  });
});

describe("fetchers", () => {
  it("fetchCostIndex skips the query entirely for an empty product set", async () => {
    const db = stubDb();
    const index = await fetchCostIndex(db, [], new Date());
    expect(index.size).toBe(0);
    expect(db.stockMovement.findMany).not.toHaveBeenCalled();
  });

  it("fetchCostIndex queries snapshots only — any type, non-null avgCostAfter", async () => {
    const until = new Date("2026-06-30");
    const db = stubDb({
      movements: [{ productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(2) }],
    });

    const index = await fetchCostIndex(db, ["p1"], until);

    // B562: keyed on effectiveAt (the accounting date), createdAt + id only break ties.
    expect(db.stockMovement.findMany).toHaveBeenCalledWith({
      where: {
        productId: { in: ["p1"] },
        avgCostAfter: { not: null },
        effectiveAt: { lte: until },
      },
      select: {
        productId: true,
        effectiveAt: true,
        createdAt: true,
        avgCostAfter: true,
        notes: true,
      },
      orderBy: [{ effectiveAt: "asc" }, { createdAt: "asc" }, { id: "asc" }],
    });
    expect(costAt(index, "p1", until)).toBe(2);
  });

  it("fetchProductCostFacts maps products by id and skips empty sets", async () => {
    const empty = stubDb();
    expect((await fetchProductCostFacts(empty, [])).size).toBe(0);
    expect(empty.product.findMany).not.toHaveBeenCalled();

    const db = stubDb({
      products: [{ id: "p1", costingMethod: "FIFO", standardCost: null, averageCost: D(4) }],
    });
    const facts = await fetchProductCostFacts(db, ["p1"]);
    expect(facts.get("p1")).toEqual({
      costingMethod: "FIFO",
      standardCost: null,
      averageCost: D(4),
    });
  });
});

describe("W-3321: a sale's cost around a pack answer", () => {
  const t = (d: string) => new Date(`2026-06-${d}T12:00:00Z`);
  const answer = (day: string, to: number, reading: string, costAnswer?: string) => ({
    id: `a${day}`,
    entityId: "p1",
    createdAt: t(day),
    meta: { reading, to, ...(costAnswer ? { costAnswer } : {}) },
  });
  const cost = (day: string, avgCostAfter: number, notes: string | null = null) => ({
    productId: "p1",
    effectiveAt: t(day),
    createdAt: t(day),
    avgCostAfter: D(avgCostAfter),
    notes,
  });
  const costOn = async (movements: any[], answers: any[], day = "28") =>
    costAt(await fetchCostIndex(stubDb({ movements, answers }), ["p1"], t("30")), "p1", t(day));

  it.each([
    ["Boxes", [answer("10", 5, "box")], 10],
    ["Boxes, cost for a piece", [answer("10", 5, "box", "piece")], 50],
    ["Pieces", [answer("10", 5, "piece")], 50],
    ["Pieces, cost for a box", [answer("10", 5, "piece", "box")], 10],
    ["Boxes twice at the same size", [answer("10", 5, "box"), answer("12", 5, "box")], 2],
  ])("an average written before %s", async (_name, answers, right) => {
    expect(await costOn([cost("05", 50)], answers)).toBe(right);
  });

  it("the answer's own cost row is in the new unit already; a later answer still counts", async () => {
    const own = cost("10", 10, "Units per box set to 5");
    expect(await costOn([own], [answer("10", 5, "box")])).toBe(10);
    expect(await costOn([own], [answer("10", 5, "box"), answer("12", 5, "box")])).toBe(2);
  });

  it("the order of writing decides, not the day the row counts for", async () => {
    const backdated = { ...cost("12", 10), effectiveAt: t("05") };
    expect(await costOn([backdated], [answer("10", 5, "box")])).toBe(10);
  });

  it.each([
    ["4 boxes typed as boxes", { qty: 20, boxes: 4, pieces: 0, unitsPerBox: 5 }, "12", 20],
    ["a plain line sold before Boxes", { qty: 4 }, "05", 20],
    ["a line with no stored size on a product with one", { qty: 4 }, "12", 4],
    // already in pieces, so an answer after it moves only its cost: 20 x 50 again, from today's 10
    ["boxes typed before Boxes", { qty: 20, boxes: 4, pieces: 0, unitsPerBox: 5 }, "05", 100],
    ["a dozen by its label before Boxes", { qty: 12, unitsPerBox: 12, unitLabel: "Dz" }, "05", 60],
  ])("counts %s in today's pieces", async (_name, units, day, right) => {
    const item = {
      productId: "p1",
      subtotal: D(1),
      boxes: null,
      pieces: null,
      unitsPerBox: null,
      unitLabel: null,
      createdAt: t(day),
      product: { name: "Water", isTobacco: false, unitsPerBox: 5 },
      ...units,
    };
    const db = stubDb({
      invoices: [{ issueDate: t(day), paidAt: null, items: [item] }],
      answers: [answer("10", 5, "box")],
    });
    const window = { from: t("01"), to: t("30"), dateBasis: "issueDate" as const };
    expect((await fetchInvoicedSaleLines(db, window))[0].costPieces).toBe(right);
  });
});

describe("small helpers", () => {
  it("soldProductIds dedupes and drops nulls", () => {
    expect(
      soldProductIds([
        { productId: "p1" },
        { productId: null },
        { productId: "p1" },
        { productId: "p2" },
      ]),
    ).toEqual(["p1", "p2"]);
  });

  it("roundQty rounds to 3dp and zeroes non-finite input", () => {
    expect(roundQty(0.1 + 0.2)).toBe(0.3);
    expect(roundQty(1.23456)).toBe(1.235);
    expect(roundQty(Number.NaN)).toBe(0);
    expect(roundQty(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe("knownPieceCostAt (W-1498 T3: no current-average fallback)", () => {
  const at = new Date("2026-06-05");
  const snap = (cost: number) =>
    buildCostIndex([
      { productId: "p1", effectiveAt: new Date("2026-06-01"), avgCostAfter: D(cost) },
    ]);
  const none = buildCostIndex([]);

  it("a snapshot at or before the day wins", () => {
    expect(knownPieceCostAt(snap(1.2), "p1", at, undefined)).toBe(1.2);
  });

  it("no snapshot + STANDARD costing -> the standard cost", () => {
    const facts = { costingMethod: "STANDARD", standardCost: D(0.9), averageCost: D(3) } as any;
    expect(knownPieceCostAt(none, "p1", at, facts)).toBe(0.9);
  });

  it("no snapshot + AVERAGE costing -> unknown (today's average is not the cost at the sale day)", () => {
    const facts = { costingMethod: "AVERAGE", standardCost: null, averageCost: D(3) } as any;
    expect(knownPieceCostAt(none, "p1", at, facts)).toBeNull();
  });

  it("a zero snapshot is unknown, not free", () => {
    expect(knownPieceCostAt(snap(0), "p1", at, undefined)).toBeNull();
  });

  it("no snapshot and no facts -> unknown", () => {
    expect(knownPieceCostAt(none, "p1", at, undefined)).toBeNull();
  });
});

// ─── 662 S1: fetchBadDebtTotals, the one formula behind the Bad Debts report figures ──────────────────────────
describe("fetchBadDebtTotals (662 S1)", () => {
  const win = { gte: new Date("2026-03-01"), lte: new Date("2026-03-31") };

  /** A ledger stub that answers each aggregate by its `kind` filter, like the real table would. */
  const ledgerDb = (rows: { writeOff?: any; reinstate?: any; preTax?: any; invoices?: any[] }) => {
    const db = stubDb({ invoices: rows.invoices ?? [] });
    db.invoiceWriteOffEvent.aggregate = jest.fn().mockImplementation(async (args: any) => {
      const kind = args?.where?.kind;
      if (args?._sum?.preTax) return { _sum: { preTax: rows.preTax ?? null } };
      if (kind === "WRITE_OFF") return { _sum: { amount: rows.writeOff ?? null } };
      if (kind === "REINSTATE") return { _sum: { amount: rows.reinstate ?? null } };
      return { _sum: {} };
    });
    return db;
  };

  it("T1 fetchBadDebtTotals: one 107.00 (tax 7.00) write-off in the window", async () => {
    const db = ledgerDb({ writeOff: D("107.00"), preTax: D("100.00") });

    expect(await fetchBadDebtTotals(db, "tenant-1", win)).toEqual({
      writtenOff: 107,
      reinstated: 0,
      net: 107,
      preTax: 100,
      salesTax: 7,
    });
  });

  it("T2 the March of the SA-1050 recovery run", async () => {
    const db = ledgerDb({ writeOff: D("53.50"), reinstate: D("-107.00"), preTax: D("-50.00") });

    expect(await fetchBadDebtTotals(db, "tenant-1", win)).toEqual({
      writtenOff: 53.5,
      reinstated: 107,
      net: -53.5,
      preTax: -50,
      salesTax: -3.5,
    });
    expect(await fetchBadDebtExpense(db, "tenant-1", win)).toBe(-50);
  });

  it("T3 an un-evented legacy write-off counts its tax", async () => {
    const db = ledgerDb({
      invoices: [{ total: D("10.70"), taxAmount: D("0.70"), payments: [{ amount: D("0.03") }] }],
    });

    expect(await fetchBadDebtTotals(db, "tenant-1", win)).toMatchObject({
      writtenOff: 10.67,
      preTax: 9.97,
      salesTax: 0.7,
    });
  });

  it("T4 every query is tenant-scoped", async () => {
    const db = ledgerDb({ writeOff: D("1.00"), preTax: D("1.00") });

    await fetchBadDebtTotals(db, "tenant-1", win);

    const calls = [
      ...db.invoiceWriteOffEvent.aggregate.mock.calls,
      ...db.invoice.findMany.mock.calls,
    ];
    expect(calls.length).toBeGreaterThanOrEqual(4);
    for (const [args] of calls) expect(args.where.tenantId).toBe("tenant-1");
  });
});
