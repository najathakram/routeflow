/**
 * SA-1508 commit 5 (gate) - DB-lane proof of an admin's in-place edit of an ISSUED invoice against a REAL Postgres:
 *   - a money edit goes through for an admin, and every refusal (waiting or confirmed payment, open payment request,
 *     credit note, operator, VOID, WRITTEN_OFF, moved issue date, order-linked) leaves the invoice and its lines
 *     byte-equal (DB-5);
 *   - a figure-free save (the screen payload with a note changed) is allowed with a payment waiting and writes no
 *     figure; an unchanged save writes nothing, `updatedAt` included (DB-12);
 *   - a line sold by a unit refuses a money edit but not a figure-free one (DB-13);
 *   - free units above the cap come back at the cap untouched, on SENT and on DRAFT (DB-16);
 *   - the token is required, and a second editor holding the old one is refused INVOICE_STALE.
 * Each case that is red on master is red because master answers 400 "Only DRAFT invoices can be edited".
 * Collected only by `jest.db.config.js` (`.db.spec.ts/**
 * ), run via `npm run local:test:db`. Every tenant is a throwaway
 * `qa-sa1508-<run>-<n>-<label>` slug approved by `assertTestTenant`; `afterAll` deletes the tenants THIS run created.
 */

jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { describeDb } from "../common/testing/db-spec";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";

