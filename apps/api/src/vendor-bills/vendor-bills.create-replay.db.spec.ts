/**
 * W-3004: POST /vendor-bills and POST /bookkeeping/expenses sent twice with one Idempotency-Key, against real
 * Postgres. Collected only by `jest.db.config.js`; run with `npm run local:test:db`.
 */
import { BookkeepingController } from "../bookkeeping/bookkeeping.controller";
import { BookkeepingService } from "../bookkeeping/bookkeeping.service";
import { IdempotencyService } from "../common/idempotency.service";
import { describeDb } from "../common/testing/db-spec";
import { DuplicateMatchService } from "../import/duplicate-match.service";
import { lineFingerprint } from "./invoice-scan.fingerprint";
import { VendorBillsController } from "./vendor-bills.controller";
import {
  setupBillUnitRig,
  type BillUnitWorld,
  type CreateWidget,
} from "./testing/bill-unit-db-rig";

const WIDGET: CreateWidget = (prisma, name, tenantId) =>
  prisma.product.create({
    data: { name, tenantId, unit: "ea", pricePerUnit: 10, currentStock: 0 },
  });

const code = (p: Promise<unknown>) =>
  p.then(
    () => "saved",
    (e: any) => e.getResponse?.().code ?? e.message,
  );

describeDb("W-3004 a lost answer on a bill or expense create — real Postgres", () => {
  let rig: Awaited<ReturnType<typeof setupBillUnitRig>>;
  let matcher: DuplicateMatchService;
  let bills: VendorBillsController;
  let books: BookkeepingService;
  let expenses: BookkeepingController;
  const tenants: string[] = [];
  let n = 0;

  beforeAll(async () => {
    rig = await setupBillUnitRig(WIDGET);
    // The rig mocks the matcher and has no key store; both are real here.
    matcher = new DuplicateMatchService(rig.prisma);
    const idempotency = new IdempotencyService();
    Object.assign(rig.bills as any, { duplicateMatch: matcher, idempotency });
    bills = new VendorBillsController(rig.bills);
    const none = {} as any;
    books = new BookkeepingService(rig.prisma, none, none, rig.bills, none, none, idempotency);
    expenses = new BookkeepingController(books);
  });
  afterAll(async () => {
    const where = { tenantId: { in: tenants } };
    await rig.prisma.invoiceScan.deleteMany({ where });
    await rig.prisma.expense.deleteMany({ where });
    await rig.prisma.expenseCategory.deleteMany({ where });
    const pos = await rig.prisma.purchaseOrder.findMany({ where, select: { id: true } });
    await rig.prisma.purchaseOrderItem.deleteMany({
      where: { poId: { in: pos.map((p) => p.id) } },
    });
    await rig.prisma.vendorBill.updateMany({ where, data: { purchaseOrderId: null } });
    await rig.prisma.purchaseOrder.deleteMany({ where });
    await rig.cleanup();
  });

  const world = async (label: string) => {
    const w = await rig.seedWorld(`r${(n += 1)}-${label}`);
    tenants.push(w.tenantId);
    return w;
  };
  const counts = async ({ tenantId }: BillUnitWorld) => {
    const where = { tenantId };
    return {
      bills: await rig.prisma.vendorBill.count({ where }),
      purchaseOrders: await rig.prisma.purchaseOrder.count({ where }),
      stockMovements: await rig.prisma.stockMovement.count({ where }),
      expenses: await rig.prisma.expense.count({ where }),
    };
  };
  const ONE_BILL = { bills: 1, purchaseOrders: 0, stockMovements: 0, expenses: 0 };

  const billBody = (w: BillUnitWorld, extra: Record<string, unknown> = {}) => ({
    supplierId: w.supplierId,
    billDate: "2026-01-15",
    items: [rig.line(w)],
    ...extra,
  });
  const post = (w: BillUnitWorld, body: object, key?: string) =>
    rig.inTenant(w, () => bills.create(body as any, { id: w.userId }, key) as Promise<any>);

  it("(a) no supplier invoice number: the second send returns the first bill", async () => {
    const w = await world("a");
    const first = await post(w, billBody(w), "a");
    const second = await post(w, billBody(w), "a");
    expect(await counts(w)).toEqual(ONE_BILL);
    expect(second).toMatchObject({ id: first.id, billNumber: first.billNumber, replayed: true });
    expect(second.items).toHaveLength(1);
    // The scan window reads it to decide whether a replayed bill still needs receiving.
    expect([first.receivedDate, second.receivedDate]).toEqual([null, null]);
    expect(first.replayed).toBeUndefined();
  });

  it("(b) with createPurchaseOrder: one bill, one PO", async () => {
    const w = await world("b");
    const body = billBody(w, { createPurchaseOrder: true });
    const first = await post(w, body, "b");
    const second = await post(w, body, "b");
    expect(await counts(w)).toEqual({ ...ONE_BILL, purchaseOrders: 1 });
    expect(second.purchaseOrder.id).toBe(first.purchaseOrder.id);
  });

  it("(c) without a key, today's duplicate check still answers", async () => {
    const w = await world("c");
    const body = billBody(w, { supplierInvoiceNumber: "INV-1" });
    await post(w, body);
    expect(await code(post(w, body))).toBe("DUPLICATE_VENDOR_BILL");
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it("without a key and without a number, two sends save two bills as before", async () => {
    const w = await world("nokey");
    await post(w, billBody(w));
    await post(w, billBody(w));
    expect((await counts(w)).bills).toBe(2);
  });

  it("with a number or a scan, the replay answers before the duplicate check and scan claim", async () => {
    const w = await world("scan");
    const scan = await rig.prisma.invoiceScan.create({
      data: { tenantId: w.tenantId, fileHash: `h-${w.tenantId}`, extractedPayload: {} },
    });
    const body = billBody(w, { supplierInvoiceNumber: "INV-2", scanId: scan.id });
    const first = await post(w, body, "scan");
    expect((await post(w, body, "scan")).id).toBe(first.id);
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it.each([
    ["plain", {}],
    ["po", { createPurchaseOrder: true }],
    ["number", { supplierInvoiceNumber: "INV-3" }],
  ])("two at the same time with one key (%s): one bill, both get it", async (label, extra) => {
    const w = await world(`race-${label}`);
    const body = billBody(w, extra);
    const [x, y] = await Promise.all([post(w, body, label), post(w, body, label)]);
    expect(x.id).toBe(y.id);
    expect([x, y].filter((r) => r.replayed)).toHaveLength(1);
    expect(await counts(w)).toEqual({ ...ONE_BILL, purchaseOrders: label === "po" ? 1 : 0 });
  });

  /** Runs `between` after the second send has passed the replay check, just before its duplicate check. */
  const duringDuplicateCheck = (between: () => Promise<unknown>) => {
    const real = matcher.findVendorBillDuplicate.bind(matcher);
    jest.spyOn(matcher, "findVendorBillDuplicate").mockImplementationOnce(async (p) => {
      await between();
      return real(p);
    });
  };

  it("a twin saved during the duplicate check is returned, not refused", async () => {
    const w = await world("twin");
    const body = billBody(w, { supplierInvoiceNumber: "INV-4" });
    let first: any;
    duringDuplicateCheck(async () => (first = await post(w, body, "twin")));
    const second = await post(w, body, "twin");
    expect(second).toMatchObject({ id: first.id, replayed: true });
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it("another bill with the same supplier number is still DUPLICATE_VENDOR_BILL", async () => {
    const w = await world("other");
    const body = billBody(w, { supplierInvoiceNumber: "INV-5" });
    duringDuplicateCheck(() => post(w, body, "someone-else"));
    expect(await code(post(w, body, "mine"))).toBe("DUPLICATE_VENDOR_BILL");
    expect(await code(post(w, body, "mine-again"))).toBe("DUPLICATE_VENDOR_BILL");
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it("the same key with changed lines is 409 naming the saved bill; nothing is written", async () => {
    const w = await world("changed");
    const first = await post(w, billBody(w), "c1");
    const err: any = await post(w, billBody(w, { items: [rig.line(w, { qty: 3 })] }), "c1").catch(
      (e) => e,
    );
    expect(err.getStatus()).toBe(409);
    expect(err.getResponse()).toMatchObject({
      code: "VENDOR_BILL_KEY_CONFLICT",
      savedBillId: first.id,
    });
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it.each(["voided", "deleted"])("a replay of a %s bill is 410", async (how) => {
    const w = await world(how);
    const first = await post(w, billBody(w), how);
    await rig.inTenant(w, async () => {
      if (how === "voided") await rig.bills.voidBill(first.id, w.userId);
      else await rig.bills.delete(first.id, w.userId);
    });
    const err: any = await post(w, billBody(w), how).catch((e) => e);
    expect(err.getStatus()).toBe(410);
    expect(err.getResponse().code).toBe("VENDOR_BILL_REPLAY_TARGET_REMOVED");
    expect((await counts(w)).bills).toBe(how === "voided" ? 1 : 0);
  });

  it.each(["voided", "deleted"])(
    "a CHANGED body after the bill was %s is 410, and a new key saves",
    async (how) => {
      const w = await world(`changed-${how}`);
      const first = await post(w, billBody(w), "g1");
      await rig.inTenant(w, async () => {
        if (how === "voided") await rig.bills.voidBill(first.id, w.userId);
        else await rig.bills.delete(first.id, w.userId);
      });
      const changed = billBody(w, { items: [rig.line(w, { qty: 3 })] });
      expect(await code(post(w, changed, "g1"))).toBe("VENDOR_BILL_REPLAY_TARGET_REMOVED");
      expect((await post(w, changed, "g2")).id).not.toBe(first.id);
    },
  );

  it("two different bills at once under one key: one saves, the other is 409", async () => {
    const w = await world("race-changed");
    const got = await Promise.all([
      code(post(w, billBody(w), "rc")),
      code(post(w, billBody(w, { items: [rig.line(w, { qty: 3 })] }), "rc")),
    ]);
    expect(got.sort()).toEqual(["VENDOR_BILL_KEY_CONFLICT", "saved"]);
    expect(await counts(w)).toEqual(ONE_BILL);
  });

  it("a second bill from one stored scan saves only without the scan, which stays with the first", async () => {
    const w = await world("scan-second");
    const scan = await rig.prisma.invoiceScan.create({
      data: { tenantId: w.tenantId, fileHash: `h-${w.tenantId}`, extractedPayload: {} },
    });
    const first = await post(w, billBody(w, { scanId: scan.id }), "s1");
    const again = billBody(w, { allowDuplicate: true });
    expect(await code(post(w, { ...again, scanId: scan.id }, "s2"))).toBe("SCAN_ALREADY_POSTED");
    expect((await post(w, again, "s3")).id).not.toBe(first.id);
    expect((await counts(w)).bills).toBe(2);
    const kept = await rig.prisma.invoiceScan.findUniqueOrThrow({ where: { id: scan.id } });
    expect(kept.vendorBillId).toBe(first.id);
  });

  describe("W-3053 a filled price: same-lines check at the cost it replaced, and as sent on one day", () => {
    let scans = 0;
    /** A bill of 01-15 made from a scan of 3 x 10.00, with the scan's own fingerprint. */
    const scanned = async (w: BillUnitWorld, extra: Record<string, unknown> = {}) => {
      const tax = Number(extra.taxAmount ?? 0);
      const scan = await rig.prisma.invoiceScan.create({
        data: {
          tenantId: w.tenantId,
          supplierId: (extra.supplierId as string) ?? w.supplierId,
          fileHash: `h${(scans += 1)}-${w.tenantId}`,
          extractedPayload: {},
          lineFingerprint: lineFingerprint([{ qty: 3, unitCost: 10 }], 30 + tax),
        },
      });
      const items = [rig.line(w, { qty: 3, unitCost: 10 })];
      // Two scans of one weekly order are two real deliveries: the second was let through by a person.
      return post(w, billBody(w, { items, scanId: scan.id, allowDuplicate: true, ...extra }));
    };
    const sent = (w: BillUnitWorld, line: object, extra = {}) =>
      billBody(w, { billDate: "2026-02-15", items: [rig.line(w, { qty: 3, ...line })], ...extra });
    const refusal = (p: Promise<unknown>) => p.then(String, (e: any) => e.getResponse());
    const open = (w: BillUnitWorld, id: string) =>
      rig.inTenant(w, () => rig.bills.findOne(id) as Promise<any>);
    const named = (bill: any) => ({
      id: bill.id,
      billNumber: bill.billNumber,
      billDate: new Date(bill.billDate),
      totalOwed: Number(bill.totalOwed),
    });
    const SAME = { billDate: "2026-01-15" };
    const FILL = { unitCost: 10, fillCost: 9.5 };

    it.each<[string, object, object, Record<string, unknown>, boolean]>([
      ["A1 10.00 over 9.50, same day", FILL, SAME, {}, false],
      ["A6b 10.00 over 10.00, other day", { unitCost: 10, fillCost: 10 }, {}, {}, false],
      ["A5 12.00 over 10.00, same day", { unitCost: 12, fillCost: 10 }, SAME, {}, true],
      ["A6 10.00 typed, other day", { unitCost: 10 }, {}, {}, false],
      ["A10 with tax 2.00 on both", FILL, { ...SAME, taxAmount: 2 }, { taxAmount: 2 }, false],
      [
        "A10b 12.00 over 10.00 with tax, same day",
        { unitCost: 12, fillCost: 10 },
        { ...SAME, taxAmount: 2 },
        { taxAmount: 2 },
        true,
      ],
    ])("%s: asks", async (label, line, extra, earlier, costsDiffer) => {
      const w = await world(`ask-${label.split(" ")[0]}`.toLowerCase());
      const first = await scanned(w, earlier);
      const said = await refusal(post(w, sent(w, line, extra), "f"));
      expect(said).toMatchObject({
        code: "DUPLICATE_VENDOR_BILL",
        duplicate: { matchedBy: costsDiffer ? "quantities" : "lines", billId: first.id },
      });
      expect((said as any).message).toContain(
        `An invoice with ${costsDiffer ? "the same quantities" : "identical quantities and unit costs"} `,
      );
      expect(JSON.stringify(said)).not.toContain("fillCost");
      expect((await counts(w)).bills).toBe(1);
    });

    it("A2, A3 the same on another day: saves and names the earlier bill, twice with one key", async () => {
      const w = await world("a2");
      const earlier = await scanned(w);
      const bill = await post(w, sent(w, FILL), "f");
      expect([Number(bill.totalOwed), bill.status]).toEqual([30, "DRAFT"]);
      expect(bill.looksLike).toEqual(named(earlier)); // exactly these four keys
      const again = await post(w, sent(w, FILL), "f");
      expect(again).toMatchObject({ id: bill.id, replayed: true, looksLike: named(earlier) });
      expect(JSON.stringify([bill, again, await open(w, bill.id)])).not.toMatch(/fillCost|9\.5/);
      expect((await counts(w)).bills).toBe(2);
      const audit = await rig.prisma.auditLog.findMany({ where: { tenantId: w.tenantId } });
      expect(JSON.stringify(audit)).not.toMatch(/fillCost|9\.5/);
    });

    it.each([0, 2])(
      "A5 12.00 over 10.00 on another day, tax %d: saves and names the earlier bill, twice with one key",
      async (taxAmount) => {
        const w = await world(`a5-${taxAmount}`);
        const earlier = await scanned(w, { taxAmount });
        const body = sent(w, { unitCost: 12, fillCost: 10 }, { taxAmount });
        const named5 = { ...named(earlier), costsDiffer: true };
        const bill = await post(w, body, "f");
        expect([Number(bill.totalOwed), bill.status]).toEqual([36 + taxAmount, "DRAFT"]);
        expect(bill.looksLike).toEqual(named5);
        const again = await post(w, body, "f");
        expect(again).toMatchObject({ id: bill.id, replayed: true, looksLike: named5 });
        expect((await counts(w)).bills).toBe(2);
        // The replaced cost is never stored, so the page of the draft can't know of it.
        expect(await open(w, bill.id)).not.toHaveProperty("looksLike");
      },
    );

    it("the scanned bill was corrected after its scan: the note gives the amount it has now", async () => {
      const w = await world("fixed");
      const earlier = await scanned(w);
      const items = [rig.line(w, { qty: 3, unitCost: 11 })];
      await rig.inTenant(w, () => rig.bills.update(earlier.id, { items }, w.userId));
      const bill = await post(w, sent(w, FILL), "f");
      expect([Number(bill.totalOwed), Number(bill.looksLike.totalOwed)]).toEqual([30, 33]);
    });

    it.each([
      ["Lemon by hand", "p", "other", false],
      ["Cola by hand", "p", "p", true],
      ["no product by hand", "p", null, true],
      ["no product on the scanned bill", null, "p", true],
    ])("Cola scanned, %s", async (label, theirs, ours, note) => {
      const w = await world(`goods-${label.replace(/ /g, "-")}`.toLowerCase());
      const lemon = await WIDGET(rig.prisma, "Acme Lemon", w.tenantId);
      const of = (who: string | null) =>
        who === "other" ? { productId: lemon.id } : who ? {} : { productId: undefined };
      const line = { qty: 3, unitCost: 10 };
      await scanned(w, { items: [rig.line(w, { ...line, ...of(theirs) })] });
      const bill = await post(w, sent(w, { ...FILL, ...of(ours) }), "f");
      expect(Number(bill.totalOwed)).toBe(30);
      expect("looksLike" in bill).toBe(note);
      expect("looksLike" in (await open(w, bill.id))).toBe(note);
    });

    it("the newest scanned bill has other products: the older one that fits is named", async () => {
      const w = await world("goods-older");
      const earlier = await scanned(w);
      const lemon = await WIDGET(rig.prisma, "Acme Lemon", w.tenantId);
      await scanned(w, { items: [rig.line(w, { qty: 3, unitCost: 10, productId: lemon.id })] });
      const bill = await post(w, sent(w, FILL), "f");
      expect(bill.looksLike).toEqual(named(earlier));
    });

    it("the same invoice number from another supplier, and the same total on other lines: no note", async () => {
      const w = await world("other");
      const other = await rig.prisma.supplier.create({
        data: { name: "Acme Other", tenantId: w.tenantId },
      });
      await scanned(w, { supplierId: other.id, supplierInvoiceNumber: "INV-1001" });
      const a = await post(w, sent(w, FILL, { supplierInvoiceNumber: "INV-1001" }), "a");
      await scanned(w);
      const b = await post(w, sent(w, { qty: 2, unitCost: 15, fillCost: 14 }), "b");
      for (const bill of [a, b]) {
        expect([Number(bill.totalOwed), bill.status]).toEqual([30, "DRAFT"]);
        expect(bill).not.toHaveProperty("looksLike");
      }
      expect(await open(w, b.id)).not.toHaveProperty("looksLike");
    });

    it("A4 answer lost, then another quantity: key conflict, and the saved bill names the earlier", async () => {
      const w = await world("a4");
      const earlier = await scanned(w);
      const bill = await post(w, sent(w, FILL), "f");
      expect(await refusal(post(w, sent(w, { ...FILL, qty: 2 }), "f"))).toMatchObject({
        code: "VENDOR_BILL_KEY_CONFLICT",
        savedBillId: bill.id,
      });
      expect((await open(w, bill.id)).looksLike).toEqual(named(earlier));
      // The scanned bill itself is the paper: it names nothing.
      expect(await open(w, earlier.id)).not.toHaveProperty("looksLike");
    });

    it("A7 two scans, 01-15 and 01-22: names the one of its own day", async () => {
      const w = await world("a7");
      const first = await scanned(w);
      await scanned(w, { billDate: "2026-01-22" });
      expect(await refusal(post(w, sent(w, FILL, SAME)))).toMatchObject({
        duplicate: { billId: first.id },
      });
      expect((await counts(w)).bills).toBe(2);
    });

    it("A7 the newer scan of that day is void: the older one is still found", async () => {
      const w = await world("a7v");
      const first = await scanned(w);
      const newer = await scanned(w);
      await rig.inTenant(w, () => rig.bills.voidBill(newer.id, w.userId));
      expect(await refusal(post(w, sent(w, FILL, SAME)))).toMatchObject({
        duplicate: { billId: first.id },
      });
    });

    it.each(["create anyway", "void", "another supplier"])(
      "A8, A9 %s: saves, says nothing",
      async (how) => {
        const w = await world(`quiet-${how.slice(0, 4).trim()}`);
        const other = await rig.prisma.supplier.create({
          data: { name: "Acme Other", tenantId: w.tenantId },
        });
        const earlier = await scanned(
          w,
          how === "another supplier" ? { supplierId: other.id } : {},
        );
        if (how === "void") await rig.inTenant(w, () => rig.bills.voidBill(earlier.id, w.userId));
        const extra = { ...SAME, ...(how === "create anyway" ? { allowDuplicate: true } : {}) };
        for (let n = 0; n < 2; n++) {
          const bill = await post(w, sent(w, FILL, extra), "q");
          expect(Number(bill.totalOwed)).toBe(30);
          expect(bill).not.toHaveProperty("looksLike");
        }
        expect((await counts(w)).bills).toBe(2);
      },
    );

    it.each(["edited to 11.00", "received"])("A11 %s: names nothing any more", async (how) => {
      const w = await world(`a11-${how.slice(0, 4)}`);
      await scanned(w);
      const bill = await post(w, sent(w, FILL), "f");
      expect(await open(w, bill.id)).toHaveProperty("looksLike");
      const items = [rig.line(w, { qty: 3, unitCost: 11 })];
      if (how === "received") await rig.receive(w, bill.id);
      else await rig.inTenant(w, () => rig.bills.update(bill.id, { items }, w.userId));
      expect(await open(w, bill.id)).not.toHaveProperty("looksLike");
    });
  });

  it("the key belongs to one business", async () => {
    const one = await world("one");
    const two = await world("two");
    const a = await post(one, billBody(one), "shared");
    const b = await post(two, billBody(two), "shared");
    expect(b.id).not.toBe(a.id);
    expect(b.replayed).toBeUndefined();
    expect([(await counts(one)).bills, (await counts(two)).bills]).toEqual([1, 1]);
  });

  // ── Expenses ──────────────────────────────────────────────────────────────

  /** An Inventory Purchase expense: saving it also makes a supplier bill. */
  const expenseBody = async (w: BillUnitWorld) => {
    const category = await rig.prisma.expenseCategory.create({
      data: { tenantId: w.tenantId, name: "Inventory Purchase", code: "INVENTORY_PURCHASE" },
    });
    return {
      categoryId: category.id,
      supplierId: w.supplierId,
      amount: 120.5,
      date: "2026-01-15",
      description: "Stock run",
    };
  };
  const spend = (w: BillUnitWorld, body: object, key?: string) =>
    rig.inTenant(
      w,
      () => expenses.createExpense(body as any, { sub: w.userId } as any, key) as Promise<any>,
    );
  const rows = async ({ tenantId }: BillUnitWorld) => ({
    expenses: (await rig.prisma.expense.findMany({ where: { tenantId } })).map((e) => ({
      amount: Number(e.amount),
      description: e.description,
      status: e.status,
      linked: !!e.vendorBillId,
    })),
    bills: (
      await rig.prisma.vendorBill.findMany({ where: { tenantId }, include: { items: true } })
    ).map((b) => ({
      owed: Number(b.totalOwed),
      status: b.status,
      notes: b.notes,
      items: b.items.length,
    })),
  });
  const ONE_EACH = {
    expenses: [{ amount: 120.5, description: "Stock run", status: "PENDING", linked: true }],
    bills: [{ owed: 120.5, status: "DRAFT", notes: "Stock run", items: 0 }],
  };

  it("an expense without a key: one expense and its bill, and a second send doubles both", async () => {
    const w = await world("e-nokey");
    const body = await expenseBody(w);
    await spend(w, body);
    expect(await rows(w)).toEqual(ONE_EACH);
    await spend(w, body);
    expect(await rows(w)).toEqual({
      expenses: [...ONE_EACH.expenses, ...ONE_EACH.expenses],
      bills: [...ONE_EACH.bills, ...ONE_EACH.bills],
    });
  });

  it("an expense sent twice with one key saves once", async () => {
    const w = await world("e-twice");
    const body = await expenseBody(w);
    const first = await spend(w, body, "e");
    const second = await spend(w, body, "e");
    expect(second).toMatchObject({ id: first.id, replayed: true });
    expect(await rows(w)).toEqual(ONE_EACH);
  });

  it("a first try that died before its bill is finished by the replay, once", async () => {
    const w = await world("e-died");
    const body = await expenseBody(w);
    jest.spyOn(rig.bills, "create").mockRejectedValueOnce(new Error("died"));
    expect(await code(spend(w, body, "d"))).toBe("died");
    expect((await rows(w)).bills).toEqual([]);
    await spend(w, body, "d");
    expect(await rows(w)).toEqual(ONE_EACH);
    await spend(w, body, "d");
    expect(await rows(w)).toEqual(ONE_EACH);
  });

  it.each(["voided", "deleted"])(
    "died between its bill and the link, bill then %s: the retry returns the expense and makes no bill",
    async (how) => {
      const w = await world(`e-${how}`);
      const body = await expenseBody(w);
      const real = rig.bills.create.bind(rig.bills);
      const spy = jest.spyOn(rig.bills, "create").mockImplementationOnce(async (...args) => {
        await real(...args);
        throw new Error("died");
      });
      expect(await code(spend(w, body, "g"))).toBe("died");
      const bill = await rig.prisma.vendorBill.findFirstOrThrow({
        where: { tenantId: w.tenantId },
      });
      await rig.inTenant(w, async () => {
        if (how === "voided") await rig.bills.voidBill(bill.id, w.userId);
        else await rig.bills.delete(bill.id, w.userId);
      });
      // Any other failure on the replay still comes through.
      spy.mockRejectedValueOnce(new Error("other"));
      expect(await code(spend(w, body, "g"))).toBe("other");
      expect(await spend(w, body, "g")).toMatchObject({
        replayed: true,
        amount: expect.anything(),
      });
      expect(await counts(w)).toEqual({
        ...ONE_BILL,
        bills: how === "voided" ? 1 : 0,
        expenses: 1,
      });
    },
  );

  it("two expenses at the same time with one key: one expense, one bill", async () => {
    const w = await world("e-race");
    const body = await expenseBody(w);
    const [x, y] = await Promise.all([spend(w, body, "r"), spend(w, body, "r")]);
    expect(x.id).toBe(y.id);
    expect(await rows(w)).toEqual(ONE_EACH);
  });

  it("a changed expense is 409, a deleted one 410, and another business keeps its own", async () => {
    const w = await world("e-answers");
    const other = await world("e-other");
    const body = await expenseBody(w);
    const first = await spend(w, body, "x");
    const err: any = await spend(w, { ...body, amount: 9 }, "x").catch((e) => e);
    expect(err.getResponse()).toMatchObject({
      code: "EXPENSE_KEY_CONFLICT",
      savedExpenseId: first.id,
    });
    const theirs = await spend(other, await expenseBody(other), "x");
    expect(theirs.id).not.toBe(first.id);
    await rig.inTenant(w, () => books.deleteExpense(first.id));
    expect(await code(spend(w, body, "x"))).toBe("EXPENSE_REPLAY_TARGET_REMOVED");
    expect((await counts(w)).expenses).toBe(1);
    // Changed AND removed: the saved expense is gone, so the answer is 410 and a new key saves.
    expect(await code(spend(w, { ...body, amount: 9 }, "x"))).toBe("EXPENSE_REPLAY_TARGET_REMOVED");
    expect((await spend(w, { ...body, amount: 9 }, "x2")).id).not.toBe(first.id);
  });
});
