import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import { EstimatesService } from "./estimates.service";
import { PrismaService } from "../prisma/prisma.service";
import { EntitlementsService } from "../billing/entitlements.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { computeLineSubtotal } from "@routeflow/pricing";
import {
  ESTIMATE_ACTION_VALUES,
  ESTIMATE_MOVES,
  ESTIMATE_STATUS_VALUES,
  TERMINAL_ESTIMATE_STATUSES,
  canMoveEstimate,
  type EstimateAction,
  type EstimateStatus,
} from "@routeflow/types";
import { SellingRestrictionsService } from "../selling-restrictions/selling-restrictions.service";
import { NO_PRICE_RIGHTS } from "../common/testing/no-rights-actor";

// SA-1034: this spec tests estimate / template behaviour, not the price-edit capability (see price-edit-sites.pin.spec.ts).
jest.mock("../auth/permissions/price-edit", () => ({
  priceEditAllowedFor: jest.fn().mockResolvedValue(true),
}));

// B8: accept() had no status guard and convertToInvoice() was a read-then-write
// with no transaction, so a double-click (re-accept a CONVERTED estimate, or two
// concurrent converts) could mint a second invoice for the same estimate. Both
// paths now claim their status transition atomically via a conditional
// updateMany before doing any invoice work.
describe("EstimatesService — B8 accept/convert duplicate-invoice race", () => {
  let service: EstimatesService;
  let prisma: ReturnType<typeof createMockPrisma>;

  // B100/F16b harness note: convertToInvoice routes its mint through
  // NumberingService once P1/P2 land — EstimatesService does not inject it yet, so
  // this provider is unused by today's code and only backs the new REG-B100/pin
  // tests below (cause-ruling.md §2 D3). Default resolves to the same
  // "INV-2026-0001" the pre-B100 findFirst-null mock produced.
  const mockNumbering = {
    reserveNext: jest.fn().mockResolvedValue("INV-2026-0001"),
  };

  /** What prisma.invoice.create returns: the created row, with its nested item creates as real rows. */
  const echoInvoice = (id: string, args: any) => ({
    id,
    ...args.data,
    items: (args.data.items?.create ?? []).map((c: any, i: number) => ({
      id: `${id}-ii-${i}`,
      ...c,
    })),
    customer: {},
  });
  const mockLedger = { writeSaleEntries: jest.fn().mockResolvedValue(undefined) };

  beforeEach(async () => {
    prisma = createMockPrisma();
    mockLedger.writeSaleEntries.mockClear();
    mockNumbering.reserveNext.mockClear();
    mockNumbering.reserveNext.mockResolvedValue("INV-2026-0001");
    const mod = await Test.createTestingModule({
      providers: [
        EstimatesService,
        {
          provide: SellingRestrictionsService,
          useValue: { assertLinesSellable: jest.fn().mockResolvedValue(undefined) },
        },
        { provide: PrismaService, useValue: prisma },
        // flag.msrp defaults OFF so convertToInvoice's MSRP snapshot is a no-op.
        {
          provide: EntitlementAuthority,
          inject: [EntitlementsService],
          useFactory: (e: { hasFlag?: (t: string, k: string) => Promise<boolean> }) => ({
            can: (t: string, k: string) => e.hasFlag?.(t, k) ?? Promise.resolve(false),
          }),
        },
        {
          provide: EntitlementsService,
          useValue: { hasFlag: jest.fn().mockResolvedValue(false) },
        },
        { provide: NumberingService, useValue: mockNumbering },
        { provide: RegulatedLedgerService, useValue: mockLedger },
      ],
    }).compile();
    service = mod.get(EstimatesService);
  });

  describe("accept()", () => {
    it("throws and does not flip status when the estimate is already CONVERTED", async () => {
      // The atomic claim via claimTransition excludes ONLY CONVERTED in its WHERE
      // (accept() deliberately keeps DECLINED eligible — see the service's accept()
      // comment), so a re-accept attempt on a CONVERTED row matches zero rows.
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      // PIN-B70 T27 (bug-test-plan.md): once accept() routes its count-0 path
      // through a findFirst lookup to tell "missing" (404) apart from "wrong
      // status" (400), this mock must resolve a non-terminal row so this test's
      // 400 assertion below keeps holding after fix-b70 lands. Extending, not
      // replacing — HEAD ignores this mock entirely today.
      // F3 (#711 review): was mocked "SENT" — harmless under the old hardcoded
      // message, but accept() excludes ONLY CONVERTED, so a real count-0 here
      // means the row genuinely IS CONVERTED (matching this test's own name).
      // The message is now built from this mock, so it must be realistic.
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "CONVERTED" });

      await expect(service.accept("est-1")).rejects.toThrow(BadRequestException);
      await expect(service.accept("est-1")).rejects.toThrow(
        "Converted estimates cannot be re-accepted",
      );

      // Exact match, not objectContaining: pins the WHOLE where key-set (rc-b70
      // finding 2 — { id, status }, no tenant key) so a stray extra key would
      // fail this test instead of silently passing.
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith({
        where: { id: "est-1", status: { in: [...ESTIMATE_MOVES.accept] } },
        data: { status: "ACCEPTED" },
      });
      // A losing claim must never fall through to the final read/return.
      expect(prisma.estimate.findUniqueOrThrow).not.toHaveBeenCalled();
    });

    it("claims the status and returns the updated estimate when not CONVERTED", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUniqueOrThrow.mockResolvedValue({ id: "est-1", status: "ACCEPTED" });

      const result = await service.accept("est-1");

      expect(result).toEqual({ id: "est-1", status: "ACCEPTED" });
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith({
        where: { id: "est-1", status: { in: [...ESTIMATE_MOVES.accept] } },
        data: { status: "ACCEPTED" },
      });
    });
  });

  describe("convertToInvoice()", () => {
    it("throws and creates no invoice when a concurrent convert already won the claim", async () => {
      // Simulates the losing side of a race: another request's claim already
      // flipped ACCEPTED -> CONVERTED first, so this updateMany matches nothing.
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      // B659: the pre-flight now also reads subtotal/discount/taxAmount/total for the money
      // guards (finding 5) — trivially-passing values here so this stays a pure race-loss repro.
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-1",
        status: "ACCEPTED",
        subtotal: 0,
        discount: 0,
        taxAmount: 0,
        total: 0,
        items: [],
      });

      await expect(service.convertToInvoice("est-1")).rejects.toThrow(BadRequestException);
      await expect(service.convertToInvoice("est-1")).rejects.toThrow(
        "Only ACCEPTED estimates can be converted",
      );

      expect(prisma.estimate.updateMany).toHaveBeenCalledWith({
        where: { id: "est-1", status: { in: [...ESTIMATE_MOVES.convert] } },
        data: { status: "CONVERTED" },
      });
      expect(prisma.invoice.create).not.toHaveBeenCalled();
    });

    it("claims the status before creating the invoice, and mints exactly one invoice", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-1",
        status: "ACCEPTED",
        customerId: "cust-1",
        subtotal: 100,
        taxAmount: 10,
        discount: 0,
        total: 110,
        notes: null,
        terms: null,
        items: [
          {
            description: "Widget",
            productId: "prod-1",
            qty: 2,
            unitPrice: 50,
            subtotal: 100,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-1", args)),
      );

      const inv = await service.convertToInvoice("est-1");

      expect(inv).toMatchObject({ id: "inv-1", customerId: "cust-1", status: "DRAFT" });
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith({
        where: { id: "est-1", status: { in: [...ESTIMATE_MOVES.convert] } },
        data: { status: "CONVERTED" },
      });

      // The claim must land strictly before the invoice is created — that
      // ordering is what makes the claim atomic protection instead of decoration.
      const claimOrder = prisma.estimate.updateMany.mock.invocationCallOrder[0];
      const createOrder = prisma.invoice.create.mock.invocationCallOrder[0];
      expect(claimOrder).toBeLessThan(createOrder);
    });

    // B294: convertToInvoice hardcoded `taxRate: 0` on every converted line —
    // the same bug fixed for order-derived invoice lines in
    // invoices.service.ts (REG-B294). A taxed estimate (subtotal 100, taxAmount
    // 10 -> effective rate 0.10) must stamp that real rate onto its converted
    // line, not 0, so a later applyPriceAdjustment recompute doesn't silently
    // zero the tax.
    it("REG-B294: a converted line stores the tax rate it was converted at (H5: today's tenant rate), not 0", async () => {
      (prisma as any).systemConfig.findFirst.mockResolvedValue({ value: "10" }); // today's rate: 10%
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-294",
        status: "ACCEPTED",
        customerId: "cust-294",
        subtotal: 100,
        taxAmount: 10, // 10 / 100 = 0.10 effective rate
        discount: 0,
        total: 110,
        notes: null,
        terms: null,
        items: [
          {
            description: "Widget",
            productId: "prod-294",
            qty: 2,
            unitPrice: 50,
            subtotal: 100,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-294", args)),
      );

      await service.convertToInvoice("est-294");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      expect(createdLine.taxRate).not.toBe(0);
      expect(createdLine.taxRate).toBeCloseTo(0.1, 4);
    });

    // B294 round 2: convertToInvoice passed `isTaxExempt: false` unconditionally
    // to effectiveTaxRateFromTotals, so an exempt customer whose estimate still
    // carries a stale non-zero taxAmount (from before exemption was set, or a
    // data-entry error) would convert that stale amount into a non-zero line
    // rate. An exempt customer must always convert at rate 0 regardless of what
    // taxAmount says.
    it("REG-B294: an exempt customer's estimate converts with line rate 0 even with a stale non-zero taxAmount", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-294x",
        status: "ACCEPTED",
        customerId: "cust-294x",
        customer: { isTaxExempt: true },
        subtotal: 100,
        taxAmount: 10, // stale non-zero taxAmount on an exempt customer's estimate
        discount: 0,
        total: 100,
        notes: null,
        terms: null,
        items: [
          {
            description: "Widget",
            productId: "prod-294x",
            qty: 2,
            unitPrice: 50,
            subtotal: 100,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-294x", args)),
      );

      await service.convertToInvoice("est-294x");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      expect(createdLine.taxRate).toBe(0);
    });

    // REG-B100-F (cause-ruling.md §3, cause-refutation.md §7.4): convertToInvoice
    // has no P2002 catch today — a concurrent convert's unique-constraint hit
    // propagates as a raw 500. TODAY this rejects with the plain `{ code: "P2002" }`
    // object, not a ConflictException, so the assertion below fails on the type.
    it("REG-B100-F: maps a concurrent convert's P2002 into ConflictException (409), not a raw 500", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-2",
        status: "ACCEPTED",
        customerId: "cust-1",
        subtotal: 100,
        taxAmount: 10,
        discount: 0,
        total: 110,
        notes: null,
        terms: null,
        items: [],
      });
      prisma.invoice.create.mockRejectedValue({
        code: "P2002",
        // the pg driver adapter's shape (B1186): no meta.target, the index rides in the cause
        meta: {
          driverAdapterError: {
            cause: { constraint: { index: "Invoice_tenantId_invoiceNumber_key" } },
          },
        },
      });

      await expect(service.convertToInvoice("est-2")).rejects.toBeInstanceOf(ConflictException);
    });

    // B1186: the convert's own link constraint (one estimate, one invoice) is the same coded 409; any
    // OTHER unique violation propagates untouched instead of reading as an invoice-number conflict.
    describe("B1186 convertToInvoice P2002 goes through the shared reader", () => {
      const arrange = (err: unknown) => {
        prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
        prisma.estimate.findUnique.mockResolvedValue({
          id: "est-2",
          status: "ACCEPTED",
          customerId: "cust-1",
          subtotal: 100,
          taxAmount: 10,
          discount: 0,
          total: 110,
          notes: null,
          terms: null,
          items: [],
        });
        prisma.invoice.create.mockRejectedValue(err);
      };
      it("Estimate_invoiceId_key (adapter shape) => 409", async () => {
        arrange({
          code: "P2002",
          // the pg driver adapter's shape (B1186): no meta.target, the index rides in the cause
          meta: {
            driverAdapterError: { cause: { constraint: { index: "Estimate_invoiceId_key" } } },
          },
        });
        await expect(service.convertToInvoice("est-2")).rejects.toBeInstanceOf(ConflictException);
      });
      it("a native field-array target (no constraint NAME) is not claimed: exact names only", async () => {
        arrange({ code: "P2002", meta: { target: ["tenantId", "invoiceNumber"] } });
        await expect(service.convertToInvoice("est-2")).rejects.toMatchObject({ code: "P2002" });
      });
      it("another constraint propagates untouched", async () => {
        const err = {
          code: "P2002",
          // the pg driver adapter's shape (B1186): no meta.target, the index rides in the cause
          meta: { driverAdapterError: { cause: { constraint: { index: "Tenant_slug_key" } } } },
        };
        arrange(err);
        await expect(service.convertToInvoice("est-2")).rejects.toBe(err);
      });
    });

    // B100/F16b pin (P5, cause-ruling.md §2 D3): convertToInvoice calls
    // numbering.reserveNext("INVOICE", { year, tx }) directly — it has no
    // generateInvoiceNumber helper of its own. TODAY it scans tx.invoice.findFirst
    // instead and never touches NumberingService, so this fails on "was not
    // called".
    it("REG-B100 pin P5: delegates to numbering.reserveNext before the tx instead of scanning tx.invoice.findFirst", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-3",
        status: "ACCEPTED",
        customerId: "cust-1",
        subtotal: 10,
        taxAmount: 1,
        discount: 0,
        total: 11,
        notes: null,
        terms: null,
        items: [],
      });
      mockNumbering.reserveNext.mockResolvedValueOnce("INV-2026-0038");
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-9", args)),
      );

      const inv = await service.convertToInvoice("est-3");

      expect(mockNumbering.reserveNext).toHaveBeenCalledWith(
        "INVOICE",
        expect.objectContaining({ year: new Date().getFullYear() }),
      );
      expect((inv as any).invoiceNumber).toBe("INV-2026-0038");
      expect(prisma.invoice.findFirst).not.toHaveBeenCalled();
    });
  });

  // T4 unit pin — B277 (cause-ruling.md §2 D5, cause-refutation.md §2.7,
  // bug-test-plan.md T4). estimates.service.ts:139 is the ONLY writer of
  // estimateNumber in the repo and reserveNext is already collision-guarded, so
  // this is a zero-risk consistency pin, not a live repro — same construction as
  // the REG-B100-F pin above (convertToInvoice), applied to create() instead.
  // TODAY create() has no try/catch around estimate.create at all, so the raw
  // `{ code: "P2002" }` object propagates unchanged and this fails on the TYPE
  // of the rejection, not an unresolved import or a stub.
  describe("create()", () => {
    // Named `REG-B277` (not a bare `B277 pin`) so the red gate's `-t "REG-B2"`
    // name filter actually collects this repro — the sibling pin below is GREEN
    // today and deliberately stays outside that filter.
    it("REG-B277 pin: maps a P2002 on the estimate number into ConflictException (409), not a raw 500", async () => {
      prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", pricingTier: 1 });
      prisma.estimate.create.mockRejectedValue({
        code: "P2002",
        message:
          "Unique constraint failed on the constraint: `Estimate_tenantId_estimateNumber_key`",
        // the pg driver adapter's shape (B1186): no meta.target, the index rides in the cause
        meta: {
          driverAdapterError: {
            cause: { constraint: { index: "Estimate_tenantId_estimateNumber_key" } },
          },
        },
      });

      await expect(
        service.create(
          {
            customerId: "cust-1",
            items: [{ description: "Widget", unitPrice: 10, qty: 1 }],
          },
          NO_PRICE_RIGHTS,
        ),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    // The same try also spans `items: { create: itemsData }`, so a P2002 raised
    // by some OTHER unique must not be relabelled as a numbering conflict with a
    // retry instruction that cannot help.
    it("B277 pin: a P2002 on a NON-number constraint propagates as the original error", async () => {
      prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", pricingTier: 1 });
      const err = { code: "P2002", meta: { target: ["estimateId", "productId"] } };
      prisma.estimate.create.mockRejectedValue(err);

      await expect(
        service.create(
          {
            customerId: "cust-1",
            items: [{ description: "Widget", unitPrice: 10, qty: 1 }],
          },
          NO_PRICE_RIGHTS,
        ),
      ).rejects.toBe(err);
    });
  });

  // B70 (bug-test-plan.md T1-T11, T24-T28; cause-ruling.md; rc-b70 findings):
  // send()/decline() do a bare estimate.update with NO status predicate, so a
  // CONVERTED (or voided) estimate can be laundered CONVERTED -> SENT/DECLINED
  // -> ACCEPTED -> convertToInvoice() and mint a second invoice. accept() claims
  // via updateMany with only `{ not: "CONVERTED" }` (voided estimates slip
  // through), and voidEstimate() is read-then-check (TOCTOU): findUnique, an
  // if-check, then a bare update. Literals copied verbatim from HEAD / rc-b70's
  // findings (never invented): <VOID-STATUS> = "DECLINED" (voidEstimate() writes
  // this literal today; there is no separate enum member) — ACCEPT_MSG =
  // "Converted estimates cannot be re-accepted" — VOID_MSG = "Converted
  // estimates cannot be voided" — accept()'s updateMany where key set is
  // `{ id, status }` (no tenant key).
  //
  // Wrong values these tests catch on HEAD today (rt-b70 remediation item 4 —
  // populates the bug's "wrong value" explicitly rather than leaving it as an
  // empty placeholder): send()/decline() resolve a Promise instead of
  // rejecting for a CONVERTED/voided estimate (laundering entry point);
  // voidEstimate() does a bare `estimate.update` after a separate
  // `findUnique` read (TOCTOU, not atomic); accept()'s claim where-clause is
  // `{ not: "CONVERTED" }` instead of `{ notIn: ["CONVERTED", "DECLINED"] }`,
  // so a voided (DECLINED) row still gets claimed; missing-id calls throw a
  // raw Prisma P2025 Error or (for accept()) BadRequestException instead of
  // NotFoundException; the laundering chains mint invoice.create 2x instead
  // of 1x. See tests-report.md's "Verbatim runner output" for the exact
  // received-vs-expected value on every one of these.
  //
  // RESOLVED CONFLICT (flagged by rc-b70 as open during test-authoring; ruled
  // by the F27 lead 2026-09-13 after a fix round resolved it the wrong way —
  // see the service's accept() comment and the "accept() —
  // DECLINED/voided estimates and missing ids" describe block below): because
  // voidEstimate() has no distinct VOID status, <VOID-STATUS> === "DECLINED".
  // T4/T28 require the terminal-status notIn set to contain "DECLINED" (send/
  // decline/voidEstimate all exclude it); T26 requires accept()'s notIn set to
  // NOT contain "DECLINED" so DECLINED -> ACCEPTED keeps working. Both hold:
  // accept() takes a narrower, explicit exclude list (`["CONVERTED"]`) than the
  // other three transitions (`TERMINAL_ESTIMATE_STATUSES`) — the functional
  // limitation this comment anticipated, not a new distinct VOID enum value
  // (out of scope for F27, no schema change). An earlier fix round instead made
  // accept() use the full terminal set and silently edited the accept() tests
  // above to match, which is the wrong direction: it deleted the evidence of a
  // real regression instead of catching it. Do not repeat that — if accept()'s
  // exclusion ever needs to change, that is a separate proposal with its own
  // evidence, never something folded into a B70-shaped diff.
  //
  // Red-gate scope (rt-b70 remediation item 1): the structural RED check
  // requires every un-skipped test declared in this file to fail against
  // today's wrong value. T24/T26/T11 below are non-regression PIN checks that
  // are correctly GREEN on HEAD (and must stay green after fix-b70) — they are
  // `.skip()`-ed with a comment at their declaration so they don't count
  // against the RED audit; re-enable them once fix-b70 lands, as part of its
  // own PIN verification pass. T25 and T28 stay un-skipped and in-scope: both
  // are legitimately RED on HEAD today (see "Open issues" #2 in
  // tests-report.md) even though bug-test-plan.md labels them PIN, because
  // what they assert (updateMany key-set parity across all four mutators, and
  // the TERMINAL_ESTIMATE_STATUSES export) doesn't exist until fix-b70 lands.
  const VOID_MSG = "Converted estimates cannot be voided";
  const VOID_STATUS = "DECLINED";

  // Builds a single stateful in-memory estimate row shared by every mocked
  // prisma call (forTenant() and tenantTransaction()'s `tx` are literally the
  // same jest.fn()s under createMockPrisma — see prisma-mock.ts), so a laundering
  // chain (convert -> send -> accept -> convert) can be driven end-to-end and
  // invoice.create's call count observed. `updateMany` evaluates the same
  // `{ not }` / `{ notIn }` / plain-string status predicates the service (and
  // its eventual claimTransition() helper) issue; `update` writes unconditionally,
  // matching today's bare mutators.
  function createLaunderingHarness(prisma: ReturnType<typeof createMockPrisma>, initial: any) {
    const row: any = { ...initial };
    let invoiceSeq = 0;

    prisma.estimate.findUnique.mockImplementation(() => Promise.resolve({ ...row }));
    prisma.estimate.findFirst.mockImplementation(() => Promise.resolve({ ...row }));
    // send()/accept()/decline()/voidEstimate() all read back through
    // findUniqueOrThrow after a winning claim — wired here too so a harness
    // caller's resolved value reflects the row's real post-claim state.
    prisma.estimate.findUniqueOrThrow.mockImplementation(() => Promise.resolve({ ...row }));

    prisma.estimate.updateMany.mockImplementation((args: any) => {
      const predicate = args?.where?.status;
      let matches: boolean;
      if (predicate && typeof predicate === "object") {
        if ("in" in predicate) matches = predicate.in.includes(row.status);
        else if ("notIn" in predicate) matches = !predicate.notIn.includes(row.status);
        else if ("not" in predicate) matches = row.status !== predicate.not;
        else matches = false;
      } else {
        matches = row.status === predicate;
      }
      if (!matches) return Promise.resolve({ count: 0 });
      for (const [k, v] of Object.entries(args.data) as [string, any][]) {
        row[k] = v && typeof v === "object" && "increment" in v ? row[k] + v.increment : v; // { increment: n }
      }
      return Promise.resolve({ count: 1 });
    });

    prisma.estimate.update.mockImplementation((args: any) => {
      Object.assign(row, args.data);
      return Promise.resolve({ ...row });
    });

    prisma.invoice.create.mockImplementation(() => {
      invoiceSeq += 1;
      return Promise.resolve({ id: `inv-${invoiceSeq}` });
    });

    return row;
  }

  describe("send()", () => {
    it("REG-B70 send() refuses a CONVERTED estimate", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "CONVERTED" });
      prisma.estimate.update.mockResolvedValue({ id: "est-1", status: "SENT" });

      await expect(service.send("est-1")).rejects.toThrow(BadRequestException);
      // F3 (#711 review): the refusal message now names the row's REAL status
      // instead of a hardcoded guess — this row is CONVERTED, so it says so.
      await expect(service.send("est-1")).rejects.toThrow("Converted estimates cannot be re-sent");
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "est-1", status: { in: [...ESTIMATE_MOVES.send] } }),
          data: { status: "SENT" },
        }),
      );
    });

    it("REG-B70 send() refuses a voided estimate", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: VOID_STATUS });
      prisma.estimate.update.mockResolvedValue({ id: "est-1", status: "SENT" });

      await expect(service.send("est-1")).rejects.toThrow(BadRequestException);
      // F3 (#711 review): this row is DECLINED (voided), so the message says so
      // — not the old hardcoded "Converted" regardless of the real status.
      await expect(service.send("est-1")).rejects.toThrow("Declined estimates cannot be re-sent");
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "est-1", status: { in: [...ESTIMATE_MOVES.send] } }),
          data: { status: "SENT" },
        }),
      );
    });

    it("REG-B70 missing id is 404 not 400 — send", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue(null);
      prisma.estimate.update.mockRejectedValue(
        Object.assign(
          new Error(
            "An operation failed because it depends on one or more records that were required but not found.",
          ),
          {
            code: "P2025",
          },
        ),
      );

      await expect(service.send("nope")).rejects.toThrow(NotFoundException);
      await expect(service.send("nope")).rejects.toThrow("Estimate not found");
    });

    // Non-regression only (rt-b70 remediation, red-gate finding #1): this test
    // is GREEN on HEAD today and must stay green after fix-b70 — it is not a
    // repro and does not belong in the structural RED count, which requires
    // every un-skipped test in this file to fail on HEAD. Un-skipped now that
    // fix-b70 has landed: send()'s post-claim read uses findUniqueOrThrow
    // (chosen over findUnique so a row vanishing between the claim and the
    // read surfaces loudly instead of returning undefined) — mocked here
    // alongside the other read methods so this stays agnostic to exactly
    // which one the implementation ends up using.
    it("PIN-B70 send() response shape unchanged", async () => {
      const ROW = { id: "est-1", status: "SENT" };
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findFirst.mockResolvedValue(ROW);
      prisma.estimate.findUnique.mockResolvedValue(ROW);
      prisma.estimate.findUniqueOrThrow.mockResolvedValue(ROW);
      prisma.estimate.update.mockResolvedValue(ROW);

      await expect(service.send("est-1")).resolves.toEqual(ROW);
    });
  });

  describe("decline()", () => {
    it("REG-B70 decline() refuses a CONVERTED estimate", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "CONVERTED" });
      prisma.estimate.update.mockResolvedValue({ id: "est-1", status: "DECLINED" });

      await expect(service.decline("est-1")).rejects.toThrow(BadRequestException);
      // F3 (#711 review): names the real status (CONVERTED here), not a
      // hardcoded compound guess.
      await expect(service.decline("est-1")).rejects.toThrow(
        "Converted estimates cannot be declined",
      );
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            id: "est-1",
            status: { in: [...ESTIMATE_MOVES.decline] },
          }),
          data: { status: "DECLINED" },
        }),
      );
    });

    it("REG-B70 missing id is 404 not 400 — decline", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue(null);
      prisma.estimate.update.mockRejectedValue(
        Object.assign(
          new Error(
            "An operation failed because it depends on one or more records that were required but not found.",
          ),
          {
            code: "P2025",
          },
        ),
      );

      await expect(service.decline("nope")).rejects.toThrow(NotFoundException);
      await expect(service.decline("nope")).rejects.toThrow("Estimate not found");
    });
  });

  describe("accept() — DECLINED/voided estimates and missing ids", () => {
    it("REG-B70 missing id is 404 not 400 — accept", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue(null);

      await expect(service.accept("nope")).rejects.toThrow(NotFoundException);
      await expect(service.accept("nope")).rejects.toThrow("Estimate not found");
    });

    // SA-1263 A1 (W-1335), T6: this was PIN-B70 T26 ("accept() still allows DECLINED->ACCEPTED"), kept because the
    // schema had no VOID value, so a void (stored as DECLINED) could not be told from a decline. #4391 added VOID,
    // and the move was the void-to-invoice path: void, accept, convert minted an invoice from a closed quote. It is
    // closed now. The claim is an allowlist (`in`), so a status nobody listed has no move.
    it("T6 accept() refuses a DECLINED (voided) estimate, naming Declined", async () => {
      const row = createLaunderingHarness(prisma, { id: "est-1", status: VOID_STATUS });

      await expect(service.accept("est-1")).rejects.toThrow(
        "Declined estimates cannot be re-accepted",
      );
      expect(row.status).toBe(VOID_STATUS);
    });

    it("T6 accept() refuses a VOID row too (VOID is absorbing)", async () => {
      const row = createLaunderingHarness(prisma, { id: "est-1", status: "VOID" });

      await expect(service.accept("est-1")).rejects.toThrow("Void estimates cannot be re-accepted");
      expect(row.status).toBe("VOID");
    });
  });

  describe("voidEstimate()", () => {
    it("REG-B70 voidEstimate() claims atomically", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findUnique.mockResolvedValue({ id: "est-1", status: "CONVERTED" });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "CONVERTED" });
      prisma.estimate.update.mockResolvedValue({ id: "est-1", status: VOID_STATUS });

      await expect(service.voidEstimate("est-1")).rejects.toThrow(BadRequestException);
      await expect(service.voidEstimate("est-1")).rejects.toThrow(VOID_MSG);
      expect(prisma.estimate.update).not.toHaveBeenCalled();
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({ data: { status: VOID_STATUS } }),
      );
    });

    // F3 (#711 review): excluding the whole terminal set means a repeat void
    // of an ALREADY-DECLINED row also lands here — before this fix, the
    // refusal message unconditionally claimed "Converted estimates cannot be
    // voided" regardless of the row's real status, which is simply false for
    // this row. It must name what the row actually is.
    it("F3 voidEstimate() refusing an already-DECLINED row names DECLINED, not Converted", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findUnique.mockResolvedValue({ id: "est-1", status: VOID_STATUS });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: VOID_STATUS });

      await expect(service.voidEstimate("est-1")).rejects.toThrow(BadRequestException);
      await expect(service.voidEstimate("est-1")).rejects.toThrow(
        "Declined estimates cannot be voided",
      );
    });

    // PIN-B70 (rc-b70 finding 4): HEAD already returns 404, not 400, for a
    // missing id here — voidEstimate() does `findUnique` -> null ->
    // `NotFoundException("Estimate not found")` before ever reaching an update.
    // This is a PIN, not a REG (bug-test-plan.md T11 / Escalated item 2).
    // Non-regression only (rt-b70 remediation, red-gate finding #1) — same
    // rationale as above: reclassified REG->PIN per rc-b70 finding 4 because
    // HEAD already 404s here, so it is GREEN today and after fix-b70.
    // Un-skipped now that fix-b70 has landed.
    it("PIN-B70 missing id is 404 not 400 — voidEstimate", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findUnique.mockResolvedValue(null);
      prisma.estimate.findFirst.mockResolvedValue(null);

      await expect(service.voidEstimate("nope")).rejects.toThrow(NotFoundException);
      await expect(service.voidEstimate("nope")).rejects.toThrow("Estimate not found");
      expect(prisma.estimate.update).not.toHaveBeenCalled();
    });
  });

  describe("laundering chains — a CONVERTED/voided estimate must never mint a second invoice", () => {
    it("REG-B70 laundered chain A convert->send->accept->convert mints one invoice", async () => {
      createLaunderingHarness(prisma, {
        id: "est-1",
        tenantId: "test-tenant",
        status: "ACCEPTED",
        customerId: "c-1",
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
        notes: null,
        terms: null,
        items: [
          { productId: "prod-1", description: "Widget", qty: 1, unitPrice: 100, subtotal: 100 },
        ],
      });

      let sendRejected = false;
      await service.convertToInvoice("est-1");
      try {
        await service.send("est-1");
      } catch {
        sendRejected = true;
      }
      if (!sendRejected) {
        await service.accept("est-1");
        await service.convertToInvoice("est-1");
      }

      expect(sendRejected).toBe(true);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    it("REG-B70 laundered chain B convert->void->send->accept->convert mints one invoice", async () => {
      const row = createLaunderingHarness(prisma, {
        id: "est-1",
        tenantId: "test-tenant",
        status: "ACCEPTED",
        customerId: "c-1",
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
        notes: null,
        terms: null,
        items: [
          { productId: "prod-1", description: "Widget", qty: 1, unitPrice: 100, subtotal: 100 },
        ],
      });

      await service.convertToInvoice("est-1");
      // Seed the post-void state directly rather than driving an actual
      // voidEstimate() call: HEAD's voidEstimate() already 400s a CONVERTED row
      // (rc-b70 finding 4, see the voidEstimate() describe block above) — that
      // leg is unrelated to and unaffected by this REG, whose target is the
      // `send` step from an estimate that was successfully voided.
      row.status = VOID_STATUS;

      let sendRejected = false;
      try {
        await service.send("est-1");
      } catch {
        sendRejected = true;
      }
      if (!sendRejected) {
        await service.accept("est-1");
        await service.convertToInvoice("est-1");
      }

      expect(sendRejected).toBe(true);
      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });

    // Chains A/B above both short-circuit at the `send()` refusal (asserted via
    // `expect(sendRejected).toBe(true)`), so neither one ever actually calls
    // accept() or exercises accept()'s narrower CONVERTED-only exclusion (Opus
    // refute-first review, 2026-09-13) — this test closes that gap directly:
    // the shortest possible re-accept attempt on an already-CONVERTED estimate,
    // with no send()/void() leg in between.
    it("REG-B70 accept() alone cannot re-open a CONVERTED estimate for a second invoice", async () => {
      createLaunderingHarness(prisma, {
        id: "est-1",
        tenantId: "test-tenant",
        status: "ACCEPTED",
        customerId: "c-1",
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
        notes: null,
        terms: null,
        items: [
          { productId: "prod-1", description: "Widget", qty: 1, unitPrice: 100, subtotal: 100 },
        ],
      });

      await service.convertToInvoice("est-1");

      await expect(service.accept("est-1")).rejects.toThrow(
        "Converted estimates cannot be re-accepted",
      );
      await expect(service.convertToInvoice("est-1")).rejects.toThrow(
        "Only ACCEPTED estimates can be converted",
      );

      expect(prisma.invoice.create).toHaveBeenCalledTimes(1);
    });
  });

  // SA-1263 A1 pins M1-M4: ONE table, read by the api claim and by both clients.
  describe("ESTIMATE_MOVES (SA-1263 A1)", () => {
    // Master's answer for every cell at 0762a57ee4, except the cells SA-1263 names: DECLINED -> ACCEPTED closed and
    // VOID with no moves. The cells below are typed by hand on purpose: a changed cell must fail here.
    const LITERAL: Record<EstimateAction, EstimateStatus[]> = {
      edit: ["DRAFT"],
      send: ["DRAFT", "SENT", "ACCEPTED"],
      accept: ["DRAFT", "SENT", "ACCEPTED"],
      decline: ["DRAFT", "SENT", "ACCEPTED"],
      void: ["DRAFT", "SENT", "ACCEPTED"],
      revert: ["SENT", "ACCEPTED"],
      convert: ["ACCEPTED"],
    };

    it("M1 every (status, action) cell equals the literal table", () => {
      const cells = (read: (a: EstimateAction, st: EstimateStatus) => boolean) =>
        Object.fromEntries(
          ESTIMATE_ACTION_VALUES.map((a) => [
            a,
            ESTIMATE_STATUS_VALUES.filter((st) => read(a, st)),
          ]),
        );
      expect(cells((a, st) => canMoveEstimate(st, a))).toEqual(LITERAL);
      expect(cells((a, st) => ESTIMATE_MOVES[a].includes(st))).toEqual(LITERAL);
    });

    it("M2 the table has a row for every action and lists only real statuses", () => {
      expect(Object.keys(ESTIMATE_MOVES).sort()).toEqual([...ESTIMATE_ACTION_VALUES].sort());
      for (const from of Object.values(ESTIMATE_MOVES)) {
        for (const st of from) expect(ESTIMATE_STATUS_VALUES).toContain(st);
      }
    });

    it("M3 CONVERTED and VOID have no move out, in the table and in every api claim", async () => {
      expect([...TERMINAL_ESTIMATE_STATUSES].sort()).toEqual(["CONVERTED", "VOID"]);
      for (const st of TERMINAL_ESTIMATE_STATUSES) {
        for (const a of ESTIMATE_ACTION_VALUES) expect(canMoveEstimate(st, a)).toBe(false);
        const call: Record<string, (id: string) => Promise<unknown>> = {
          send: (id) => service.send(id),
          accept: (id) => service.accept(id),
          decline: (id) => service.decline(id),
          void: (id) => service.voidEstimate(id),
          revert: (id) => service.revertToDraft(id),
        };
        for (const [name, run] of Object.entries(call)) {
          const row = createLaunderingHarness(prisma, {
            id: "est-1",
            status: st,
            revision: 1,
            items: [],
          });
          await expect(run("est-1")).rejects.toThrow(BadRequestException);
          expect({ name, status: row.status, revision: row.revision }).toEqual({
            name,
            status: st,
            revision: 1,
          });
        }
      }
    });

    it("M1 the api claims agree with the table: each action succeeds from exactly its listed statuses", async () => {
      const call: Record<string, (id: string) => Promise<unknown>> = {
        send: (id) => service.send(id),
        accept: (id) => service.accept(id),
        decline: (id) => service.decline(id),
        void: (id) => service.voidEstimate(id),
        revert: (id) => service.revertToDraft(id),
      };
      const succeeded: Record<string, EstimateStatus[]> = {};
      for (const [name, run] of Object.entries(call)) {
        succeeded[name] = [];
        for (const st of ESTIMATE_STATUS_VALUES) {
          createLaunderingHarness(prisma, { id: "est-1", status: st, revision: 1, items: [] });
          // eslint-disable-next-line no-await-in-loop
          await run("est-1").then(
            () => succeeded[name].push(st),
            () => undefined,
          );
        }
      }
      expect(succeeded).toEqual({
        send: LITERAL.send,
        accept: LITERAL.accept,
        decline: LITERAL.decline,
        void: LITERAL.void,
        revert: LITERAL.revert,
      });
    });

    // Send, revert, send, accept, convert: one invoice, at revision 2 (a re-send never bumps it, the revert does).
    it("M4 send, revert, send, accept, convert gives exactly one invoice, at revision 2", async () => {
      const row = createLaunderingHarness(prisma, {
        id: "est-1",
        tenantId: "test-tenant",
        status: "DRAFT",
        revision: 1,
        customerId: "c-1",
        subtotal: 100,
        taxAmount: 0,
        discount: 0,
        total: 100,
        notes: null,
        terms: null,
        items: [
          { productId: "prod-1", description: "Widget", qty: 1, unitPrice: 100, subtotal: 100 },
        ],
      });

      await service.send("est-1");
      await service.revertToDraft("est-1");
      await service.send("est-1");
      await service.send("est-1"); // a re-send changes nothing
      await service.accept("est-1");
      await service.convertToInvoice("est-1");

      expect({ invoices: prisma.invoice.create.mock.calls.length, revision: row.revision }).toEqual(
        { invoices: 1, revision: 2 },
      );
      expect(row.status).toBe("CONVERTED");
    });

    it("T3 reverting a DECLINED quote refuses naming Declined, and writes no revision", async () => {
      const row = createLaunderingHarness(prisma, { id: "est-1", status: "DECLINED", revision: 1 });
      await expect(service.revertToDraft("est-1")).rejects.toThrow(
        "Declined estimates cannot be moved back to draft",
      );
      expect({ status: row.status, revision: row.revision }).toEqual({
        status: "DECLINED",
        revision: 1,
      });
    });
  });

  describe("where-clause key-set parity and the terminal-status set", () => {
    it("PIN-B70 where-clause key-set parity across accept/send/decline/voidEstimate", async () => {
      const row = { id: "est-1", status: "SENT" };
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findFirst.mockResolvedValue(row);
      prisma.estimate.findUnique.mockResolvedValue(row);
      prisma.estimate.findUniqueOrThrow.mockResolvedValue(row);
      prisma.estimate.update.mockResolvedValue(row);

      await service.accept("est-1").catch(() => undefined);
      await service.send("est-1").catch(() => undefined);
      await service.decline("est-1").catch(() => undefined);
      await service.voidEstimate("est-1").catch(() => undefined);

      const keySets = prisma.estimate.updateMany.mock.calls.map((call: any) =>
        Object.keys(call[0].where).sort(),
      );
      // Today, only accept() claims via updateMany at all — send/decline/
      // voidEstimate go through a bare estimate.update instead, so this array
      // has length 1, not 4.
      expect(keySets.length).toBe(4);
      expect(new Set(keySets.map((k: string[]) => k.join(","))).size).toBe(1);
    });

    it("PIN-B70 exact terminal-status set", () => {
      // TERMINAL_ESTIMATE_STATUSES does not exist on HEAD (it is fix-b70's
      // export) — accessed via the namespace import + `any` cast so a missing
      // export fails this assertion's value check, not the whole file's
      // compilation.
      expect(TERMINAL_ESTIMATE_STATUSES).toEqual(["CONVERTED", "VOID"]);
    });
  });

  // B17 (rc-b17 finding, bug-test-plan.md T12/T13/T29): convertToInvoice()
  // claims the estimate via updateMany({ where: { id, status: "ACCEPTED" },
  // data: { status: "CONVERTED" } }) (the SAME where-key set as rc-b70's
  // finding 2 — { id, status }, no tenant key) and returns the minted invoice,
  // but never writes Estimate.invoiceId even though the column exists
  // (invoiceId @unique, FK onDelete: SetNull). Both REGs below drive the same
  // ACCEPTED-estimate fixture used by the existing convertToInvoice() tests
  // above.
  describe("convertToInvoice() — B17 invoiceId link", () => {
    const ACCEPTED_ESTIMATE = {
      id: "est-1",
      status: "ACCEPTED",
      customerId: "cust-1",
      subtotal: 100,
      taxAmount: 10,
      discount: 0,
      total: 110,
      notes: null,
      terms: null,
      items: [
        {
          description: "Widget",
          productId: "prod-1",
          qty: 2,
          unitPrice: 50,
          subtotal: 100,
        },
      ],
    };

    it("REG-B17 convertToInvoice links the estimate to the minted invoice", async () => {
      // First updateMany call = the ACCEPTED claim; second = the invoiceId link.
      prisma.estimate.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue(ACCEPTED_ESTIMATE);
      prisma.invoice.create.mockResolvedValue({ id: "inv_1", customerId: "cust-1" });

      await service.convertToInvoice("est-1");

      // Red today: HEAD's convertToInvoice() calls tx.estimate.updateMany
      // exactly once (the ACCEPTED claim) and never links invoiceId, so this
      // second call is never made.
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ id: "est-1", status: "CONVERTED" }),
          data: { invoiceId: "inv_1" },
        }),
      );

      const linkCall = prisma.estimate.updateMany.mock.calls.findIndex(
        (call: any) => call[0]?.data?.invoiceId === "inv_1",
      );
      const linkOrder = prisma.estimate.updateMany.mock.invocationCallOrder[linkCall];
      const createOrder = prisma.invoice.create.mock.invocationCallOrder[0];
      expect(linkOrder).toBeGreaterThan(createOrder);
    });

    it("REG-B17 link count mismatch rolls back", async () => {
      // The ACCEPTED claim wins, but the invoiceId link matches zero rows
      // (e.g. a concurrent write raced the same estimate) — convertToInvoice
      // must reject and never resolve with the minted invoice.
      prisma.estimate.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 0 });
      prisma.estimate.findUnique.mockResolvedValue(ACCEPTED_ESTIMATE);
      prisma.invoice.create.mockResolvedValue({ id: "inv_1", customerId: "cust-1" });

      // Red today: HEAD never issues a link updateMany at all (count-0 branch
      // is unreachable) and resolves with the invoice instead of rejecting.
      // A single call is asserted twice (not two separate calls) because the
      // queued mockResolvedValueOnce pair above is consumed by one
      // convertToInvoice() invocation.
      let caught: unknown;
      try {
        await service.convertToInvoice("est-1");
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ConflictException);
      expect((caught as Error)?.message).toBe("Estimate link failed");
    });

    it("PIN-B17 convert still claims via updateMany status ACCEPTED and returns the invoice", async () => {
      prisma.estimate.updateMany
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue(ACCEPTED_ESTIMATE);
      const mintedInvoice = { id: "inv_1", customerId: "cust-1" };
      prisma.invoice.create.mockResolvedValue(mintedInvoice);

      const result = await service.convertToInvoice("est-1");

      // First updateMany call only — the ACCEPTED claim, unaffected by
      // whatever the B17 link write (asserted separately above) looks like.
      expect(prisma.estimate.updateMany.mock.calls[0][0]).toMatchObject({
        where: expect.objectContaining({ status: { in: [...ESTIMATE_MOVES.convert] } }),
        data: { status: "CONVERTED" },
      });
      expect(result).toMatchObject(mintedInvoice);
    });
  });

  // B79 (rc-b79 finding, bug-test-plan.md T15/T16/T31/T32): create() has an
  // issueDate write path today (commit aa47ee9e) but no format validation, so
  // a malformed issueDate ("2026-13-45" -> Invalid Date, "09/01/2026" -> a
  // silently-misparsed valid Date) is written or produces `Invalid Date`
  // instead of a 400. DB-lane round-trip and web-submit coverage live in
  // rt-b79-db / rt-b79-web, not here.
  describe("create() — B79 issueDate", () => {
    const VALID_DTO = {
      customerId: "cust-1",
      items: [{ description: "Widget", unitPrice: 10, qty: 1 }],
    };

    beforeEach(() => {
      prisma.customer.findUnique.mockResolvedValue({ id: "cust-1", pricingTier: 1 });
      prisma.estimate.create.mockResolvedValue({ id: "est-1" });
    });

    it("REG-B79 create() persists issueDate", async () => {
      await service.create({ ...VALID_DTO, issueDate: "2026-09-01" }, NO_PRICE_RIGHTS);

      // Red today for the wrong reason expected by bug-test-plan.md (HEAD's
      // write path already sets this key — see the describe-block comment
      // above) but still verified against a running assertion, not assumed.
      expect(prisma.estimate.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ issueDate: new Date("2026-09-01") }),
        }),
      );
    });

    // Red today: HEAD has no format/NaN check on dto.issueDate, so neither case
    // throws — "2026-13-45" silently becomes `Invalid Date` in the write,
    // "09/01/2026" silently becomes a valid-but-wrong Date. "2026-02-31" is a
    // third bypass class the regex-plus-NaN check alone misses: it matches the
    // YYYY-MM-DD shape and produces a VALID Date via day-of-month rollover
    // (2026-02-31 -> 2026-03-03) rather than NaN — caught only by round-tripping
    // the parsed Date back through toISOString and comparing to the input.
    // Split one test per malformed value (rather than looping in a single "it")
    // so a failure names the exact offending issueDate in the test title, not
    // just "REG-B79 create() rejects a malformed issueDate".
    it.each(["2026-13-45", "09/01/2026", "2026-02-31"])(
      "REG-B79 create() rejects a malformed issueDate (%s)",
      async (issueDate) => {
        await expect(service.create({ ...VALID_DTO, issueDate }, NO_PRICE_RIGHTS)).rejects.toThrow(
          BadRequestException,
        );
        await expect(service.create({ ...VALID_DTO, issueDate }, NO_PRICE_RIGHTS)).rejects.toThrow(
          "issueDate must be YYYY-MM-DD",
        );
        expect(prisma.estimate.create).not.toHaveBeenCalled();
      },
    );

    it("PIN-B79 create() without issueDate leaves it unset", async () => {
      await service.create({ ...VALID_DTO }, NO_PRICE_RIGHTS);

      const data = prisma.estimate.create.mock.calls[0][0].data;
      expect(data.issueDate).toBeUndefined();
    });

    it("PIN-B79 expiresAt still parsed as before", async () => {
      await service.create({ ...VALID_DTO, expiresAt: "2026-04-01" }, NO_PRICE_RIGHTS);

      const data = prisma.estimate.create.mock.calls[0][0].data;
      expect(data.expiresAt.toISOString()).toBe("2026-04-01T00:00:00.000Z");
    });
  });

  // B645: a boxed estimate line survives create() with `boxes`/`pieces` stored but
  // NOT the `unitsPerBox` factor that was actually used to compute its subtotal —
  // the factor is read off the live product, spent on computeLineSubtotal, and then
  // discarded. convertToInvoice() then drops `boxes`/`pieces`/`unitsPerBox`
  // entirely when building the invoice line. Downstream, every invoice re-price
  // (edit form, PDF, applyPriceAdjustment) gates its box-split proration on
  // `li.boxes != null` (invoices.service.ts) — with `boxes: null` the line is
  // treated as a plain per-unit line and a re-save recomputes
  // `qty(total pieces) * unitPrice(the box price)`, overcharging by unitsPerBox
  // (a 12x inflation on a 12-pack). Fix has two parts: create() must snapshot the
  // factor it already computed (hardening — protects a FUTURE repack from
  // silently changing what an OLD estimate means), and convertToInvoice() must
  // copy boxes/pieces/unitsPerBox onto the new InvoiceItem (the actual fix — this
  // alone is retroactive: boxes/pieces are already stored on every existing
  // estimate line today, so it heals already-converted-nothing-yet and
  // not-yet-converted historical estimates the moment it ships, no backfill
  // needed).
  describe("B645: boxed estimate lines survive create() and convertToInvoice() as box-split", () => {
    it("REG-B645 create() persists unitsPerBox (the factor it already used for the line's subtotal), not just boxes/pieces", async () => {
      prisma.customer.findUnique.mockResolvedValue({ id: "cust-645", pricingTier: 1 });
      prisma.product.findMany.mockResolvedValue([
        { id: "prod-645", unitsPerBox: 12, pricePerUnit: 10, tier1: 10 },
      ]);
      prisma.estimate.create.mockResolvedValue({ id: "est-645" });

      await service.create(
        {
          customerId: "cust-645",
          items: [{ productId: "prod-645", boxes: 1, unitPrice: 10 }],
        },
        NO_PRICE_RIGHTS,
      );

      const createdItem = prisma.estimate.create.mock.calls[0][0].data.items.create[0];
      expect(createdItem.boxes).toBe(1);
      // Red today: HEAD's itemsData object never includes `unitsPerBox` even
      // though it was read off the product and used for this very line's
      // qty/subtotal computation a few lines earlier in create().
      expect(createdItem.unitsPerBox).toBe(12);
    });

    it("REG-B645 convertToInvoice() copies boxes/pieces/unitsPerBox onto the new InvoiceItem so it stays box-split, not a 12x re-price on save", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-645",
        status: "ACCEPTED",
        customerId: "cust-645",
        // 12 boxes @ $120/box = $1,440 — the exact repro shape from the live bug report (a
        // dropped box-split re-prices this as qty(144) x unitPrice, 12x too high or too low
        // depending which figure survives).
        subtotal: 1440,
        taxAmount: 0,
        discount: 0,
        total: 1440,
        notes: null,
        terms: null,
        items: [
          {
            description: "Widget (case of 12)",
            productId: "prod-645",
            qty: 144,
            // Box-split lines price by the BOX: 12 boxes @ $120/box = $1,440. (A $10 figure here
            // was internally inconsistent with the fixture's own subtotal/box math — a per-unit
            // price would need qty(144) x $10 = $1,440, but computeLineSubtotal prices a box-split
            // line off boxes x unitPrice, not qty x unitPrice.)
            unitPrice: 120,
            subtotal: 1440,
            boxes: 12,
            pieces: 0,
            unitsPerBox: 12,
          },
        ],
      });
      // echoInvoice (not a naive spread): the ledger-write below reads created.items as an
      // ARRAY of created rows (Prisma's real nested-create return shape), not the {create:[...]}
      // write-args shape a bare `...args.data` spread would leave it as.
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-645", args)),
      );

      await service.convertToInvoice("est-645");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      // Red today: HEAD's convertToInvoice() maps only
      // {description, productId, qty, unitPrice, discount, taxRate, subtotal,
      // msrp, tenantId} — boxes/pieces/unitsPerBox are silently dropped, so
      // createdLine.boxes is `undefined` here, invoices.service.ts's
      // `isBoxSplit = li.boxes != null` reads it as a plain line, and the very
      // next re-save recomputes subtotal as qty(144) * unitPrice(10) = $1,440 —
      // which already LOOKS right until the box-split path is what's meant to
      // gate it; the real live-tenant repro is a case-of-12 unitPrice PER BOX
      // ($120/box, $10/unit priced as $120 unitPrice with qty=12 boxes), which
      // this same missing gate turns into a 12x inflation. Pinning the exact
      // field carry-through here is the fix regardless of which qty convention
      // a given line uses, since it's what makes `isBoxSplit` true again.
      expect(createdLine.boxes).toBe(12);
      expect(createdLine.pieces).toBe(0);
      expect(createdLine.unitsPerBox).toBe(12);
      expect(createdLine.subtotal).toBe(1440);
    });

    it("REG-B645 convertToInvoice() recovers a pre-fix estimate line's pack from its OWN boxes/pieces/qty split, never the live product (boxes 6, qty 72 -> unitsPerBox 12)", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-645-old",
        status: "ACCEPTED",
        customerId: "cust-645",
        subtotal: 600,
        taxAmount: 0,
        discount: 0,
        total: 600,
        notes: null,
        terms: null,
        items: [
          {
            description: "Widget (pre-A0 row)",
            productId: "prod-645",
            // A real estimate line always stores qty = boxes * pack + pieces —
            // 6 boxes with no loose pieces means qty is 72 (pack 12), never 5.
            // unitsPerBox is null because this row predates the create()
            // snapshot this fix added; the pack is still recoverable from the
            // line's own split, (72 - 0) / 6 = 12. Box-split lines price by the
            // BOX: 6 boxes @ $100/box = $600 (was an inconsistent 500).
            qty: 72,
            unitPrice: 100,
            subtotal: 600,
            boxes: 6,
            pieces: 0,
            unitsPerBox: null,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-645-old", args)),
      );

      await service.convertToInvoice("est-645-old");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      expect(createdLine.boxes).toBe(6);
      expect(createdLine.pieces).toBe(0);
      // Red without the derivation: HEAD's convertToInvoice() (pre this commit)
      // only ever carries `i.unitsPerBox ?? null` through, so this line's null
      // unitsPerBox would pass through unchanged instead of being derived.
      expect(createdLine.unitsPerBox).toBe(12);
    });

    it("REG-B645 convertToInvoice() carries unitsPerBox null unchanged when a pre-fix line's own split can't recover a pack (no boxes)", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-645-old-unboxed",
        status: "ACCEPTED",
        customerId: "cust-645",
        subtotal: 50,
        taxAmount: 0,
        discount: 0,
        total: 50,
        notes: null,
        terms: null,
        items: [
          {
            description: "Loose widget (never boxed)",
            productId: "prod-645",
            qty: 10,
            unitPrice: 5,
            subtotal: 50,
            // boxes: 0 — packFromOwnSplit has nothing to divide by, so there is
            // no pack to recover; this must stay null, not become 0 or guess.
            boxes: 0,
            pieces: 0,
            unitsPerBox: null,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-645-old-unboxed", args)),
      );

      await service.convertToInvoice("est-645-old-unboxed");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      // A 0/0 "split" is NO split (B659 review finding 6): boxes:0, pieces:0 never counts as
      // hasSplit, so this line converts as a plain qty line — boxes stays null, not 0.
      expect(createdLine.boxes).toBeNull();
      expect(createdLine.unitsPerBox).toBeNull();
    });

    it("REG-B645 a converted boxed line's subsequent re-price stays at $240 (6 boxes @ $40/box), never the 12x piece-basis figure of $2,880", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      prisma.estimate.findUnique.mockResolvedValue({
        id: "est-645-box-price",
        status: "ACCEPTED",
        customerId: "cust-645",
        // unitPrice here is the BOX price ($40/box), per computeLineSubtotal's own
        // contract (packages/pricing/src/pricing.ts: "unitPrice is the BOX price.
        // One box = unitPrice; loose pieces are prorated"). 6 boxes * $40 = $240.
        // `qty` is the total PIECE count (6 boxes * unitsPerBox 12 = 72) — the
        // convention every other B645 fixture in this file also uses. This is the
        // shape that actually exercises the 12x failure mode: unlike the
        // per-unit-priced fixtures above (where unitPrice * qty happens to equal
        // the box-split subtotal too), a per-BOX unitPrice run through the
        // piece-basis fallback (`unitPrice * qty`) inflates by exactly
        // unitsPerBox — the live-tenant repro from the commit message
        // ($1,440 -> $17,280 there; $240 -> $2,880 here).
        subtotal: 240,
        taxAmount: 0,
        discount: 0,
        total: 240,
        notes: null,
        terms: null,
        items: [
          {
            description: "Case of widgets (6 boxes @ $40/box)",
            productId: "prod-645-box",
            qty: 72,
            unitPrice: 40,
            subtotal: 240,
            boxes: 6,
            pieces: 0,
            unitsPerBox: 12,
          },
        ],
      });
      prisma.invoice.create.mockImplementation((args: any) =>
        Promise.resolve(echoInvoice("inv-645-box-price", args)),
      );

      await service.convertToInvoice("est-645-box-price");

      const createdLine = prisma.invoice.create.mock.calls[0][0].data.items.create[0];
      expect(createdLine.boxes).toBe(6);
      expect(createdLine.pieces).toBe(0);
      expect(createdLine.unitsPerBox).toBe(12);
      expect(createdLine.subtotal).toBe(240);

      // The actual "subsequent re-price/edit" proof: feed the CREATED invoice
      // line's own fields through computeLineSubtotal — the single money function
      // every re-price path (invoices.service.ts's buildInvoiceItemData legacy
      // branch, a DRAFT line edit, estimates' own create()) is required to route
      // through per CLAUDE.md's money discipline. With boxes/pieces/unitsPerBox
      // carried through by the fix, it reproduces the agreed $240 exactly.
      expect(
        computeLineSubtotal({
          unitPrice: createdLine.unitPrice,
          qty: createdLine.qty,
          boxes: createdLine.boxes,
          pieces: createdLine.pieces,
          unitsPerBox: createdLine.unitsPerBox,
        }),
      ).toBe(240);

      // Pins the regression this guards against: the SAME unitPrice/qty, run
      // through computeLineSubtotal with boxes/pieces/unitsPerBox dropped to null
      // (what HEAD's convertToInvoice() produced before the fix), falls back to
      // the piece-basis formula and inflates by exactly unitsPerBox — $2,880, not
      // $240. This is the 12x the live tenant hit.
      expect(
        computeLineSubtotal({
          unitPrice: createdLine.unitPrice,
          qty: createdLine.qty,
          boxes: null,
          pieces: null,
          unitsPerBox: null,
        }),
      ).toBe(2880);
    });
  });

  // W-2474: the status move of an estimate that was just emailed.
  describe("claimEmailSend() — the guarded claim after a delivered email", () => {
    const OPENED = "2026-12-01T10:00:00.000Z";

    it.each([undefined, null, "", "not-a-date"])(
      "throws before any write when the expected date is %p",
      async (bad) => {
        await expect(service.claimEmailSend("est-1", bad as any)).rejects.toThrow(
          BadRequestException,
        );
        expect(prisma.estimate.updateMany).not.toHaveBeenCalled();
      },
    );

    it("claims from DRAFT or SENT only, and only at the date the email was rendered from", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 1 });
      await expect(service.claimEmailSend("est-1", OPENED)).resolves.toEqual({ claimed: true });
      expect(prisma.estimate.updateMany).toHaveBeenCalledWith({
        where: { id: "est-1", status: { in: ["DRAFT", "SENT"] }, updatedAt: new Date(OPENED) },
        data: { status: "SENT" },
      });
    });

    it("a miss reports the row's status and never throws", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "ACCEPTED" });
      await expect(service.claimEmailSend("est-1", OPENED)).resolves.toEqual({
        claimed: false,
        status: "ACCEPTED",
      });
    });

    it("a miss on a row that is gone reports no status", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue(null);
      await expect(service.claimEmailSend("est-1", OPENED)).resolves.toEqual({
        claimed: false,
        status: null,
      });
    });

    it("the plain send keeps its refusal and its where key set", async () => {
      prisma.estimate.updateMany.mockResolvedValue({ count: 0 });
      prisma.estimate.findFirst.mockResolvedValue({ id: "est-1", status: "CONVERTED" });
      await expect(service.send("est-1")).rejects.toThrow("Converted estimates cannot be re-sent");
      const where = prisma.estimate.updateMany.mock.calls[0][0].where;
      expect(Object.keys(where).sort()).toEqual(["id", "status"]);
    });
  });
});