describeDb("an admin edits an issued invoice in place - real Postgres (SA-1508 gate)", () => {
  const h = issuedEditDbHarness("sa1508", "issued-edit.gate.db.spec.ts");
  const { seed, run, snapshot, token, screen, save, refusedUntouched } = h;
  const RUN_SUFFIX = h.runSuffix;
  let prisma: IssuedEditDbContext["prisma"];
  let commission: IssuedEditDbContext["commission"];
  let invoicesService: IssuedEditDbContext["invoicesService"];
  beforeAll(() => {
    ({ prisma, commission, invoicesService } = h.ctx);
  });

  const refused = (reason: string) => ({ code: "INVOICE_EDIT_REFUSED", reason });
  /** W-2915: staff edit by default, so a tenant that means "admins only" says so. */
  const chooseAdmins = (tenantId: string) =>
    prisma.policyValue.create({
      data: {
        tenantId,
        key: "invoicing.issuedEditBy",
        scopeType: "TENANT",
        value: "admins",
        reason: "W-2915 spec",
      },
    });

  it("DB-1: an admin's money edit of a SENT invoice goes through: the line and the total follow, the status stays SENT", async () => {
    const s = await seed("money");
    const out: any = await save(s, { items: screen(s, { qty: 3 }) });
    expect(out.status).toBe("SENT");
    const after = await prisma.invoice.findUnique({
      where: { id: s.inv.id },
      include: { items: true },
    });
    expect(after!.status).toBe("SENT");
    expect(Number(after!.items[0].qty)).toBe(3);
    expect(Number(after!.items[0].subtotal)).toBe(150);
    expect(Number(after!.total)).toBe(150);
  });

  it("DB-5: refusals leave the invoice and its lines byte-equal", async () => {
    const pendingPay = await seed("pending");
    await prisma.invoicePayment.create({
      data: {
        invoiceId: pendingPay.inv.id,
        amount: 10,
        method: "CASH",
        status: "PENDING" as any,
        tenantId: pendingPay.tenantId,
      },
    });
    await refusedUntouched(
      pendingPay,
      { items: screen(pendingPay, { qty: 3 }) },
      refused("PENDING_PAYMENT"),
    );

    const confirmed = await seed("confirmed", { status: "PARTIAL" });
    // IF-2a: no row now means on, so this case (a confirmed payment refuses PAID) stores the opt-out.
    await prisma.systemConfig.create({
      data: { tenantId: confirmed.tenantId, key: "invoices.correctIssued", value: "false" },
    });
    await prisma.invoicePayment.create({
      data: {
        invoiceId: confirmed.inv.id,
        amount: 10,
        method: "CASH",
        status: "PAID" as any,
        tenantId: confirmed.tenantId,
      },
    });
    await refusedUntouched(confirmed, { items: screen(confirmed, { qty: 3 }) }, refused("PAID"));

    const request = await seed("request");
    const open = await prisma.buyerPaymentRequest.create({
      data: {
        tenantId: request.tenantId,
        customerId: request.customerId,
        kind: "CASH",
        status: "PENDING",
        amount: 100,
      },
    });
    // W-2600: an open request no longer refuses the edit, and the save leaves it as it was
    await save(request, { items: screen(request, { qty: 3 }) });
    const saved = await prisma.invoice.findUnique({ where: { id: request.inv.id } });
    expect(Number(saved!.total)).toBe(150);
    expect(await prisma.buyerPaymentRequest.findUnique({ where: { id: open.id } })).toEqual(open);

    const credit = await seed("credit");
    await prisma.creditNote.create({
      data: {
        tenantId: credit.tenantId,
        customerId: credit.customerId,
        invoiceId: credit.inv.id,
        creditNoteNumber: `CN-${RUN_SUFFIX}`,
        amount: 5,
      },
    });
    // A credit memo that names no line refuses only a save that lowers a figure (W-2601).
    await refusedUntouched(credit, { items: screen(credit, { qty: 1 }) }, refused("CREDIT"));

    const operator = await seed("operator");
    await chooseAdmins(operator.tenantId);
    await refusedUntouched(operator, { notes: "x" }, refused("NOT_ADMIN"), "OPERATOR");

    const voided = await seed("void", { status: "VOID" });
    await refusedUntouched(voided, { notes: "x" }, refused("VOID"));
    const off = await seed("off", { status: "WRITTEN_OFF" });
    await refusedUntouched(off, { notes: "x" }, refused("WRITTEN_OFF"));

    const dated = await seed("dated");
    await refusedUntouched(dated, { issueDate: "2031-01-02", notes: "x" }, refused("ISSUE_DATE"));

    const linked = await seed("linked", { withOrder: true });
    await refusedUntouched(linked, { notes: "x" }, refused("ORDER_LINKED"));
  });

  it("figure-free: the screen payload with a note changed is allowed with a payment waiting and writes no figure", async () => {
    const s = await seed("figure-free");
    await prisma.invoicePayment.create({
      data: {
        invoiceId: s.inv.id,
        amount: 10,
        method: "CASH",
        status: "PENDING" as any,
        tenantId: s.tenantId,
      },
    });
    const before = await prisma.invoice.findUnique({
      where: { id: s.inv.id },
      include: { items: true },
    });
    const out: any = await save(s, {
      items: screen(s),
      discount: 0,
      shippingFee: 0,
      notes: "gate code 42",
    });
    expect(out.notes).toBe("gate code 42");
    const after = await prisma.invoice.findUnique({
      where: { id: s.inv.id },
      include: { items: true },
    });
    expect(after!.notes).toBe("gate code 42");
    for (const k of [
      "subtotal",
      "taxAmount",
      "discount",
      "shippingFee",
      "total",
      "status",
    ] as const)
      expect(String(after![k])).toBe(String(before![k]));
    expect(JSON.stringify(after!.items)).toBe(JSON.stringify(before!.items));
  });

  it("DB-12: an unchanged screen payload writes nothing, updatedAt included", async () => {
    const s = await seed("no-op");
    const before = await snapshot(s.inv.id);
    const out: any = await save(s, { items: screen(s), discount: 0, shippingFee: 0 });
    expect(out.id).toBe(s.inv.id);
    expect(await snapshot(s.inv.id)).toBe(before);
    expect(
      await prisma.auditLog.count({ where: { tenantId: s.tenantId, action: "invoice.revised" } }),
    ).toBe(0);
  });

  it("DB-13: a line sold by a unit refuses a money edit (UNIT_LINE) but not a figure-free save", async () => {
    const unitLine: LineSeed = {
      qty: 24,
      boxes: 2,
      pieces: 0,
      unitsPerBox: 12,
      unitLabel: "Case",
      unitPrice: 50,
      subtotal: 100,
    };
    const s = await seed("unit-line", { lines: [unitLine] });
    const payload = (over = {}) =>
      screen(s, { boxes: undefined, pieces: undefined, qty: 2, ...over });
    const out: any = await save(s, { items: payload(), notes: "n" });
    expect(out.notes).toBe("n");
    await refusedUntouched(s, { items: payload({ unitPrice: 60 }) }, refused("UNIT_LINE"));
  });

  describe("consent (SA-1508 commit 6)", () => {
    const row100 = (): LineSeed => ({ qty: 2, unitPrice: 50, subtotal: 100, taxRate: 0 });
    const imported = () =>
      seed("imported", { lines: [row100()], header: { taxAmount: 0, total: 108.25 } });
    const legacy = (status = "SENT") =>
      seed(`legacy-${status.toLowerCase()}`, {
        status,
        lines: [row100(), row100(), row100()],
        header: { taxAmount: 24.75, total: 324.75 },
      });
    const stored = async (id: string) =>
      prisma.invoice.findUnique({
        where: { id },
        include: { items: { orderBy: { position: "asc" } } },
      });

    it("DB-9: an imported invoice's notes-only screen save is figure-free: its file total stands", async () => {
      const s = await imported();
      await save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "gate code 42" });
      const after = await stored(s.inv.id);
      expect(after!.notes).toBe("gate code 42");
      expect([Number(after!.total), Number(after!.subtotal), Number(after!.taxAmount)]).toEqual([
        108.25, 100, 0,
      ]);
    });

    it("DB-10: a money edit of it asks first (409 with the figures, nothing written); the echo lifts it; a stale echo asks again", async () => {
      const s = await imported();
      const items = screen(s, { qty: 3 });
      const ask = {
        ...refused("TOTAL_NOT_FROM_LINES"),
        storedTotal: 108.25,
        newTotal: 150,
        difference: -41.75,
        cause: "TOTAL_NOT_FROM_LINES",
      };
      await refusedUntouched(s, { items }, ask);
      await refusedUntouched(
        s,
        { items, acceptLineTotal: { storedTotal: 108.25, newTotal: 120 } },
        { ...ask, newTotal: 150 },
      );
      await save(s, { items, acceptLineTotal: { storedTotal: 108.25, newTotal: 150 } });
      const after = await stored(s.inv.id);
      expect([Number(after!.total), Number(after!.subtotal), Number(after!.taxAmount)]).toEqual([
        150, 150, 0,
      ]);
    });

    it("DB-10: a discount-only header save asks the same way, and the echo writes the line-based figures", async () => {
      const s = await imported();
      await refusedUntouched(
        s,
        { discount: 10 },
        { ...refused("TOTAL_NOT_FROM_LINES"), newTotal: 90 },
      );
      await save(s, { discount: 10, acceptLineTotal: { storedTotal: 108.25, newTotal: 90 } });
      const after = await stored(s.inv.id);
      expect([Number(after!.total), Number(after!.discount)]).toEqual([90, 10]);
    });

    it("DB-M1 (R-302): a consented discount-only save over a stored subtotal its lines do not make writes the LINE subtotal: 150 vs lines 100, discount 5 gives subtotal 100 and total 95", async () => {
      const s = await seed("subtotal-drift", {
        lines: [row100()],
        header: { taxAmount: 0, total: 150 },
      });
      await prisma.invoice.update({ where: { id: s.inv.id }, data: { subtotal: 150 } });
      await save(s, { discount: 5, acceptLineTotal: { storedTotal: 150, newTotal: 95 } });
      const after = await stored(s.inv.id);
      expect([Number(after!.subtotal), Number(after!.discount), Number(after!.total)]).toEqual([
        100, 5, 95,
      ]);
    });

    it("DB-10b: a line added for the difference needs no dialog (the total reproduces)", async () => {
      const s = await imported();
      const extra = {
        productId: s.product.id,
        description: "freight",
        qty: 1,
        unitPrice: 8.25,
        discount: 0,
        taxRate: 0,
      };
      await save(s, { items: [...screen(s), extra] });
      expect(Number((await stored(s.inv.id))!.total)).toBe(108.25);
    });

    it("DB-11: a stale tax with no verified rate asks (OLDER_TAX); nothing is written", async () => {
      const s = await seed("unverified", {
        lines: [{ qty: 2, unitPrice: 50000, subtotal: 100000, taxRate: 0 }],
        header: { taxAmount: 8875.55, total: 108875.55 },
      });
      await refusedUntouched(
        s,
        { items: screen(s, { qty: 3 }) },
        { ...refused("TOTAL_NOT_FROM_LINES"), cause: "OLDER_TAX", storedTax: 8875.55 },
      );
    });

    it("DB-11b: a stale legacy invoice with a verified rate: a money edit stamps the rate on the rate-0 lines and keeps the billed tax", async () => {
      const s = await legacy();
      const items = screen(s);
      items[0] = { ...items[0], unitPrice: 55, taxRate: 0.0825 }; // A: 110.00 at the verified rate
      items[1] = { ...items[1], unitPrice: 45 }; // B: 90.00 at 0
      await save(s, { items, discount: 0, shippingFee: 0 });
      const after = await stored(s.inv.id);
      expect([Number(after!.taxAmount), Number(after!.total)]).toEqual([24.75, 324.75]);
      expect(after!.items.map((l) => Number(l.taxRate))).toEqual([0.0825, 0.0825, 0.0825]);
    });

    it("DB-11b variant: the screen's own payload (every line at the verified rate) is figure-free: nothing is restamped", async () => {
      const s = await legacy();
      const out = await save(s, {
        items: screen(s, { taxRate: 0.0825 }),
        discount: 0,
        shippingFee: 0,
        notes: "n",
      });
      expect((out as any).notes).toBe("n");
      const after = await stored(s.inv.id);
      expect([Number(after!.taxAmount), Number(after!.total)]).toEqual([24.75, 324.75]);
      expect(after!.items.map((l) => Number(l.taxRate))).toEqual([0, 0, 0]);
    });

    it("DB-17: a stale DRAFT edited from a screen that sends the verified rate on every line keeps the billed tax (master's rule, pinned)", async () => {
      const s = await legacy("DRAFT");
      await save(s, {
        items: screen(s, { taxRate: 0.0825 }),
        discount: 0,
        shippingFee: 0,
        notes: "n",
      });
      const after = await stored(s.inv.id);
      expect([Number(after!.taxAmount), Number(after!.total)]).toEqual([24.75, 324.75]);
      expect(after!.items.map((l) => Number(l.taxRate))).toEqual([0.0825, 0.0825, 0.0825]);
    });

    it("DB-17b: the web payload (rate 0 on every line) on the SENT invoice is figure-free: the billed total stands", async () => {
      const s = await legacy();
      await save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "n" });
      const after = await stored(s.inv.id);
      expect([Number(after!.taxAmount), Number(after!.total), after!.notes]).toEqual([
        24.75,
        324.75,
        "n",
      ]);
    });
  });

  describe("epilogue (SA-1508 commit 7)", () => {
    const rowsOf = (s: S) =>
      prisma.auditLog.findMany({
        where: { tenantId: s.tenantId, action: "invoice.revised", entityId: s.inv.id },
      });

    it("DB-E1: a money edit writes ONE invoice.revised row (before/after) and re-syncs the commission once", async () => {
      const s = await seed("epi-money");
      commission.syncInvoiceCommissionSafe.mockClear();
      await save(s, { items: screen(s, { qty: 3 }) });
      const rows = await rowsOf(s);
      expect(rows).toHaveLength(1);
      expect(rows[0].userId).toBe(s.actor("TENANT_ADMIN").sub);
      expect(rows[0].impersonatedBy).toBeNull();
      expect(rows[0].meta).toMatchObject({
        source: "invoice-edit",
        fromStatus: "SENT",
        toStatus: "SENT",
        totalBefore: 100,
        totalAfter: 150,
        linesChanged: 1,
        figureFree: false,
      });
      expect((rows[0].meta as any).before.lines[0]).toMatchObject({ qty: 2, subtotal: 100 });
      expect((rows[0].meta as any).after.lines[0]).toMatchObject({ qty: 3, subtotal: 150 });
      expect(commission.syncInvoiceCommissionSafe).toHaveBeenCalledTimes(1);
      expect(commission.syncInvoiceCommissionSafe.mock.calls[0][0]).toBe(s.inv.id);
    });

    it("DB-E2: a figure-free save writes one row, says so, and never touches the commission", async () => {
      const s = await seed("epi-free");
      commission.syncInvoiceCommissionSafe.mockClear();
      await save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "gate code 42" });
      const rows = await rowsOf(s);
      expect(rows).toHaveLength(1);
      expect(rows[0].meta).toMatchObject({ figureFree: true, notesChanged: true, linesChanged: 0 });
      expect(commission.syncInvoiceCommissionSafe).not.toHaveBeenCalled();
    });

    it("DB-E3: a due date moved into the past flips SENT to OVERDUE (response, row, audit), and the new token works", async () => {
      const s = await seed("epi-overdue");
      const out: any = await save(s, {
        items: screen(s),
        discount: 0,
        shippingFee: 0,
        dueDate: "2020-01-01",
      });
      expect(out.status).toBe("OVERDUE");
      const after = await prisma.invoice.findUnique({ where: { id: s.inv.id } });
      expect(after!.status).toBe("OVERDUE");
      expect(out.updatedAt.toISOString()).toBe(after!.updatedAt.toISOString());
      expect((await rowsOf(s))[0].meta).toMatchObject({ fromStatus: "SENT", toStatus: "OVERDUE" });
      // the client holds the token it was just handed: the next save is not stale
      await expect(
        save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "second" }),
      ).resolves.toBeTruthy();
    });

    it("DB-E3b: an OVERDUE invoice whose due date moves out is SENT again", async () => {
      const s = await seed("epi-unoverdue", { status: "OVERDUE" });
      const out: any = await save(s, {
        items: screen(s),
        discount: 0,
        shippingFee: 0,
        dueDate: "2099-01-01",
      });
      expect(out.status).toBe("SENT");
    });

    it("DB-E4: an edit under a support session records impersonatedBy on the row", async () => {
      const s = await seed("epi-imp");
      await run(s.tenantId, async () =>
        invoicesService.update(
          s.inv.id,
          { expectedUpdatedAt: await token(s.inv.id), items: screen(s, { qty: 3 }) } as never,
          { ...s.actor("TENANT_ADMIN"), impersonatedBy: "sa-test-1" },
        ),
      );
      expect((await rowsOf(s))[0].impersonatedBy).toBe("sa-test-1");
    });

    it("DB-E5: a DRAFT edit writes no invoice.revised row and no commission sync from the issued path", async () => {
      const s = await seed("epi-draft", { status: "DRAFT" });
      await save(s, { items: screen(s, { qty: 3 }) });
      expect(await rowsOf(s)).toHaveLength(0);
    });

    it("DB-E6: a header-only discount edit writes one row with both totals", async () => {
      const s = await seed("epi-header");
      commission.syncInvoiceCommissionSafe.mockClear();
      await save(s, { discount: 10 });
      const rows = await rowsOf(s);
      expect(rows).toHaveLength(1);
      expect(rows[0].meta).toMatchObject({ totalBefore: 100, totalAfter: 90, figureFree: false });
      expect(commission.syncInvoiceCommissionSafe).toHaveBeenCalledTimes(1);
    });
  });

  it("DB-16: free units above the cap come back at the cap untouched: no re-price, on SENT and on DRAFT", async () => {
    for (const status of ["SENT", "DRAFT"]) {
      const overCap: LineSeed = {
        qty: 12,
        boxes: 1,
        pieces: 0,
        unitPrice: 10,
        subtotal: 0,
        promoFreeUnits: 1,
      };
      const s = await seed(`over-cap-${status.toLowerCase()}`, {
        status,
        lines: [overCap, { qty: 2, unitPrice: 50, subtotal: 100 }],
      });
      await save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "n" });
      const after = await prisma.invoice.findUnique({
        where: { id: s.inv.id },
        include: { items: { orderBy: { position: "asc" } } },
      });
      expect(Number(after!.items[0].subtotal)).toBe(0);
      expect(after!.items[0].promoFreeUnits).toBe(1);
      expect(Number(after!.total)).toBe(100);
    }
  });

  it("DB-M1 (A4-L5): a client that sends back the stored over-cap free units reads as untouched: no re-price", async () => {
    const overCap: LineSeed = {
      qty: 12,
      boxes: 1,
      pieces: 0,
      unitPrice: 10,
      subtotal: 0,
      promoFreeUnits: 1,
    };
    const s = await seed("over-cap-echo", {
      status: "SENT",
      lines: [overCap, { qty: 2, unitPrice: 50, subtotal: 100 }],
    });
    const items = screen(s);
    items[0] = { ...items[0], promoFreeUnits: 1 }; // the stored value, sent back as stored
    await save(s, { items, discount: 0, shippingFee: 0, notes: "n" });
    const after = await prisma.invoice.findUnique({
      where: { id: s.inv.id },
      include: { items: { orderBy: { position: "asc" } } },
    });
    expect(Number(after!.items[0].subtotal)).toBe(0);
    expect(after!.items[0].promoFreeUnits).toBe(1);
    expect(Number(after!.total)).toBe(100);
  });

  it("DB-M2 (A1-M1): a product swap on an issued row drops the old product's frozen unit; an untouched row keeps its own", async () => {
    const s = await seed("swap-display", {
      status: "SENT",
      lines: [
        { qty: 2, unitPrice: 50, subtotal: 100 },
        { qty: 1, unitPrice: 40, subtotal: 40 },
      ],
    });
    const other = await prisma.product.create({
      data: { tenantId: s.tenantId, name: "widget other", unit: "each", pricePerUnit: 50 },
    });
    await prisma.invoiceItem.update({
      where: { id: s.rows[0].id },
      data: { invoiceUnitLabel: "OldCase", invoiceUnitFactor: 12, baseLabel: "OldBag" },
    });
    await prisma.invoiceItem.update({
      where: { id: s.rows[1].id },
      data: { invoiceUnitLabel: "KeepCase", invoiceUnitFactor: 6, baseLabel: "KeepBag" },
    });
    await prisma.customer.update({
      where: { id: s.customerId },
      data: { invoiceUnitDefault: "PIECES" },
    });
    const items = screen(s);
    items[0] = { ...items[0], productId: other.id, unitPrice: 55 };
    await save(s, { items, discount: 0, shippingFee: 0 });
    const after = await prisma.invoice.findUnique({
      where: { id: s.inv.id },
      include: { items: { orderBy: { position: "asc" } } },
    });
    expect(after!.items[0].productId).toBe(other.id);
    // R-303: the new product's unit was frozen (the customer sells by the piece, so the catalog says Piece x 1)
    expect(after!.items[0].invoiceUnitLabel).toBe("Piece");
    expect(Number(after!.items[0].invoiceUnitFactor)).toBe(1);
    expect(after!.items[0].invoiceUnitLabel).not.toBe("OldCase");
    expect(after!.items[0].invoiceUnitFactor).not.toBe(12);
    expect(after!.items[0].baseLabel).not.toBe("OldBag");
    expect(after!.items[1].invoiceUnitLabel).toBe("KeepCase");
    expect(Number(after!.items[1].invoiceUnitFactor)).toBe(6);
    expect(after!.items[1].baseLabel).toBe("KeepBag");
  });

  it("the token is required, and a second editor holding the old one is refused INVOICE_STALE", async () => {
    const s = await seed("token");
    const before = await snapshot(s.inv.id);
    await expect(save(s, { notes: "a" }, "TENANT_ADMIN", false)).rejects.toMatchObject({
      response: { code: "INVOICE_STALE" },
    });
    expect(await snapshot(s.inv.id)).toBe(before);

    const stale = await token(s.inv.id);
    await save(s, { notes: "first editor" });
    await expect(
      run(s.tenantId, () =>
        invoicesService.update(
          s.inv.id,
          { expectedUpdatedAt: stale, notes: "second editor" } as never,
          s.actor("TENANT_ADMIN"),
        ),
      ),
    ).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    expect((await prisma.invoice.findUnique({ where: { id: s.inv.id } }))!.notes).toBe(
      "first editor",
    );
  });
});
