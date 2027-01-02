jest.mock("./invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({
  compressDocument: jest.fn(),
}));

import { isTxClient } from "../prisma/prisma.service";
import { CommissionEngineService } from "../sales-agents/commission-engine.service";
import { AuditService } from "../audit/audit.service";
import { describeDb } from "../common/testing/db-spec";
import {
  issuedEditDbHarness,
  type IssuedEditDbContext,
  type IssuedEditSeed as S,
  type LineSeed,
} from "./testing/issued-edit-db-harness";

describeDb(
  "IF-2a: an admin edits a PAID or PART-PAID invoice in place - real Postgres (PR 12)",
  () => {
    const h = issuedEditDbHarness("if2a", "issued-invoice-edit.paid.db.spec.ts", {
      // W-2600: a paid cut makes the customer's credit, which holds the customer row
      extraCleanup: async (p, tenantId) => {
        await p.advancePayment.deleteMany({ where: { tenantId } });
      },
    });
    const { seed, run, token, screen, save, refusedUntouched } = h;
    const RUN_SUFFIX = h.runSuffix;
    let prisma: IssuedEditDbContext["prisma"];
    let commission: IssuedEditDbContext["commission"];
    let invoicesService: IssuedEditDbContext["invoicesService"];
    beforeAll(() => {
      ({ prisma, commission, invoicesService } = h.ctx);
    });

    const refused = (reason: string) => ({ code: "INVOICE_EDIT_REFUSED", reason });

    // ── IF-2a world: order-less, untaxed unless stated, one line of 10 at 10.00 = 100.00; the switch on unless stated ──
    const TEN: LineSeed = { qty: 10, unitPrice: 10, subtotal: 100 };
    const PAID_AT = new Date("2031-03-04T12:00:00Z");
    const SWITCH = "invoices.correctIssued";

    /** The REAL commission engine (Lens read change 3: no mocked engine on the sales-agent case). */
    let realEngine: CommissionEngineService;
    beforeAll(() => {
      realEngine = new CommissionEngineService(
        prisma,
        { hasFlag: async () => true } as never,
        new AuditService(prisma),
      );
    });
    afterEach(() => {
      commission.syncInvoiceCommissionSafe.mockReset().mockResolvedValue(undefined);
    });

    const switchOn = (s: S) =>
      prisma.systemConfig.create({ data: { tenantId: s.tenantId, key: SWITCH, value: "true" } });
    const pay = (s: S, amount: number, status = "PAID") =>
      prisma.invoicePayment.create({
        data: {
          invoiceId: s.inv.id,
          amount,
          method: "CASH",
          status: status as any,
          tenantId: s.tenantId,
        },
      });
    /** A seeded invoice in `status` with a confirmed cash payment of `paid`, the switch on (unless `off`). */
    const paidInvoice = async (
      label: string,
      o: {
        status?: "PAID" | "PARTIAL" | "DRAFT";
        paid?: number;
        lines?: LineSeed[];
        header?: { taxAmount: number; total: number };
        withOrder?: boolean;
        off?: boolean;
        /** IF-2a: store no switch row at all (the default, on). */
        noRow?: boolean;
      } = {},
    ) => {
      const status = o.status ?? "PAID";
      const s = await seed(label, {
        status,
        lines: o.lines ?? [TEN],
        header: o.header,
        withOrder: o.withOrder,
      });
      if (status === "PAID")
        await prisma.invoice.update({ where: { id: s.inv.id }, data: { paidAt: PAID_AT } });
      await pay(s, o.paid ?? Number(s.inv.total));
      if (!o.noRow)
        await prisma.systemConfig.create({
          data: { tenantId: s.tenantId, key: SWITCH, value: o.off ? "false" : "true" },
        });
      return s;
    };
    const read = (s: S) =>
      prisma.invoice.findUnique({
        where: { id: s.inv.id },
        include: { items: true, payments: true },
      });
    const revisions = (s: S) =>
      prisma.auditLog.findMany({ where: { tenantId: s.tenantId, action: "invoice.revised" } });
    const balance = (inv: any) =>
      Math.round(
        (Number(inv.total) -
          inv.payments
            .filter((p: any) => p.status === "PAID")
            .reduce((a: number, p: any) => a + Number(p.amount), 0)) *
          100,
      ) / 100;
    /** A live credit note on the invoice; `items` cite its lines (none: a note that cites no line). */
    const creditNote = async (
      s: S,
      amount: number,
      items: Array<{ invoiceItemId: string | null; amount: number; qty?: number }> = [],
    ) => {
      const cn = await prisma.creditNote.create({
        data: {
          tenantId: s.tenantId,
          customerId: s.customerId,
          invoiceId: s.inv.id,
          creditNoteNumber: `CN-IF2A-${RUN_SUFFIX}-${s.inv.id.slice(0, 8)}`,
          amount,
        },
      });
      for (const it of items)
        await prisma.creditNoteItem.create({
          data: { tenantId: s.tenantId, creditNoteId: cn.id, ...it },
        });
      return cn;
    };
    /** The staff detail read the edit screen opens with (editAction / editBlocked). */
    const detail = (s: S) =>
      run(s.tenantId, () =>
        invoicesService.findOne(s.inv.id, s.actor("TENANT_ADMIN")),
      ) as Promise<any>;

    it("V4: PAID 100.00 with one cash payment of 100.00, quantity 10 to 13", async () => {
      const s = await paidInvoice("v4");
      const out: any = await save(s, { items: screen(s, { qty: 13 }) });
      expect(out.id).toBe(s.inv.id);
      const after = (await read(s))!;
      expect(after.invoiceNumber).toBe(s.inv.invoiceNumber);
      expect(Number(after.total)).toBe(130);
      expect(after.payments.map((p) => [Number(p.amount), p.status])).toEqual([[100, "PAID"]]);
      expect(after.status).toBe("PARTIAL");
      expect(balance(after)).toBe(30);
      expect(after.paidAt).toBeNull(); // bundled fix: the paid date follows the status
      const rev = await revisions(s);
      expect(rev).toHaveLength(1);
      expect(rev[0].meta).toMatchObject({
        totalBefore: 100,
        totalAfter: 130,
        fromStatus: "PAID",
        toStatus: "PARTIAL",
      });
      expect(await prisma.invoice.count({ where: { tenantId: s.tenantId } })).toBe(1); // no second invoice
    });

    it("IF-2a default: with NO switch row a PAID save works (absent means on)", async () => {
      const s = await paidInvoice("norow", { noRow: true });
      expect(
        await prisma.systemConfig.count({ where: { tenantId: s.tenantId, key: SWITCH } }),
      ).toBe(0);
      await save(s, { items: screen(s, { qty: 13 }) });
      const after = (await read(s))!;
      expect(Number(after.total)).toBe(130);
      expect(after.status).toBe("PARTIAL"); // wrong value (switch read as off): 409 PAID, total stays 100
    });

    it("PARTIAL, paid 60.00 of 100.00, quantity 10 to 8", async () => {
      const s = await paidInvoice("part-8", { status: "PARTIAL", paid: 60 });
      await save(s, { items: screen(s, { qty: 8 }) });
      const after = (await read(s))!;
      expect(Number(after.total)).toBe(80);
      expect(after.status).toBe("PARTIAL");
      expect(balance(after)).toBe(20);
      expect(after.paidAt).toBeNull();
    });

    it("PARTIAL, paid 60.00 of 100.00, quantity 10 to 6", async () => {
      const s = await paidInvoice("part-6", { status: "PARTIAL", paid: 60 });
      await save(s, { items: screen(s, { qty: 6 }) });
      const after = (await read(s))!;
      expect(Number(after.total)).toBe(60);
      expect(after.status).toBe("PAID");
      expect(balance(after)).toBe(0);
      expect(after.paidAt).not.toBeNull();
    });

    it("PAID 100.00, quantity 10 to 8: saves, the payment comes down to 80.00 and 20.00 becomes credit", async () => {
      const s = await paidInvoice("below");
      await save(s, { items: screen(s, { qty: 8 }) });
      const after = (await read(s))!;
      expect(Number(after.total)).toBe(80);
      expect(after.status).toBe("PAID");
      expect(after.payments.map((p) => Number(p.amount))).toEqual([80]);
      const advances = await prisma.advancePayment.findMany({ where: { tenantId: s.tenantId } });
      expect(advances.map((a) => Number(a.amount))).toEqual([20]);
      expect(await revisions(s)).toHaveLength(1);
    });

    it("stored tax: 10 at 10.00 at a stored 8.25%, paid 108.25; tenant rate now 8.5%; quantity 10 to 12", async () => {
      const s = await paidInvoice("stored-tax", {
        lines: [{ ...TEN, taxRate: 0.0825 }],
        header: { taxAmount: 8.25, total: 108.25 },
        paid: 108.25,
      });
      await prisma.systemConfig.create({
        data: { tenantId: s.tenantId, key: "settings.taxRate", value: "8.5" },
      });
      await save(s, { items: screen(s, { qty: 12, taxRate: 0.0825 }) });
      const after = (await read(s))!;
      expect(Number(after.subtotal)).toBe(120);
      expect(Number(after.taxAmount)).toBe(9.9);
      expect(Number(after.total)).toBe(129.9); // wrong value 130.20 = today's rate
      expect(balance(after)).toBe(21.65);
    });

    it("boxed line: 3 boxes of 24 at 1.37 to 4 boxes", async () => {
      const boxed: LineSeed = {
        qty: 72,
        boxes: 3,
        pieces: 0,
        unitsPerBox: 24,
        unitPrice: 32.88, // a boxed line's unitPrice is the BOX price: 24 at 1.37 a piece
        subtotal: 98.64,
      };
      const s = await paidInvoice("boxed", { lines: [boxed], paid: 98.64 });
      await save(s, { items: screen(s, { qty: 96, boxes: 4, pieces: 0 }) });
      const after = (await read(s))!;
      expect(Number(after.items[0].subtotal)).toBe(131.52); // computeLineSubtotal
      expect(Number(after.total)).toBe(131.52);
      for (const v of [after.subtotal, after.total, after.taxAmount, after.items[0].subtotal])
        expect(Number(v)).toBe(Math.round(Number(v) * 100) / 100);
      expect(after.status).toBe("PARTIAL");
    });

    it("notes and payment terms only, on a PAID invoice", async () => {
      const s = await paidInvoice("notes");
      const ledgerBefore = await prisma.regulatedSalesLedger.count({
        where: { tenantId: s.tenantId },
      });
      await save(s, { items: screen(s), discount: 0, shippingFee: 0, notes: "gate code 42" });
      // Payment terms are not on the update DTO: they go through their own door, PATCH /invoices/:id/terms (W-1487:
      // admin-only after issue, so the admin edits them)
      await run(s.tenantId, () =>
        invoicesService.updateTerms(
          s.inv.id,
          { paymentTermsLabel: "Net 30" },
          s.actor("TENANT_ADMIN"),
        ),
      );
      const after = (await read(s))!;
      expect(after.notes).toBe("gate code 42");
      expect(after.paymentTermsLabel).toBe("Net 30");
      expect(after.status).toBe("PAID");
      expect(after.paidAt?.toISOString()).toBe(PAID_AT.toISOString());
      expect(commission.syncInvoiceCommissionSafe).not.toHaveBeenCalled();
      expect(await prisma.commissionAccrual.count({ where: { tenantId: s.tenantId } })).toBe(0);
      expect(await prisma.regulatedSalesLedger.count({ where: { tenantId: s.tenantId } })).toBe(
        ledgerBefore,
      );
      const rev = await revisions(s);
      expect(rev).toHaveLength(1);
      expect(rev[0].meta).toMatchObject({ figureFree: true });
    });

    it("invoice with a sales agent, PAID 100.00 to 130.00: the ledger equals a fresh sync, written in the edit transaction; the same body again adds 0 entries", async () => {
      const s = await paidInvoice("agent");
      const since = new Date("2020-01-01T00:00:00.000Z");
      const agent = await prisma.salesAgent.create({
        data: { name: "agent if2a", tenantId: s.tenantId },
      });
      await prisma.salesAgentRate.create({
        data: { agentId: agent.id, ratePct: 10, effectiveFrom: since, tenantId: s.tenantId },
      });
      await prisma.agentAssignment.create({
        data: {
          customerId: s.customerId,
          agentId: agent.id,
          effectiveFrom: since,
          tenantId: s.tenantId,
        },
      });
      await run(s.tenantId, () => realEngine.syncInvoiceCommission(s.inv.id)); // the booking at 100.00
      const ledger = async () => ({
        accruals: (
          await prisma.commissionAccrual.findMany({
            where: { invoiceId: s.inv.id },
            orderBy: { id: "asc" },
          })
        ).map((a) => [
          a.agentId,
          Number(a.baseAmount),
          Number(a.accruedAmount),
          Number(a.payableAmount),
        ]),
        adjustments: await prisma.commissionAdjustment.count({ where: { tenantId: s.tenantId } }),
      });
      const booked = await ledger();
      expect(booked.accruals).toHaveLength(1);
      // the edit's hook runs the REAL engine, on the client the edit hands it
      const clients: unknown[] = [];
      commission.syncInvoiceCommissionSafe.mockImplementation((id: string, db?: unknown) => {
        clients.push(db);
        return realEngine.syncInvoiceCommissionSafe(id, db);
      });
      await save(s, { items: screen(s, { qty: 13 }) });
      expect(commission.syncInvoiceCommissionSafe).toHaveBeenCalledTimes(1);
      expect(isTxClient(clients[0])).toBe(true); // written in the edit transaction
      const edited = await ledger();
      expect(edited.accruals).toHaveLength(1); // wrong value: a second full booking beside the first
      expect(edited.accruals).not.toEqual(booked.accruals); // wrong value: no sync
      await run(s.tenantId, () => realEngine.syncInvoiceCommission(s.inv.id)); // a fresh sync derives the same
      expect(await ledger()).toEqual(edited);
      await save(s, { items: screen(s, { qty: 13 }) }); // the same body again
      expect(await ledger()).toEqual(edited);
    });

    describe("credit against the invoice (Lens read changes 1 and 2, answer Q1)", () => {
      it("credit note cites this line for 2 of 10: quantity to 1 is 409 CREDIT; quantity to 12 is 200", async () => {
        // paid 5.00: a cut to 10.00 stays above what is paid, so CREDIT (not the below-paid check) is the refuser
        const s = await paidInvoice("credit-line", { status: "PARTIAL", paid: 5 });
        await creditNote(s, 20, [{ invoiceItemId: s.rows[0].id, qty: 2, amount: 20 }]);
        await refusedUntouched(s, { items: screen(s, { qty: 1 }) }, refused("CREDIT"));
        await save(s, { items: screen(s, { qty: 12 }) });
        expect(Number((await read(s))!.total)).toBe(120);
      });
      it("REG-B1626: 2 of 10 credited: quantity to 8 is 409 CREDIT, nothing written", async () => {
        const s = await paidInvoice("credit-lowered", { status: "PARTIAL", paid: 5 });
        await creditNote(s, 20, [{ invoiceItemId: s.rows[0].id, qty: 2, amount: 20 }]);
        await refusedUntouched(s, { items: screen(s, { qty: 8 }) }, refused("CREDIT"));
      });
      it("credit note cites the line for 30.00 with no quantity; unit price 10.00 to 2.00", async () => {
        const s = await paidInvoice("credit-amount", { status: "PARTIAL", paid: 10 });
        await creditNote(s, 30, [{ invoiceItemId: s.rows[0].id, amount: 30 }]); // amount-only: qty stays 0
        // wrong value: 200, a 20.00 line carrying 30.00 of credit
        await refusedUntouched(s, { items: screen(s, { unitPrice: 2 }) }, refused("CREDIT"));
      });
      it("cited line's product swapped, quantity kept", async () => {
        const s = await paidInvoice("credit-swap", { status: "PARTIAL", paid: 50 });
        await creditNote(s, 20, [{ invoiceItemId: s.rows[0].id, qty: 2, amount: 20 }]);
        const other = await prisma.product.create({
          data: { tenantId: s.tenantId, name: "widget other", unit: "each", pricePerUnit: 10 },
        });
        // wrong value: 200
        await refusedUntouched(s, { items: screen(s, { productId: other.id }) }, refused("CREDIT"));
      });
      /** A return of `qty` against the invoice's first line (a return hangs off an order: a separate one here). */
      const returnOf = async (s: S, qty: number, status: "PENDING" | "REJECTED") => {
        const order = await prisma.order.create({
          data: {
            tenantId: s.tenantId,
            customerId: s.customerId,
            orderNumber: `ORD-IF2A-RET-${RUN_SUFFIX}-${s.inv.id.slice(0, 8)}-${status}`,
            status: "DELIVERED",
            subtotal: 0,
            total: 0,
          },
        });
        const ret = await prisma.return.create({
          data: {
            tenantId: s.tenantId,
            orderId: order.id,
            customerId: s.customerId,
            reason: "DAMAGED",
            status,
          },
        });
        await prisma.returnItem.create({
          data: {
            tenantId: s.tenantId,
            returnId: ret.id,
            productId: s.rows[0].productId!,
            qty,
            sourceInvoiceItemId: s.rows[0].id,
          },
        });
      };
      it("a live return of 2 against the line, no credit note: quantity to 1 is 409 CREDIT (the quantity rule alone)", async () => {
        // paid 5.00: a cut to 10.00 stays above what is paid; no money is credited, so only the quantity rule refuses
        const s = await paidInvoice("return-live", { status: "PARTIAL", paid: 5 });
        await returnOf(s, 2, "PENDING");
        // wrong value: 200, the line cut below what came back
        await refusedUntouched(s, { items: screen(s, { qty: 1 }) }, refused("CREDIT"));
        // B1626: staff may not lower a credited line at all, not even to the returned quantity
        await refusedUntouched(s, { items: screen(s, { qty: 2 }) }, refused("CREDIT"));
      });
      it("a REJECTED return does not count in the per-line read: quantity to 1 is 200", async () => {
        const s = await paidInvoice("return-rejected", {
          status: "PARTIAL",
          paid: 5,
          lines: [TEN, TEN],
        });
        // a live amount-only credit of 1.00 on the OTHER line, so the per-line read runs
        await creditNote(s, 1, [{ invoiceItemId: s.rows[1].id, amount: 1 }]);
        await returnOf(s, 2, "REJECTED");
        // wrong value: 409 CREDIT, the rejected return counted as 2 back
        await save(s, { items: screen(s).map((r, i) => (i === 0 ? { ...r, qty: 1 } : r)) });
        const rows = (await read(s))!.items.map((r) => Number(r.qty)).sort((a, b) => a - b);
        expect(rows).toEqual([1, 10]);
      });
      it("REG-B1626: a 1.00 credit on the SAME line refuses the cut", async () => {
        const s = await paidInvoice("credit-same-line", { status: "PARTIAL", paid: 5 });
        await creditNote(s, 1, [{ invoiceItemId: s.rows[0].id, amount: 1 }]);
        await refusedUntouched(s, { items: screen(s, { qty: 1 }) }, refused("CREDIT"));
      });
      it("REG-W2601: a credit memo whose item cites no line refuses a cut, never a raise", async () => {
        const s = await paidInvoice("credit-null-item", { status: "PARTIAL", paid: 50 });
        await creditNote(s, 5, [{ invoiceItemId: null, amount: 5 }]);
        // wrong value: 200, an uncited credit judged as no credit
        await refusedUntouched(s, { items: screen(s, { qty: 8 }) }, refused("CREDIT"));
        // wrong value: 409 CREDIT, a raise refused too
        await save(s, { items: screen(s, { qty: 12 }) });
        expect(Number((await read(s))!.total)).toBe(120);
      });
      it("REG-W2601: with that memo, a lower total by discount alone is refused", async () => {
        const s = await paidInvoice("credit-uncited-disc", { status: "PARTIAL", paid: 50 });
        await creditNote(s, 5);
        await refusedUntouched(s, { items: screen(s), discount: 10 }, refused("CREDIT"));
      });
      it("REG-W2601: an old line stored 10.00 where 3 x 3.33 is 9.99, sent back unchanged, is not lowered", async () => {
        const s = await paidInvoice("credit-penny", { status: "PARTIAL", paid: 5 });
        const data = { qty: 3, unitPrice: 3.33, subtotal: 10 };
        await prisma.invoiceItem.update({ where: { id: s.rows[0].id }, data });
        await prisma.invoice.update({ where: { id: s.inv.id }, data: { subtotal: 10, total: 10 } });
        await creditNote(s, 10, [{ invoiceItemId: s.rows[0].id, qty: 3, amount: 10 }]);
        await save(s, { items: screen(s, { qty: 3, unitPrice: 3.33 }), notes: "penny" });
        const after = (await read(s))!;
        expect([Number(after.total), after.notes]).toEqual([10, "penny"]);
      });
      it("REG-W2601: a live memo that cites no line lets a raise and a note through", async () => {
        const s = await paidInvoice("credit-uncited", { status: "PARTIAL", paid: 50 });
        await creditNote(s, 5);
        expect((await detail(s)).editBlocked ?? null).toBeNull(); // the screen opens
        await save(s, { items: screen(s, { qty: 12 }) });
        await save(s, { notes: "figure-free" });
        const after = (await read(s))!;
        expect([Number(after.total), after.notes]).toEqual([120, "figure-free"]);
      });
    });

    it("regulated line whose sale sits in a filed month (guard): 409 FILED_PERIOD_LOCKED, nothing written", async () => {
      const s = await paidInvoice("filed");
      const cat = await prisma.trackedCategory.create({
        data: { tenantId: s.tenantId, name: `tracked if2a ${RUN_SUFFIX}` },
      });
      await prisma.invoiceItem.update({
        where: { id: s.rows[0].id },
        data: { trackedCategoryId: cat.id },
      });
      await prisma.regulatedSalesLedger.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          entryType: "SALE",
          invoiceId: s.inv.id,
          invoiceItemId: s.rows[0].id,
          qty: 10,
          netSales: 100,
          soldAt: new Date("2031-02-10T12:00:00Z"),
          periodBucket: "2031-02",
        },
      });
      await prisma.regulatedFiling.create({
        data: {
          tenantId: s.tenantId,
          trackedCategoryId: cat.id,
          reportTemplate: "GENERIC",
          periodKey: "2031-02",
          periodStart: new Date("2031-02-01T00:00:00Z"),
          periodEnd: new Date("2031-03-01T00:00:00Z"),
          status: "LOCKED",
          rows: [],
          lockedAt: new Date("2031-03-02T00:00:00Z"),
        },
      });
      const ledgerBefore = await prisma.regulatedSalesLedger.count({
        where: { tenantId: s.tenantId },
      });
      await refusedUntouched(s, { items: screen(s, { qty: 13 }) }, { code: "FILED_PERIOD_LOCKED" });
      expect(await prisma.regulatedSalesLedger.count({ where: { tenantId: s.tenantId } })).toBe(
        ledgerBefore,
      );
      expect(await revisions(s)).toHaveLength(0);
    });

    describe("W-3638: a waiting payment stops only a cut below every live payment", () => {
      const waitingOn = async (
        label: string,
        o: { confirmed?: number; waiting: number; lines?: LineSeed[]; header?: any },
      ) => {
        const s = o.confirmed
          ? await paidInvoice(label, { ...o, status: "PARTIAL", paid: o.confirmed })
          : await seed(label, { lines: o.lines ?? [TEN], header: o.header });
        return { s, check: await pay(s, o.waiting, "PENDING") };
      };
      const preview = (s: S, dto: object) =>
        run(s.tenantId, async () =>
          invoicesService.previewEdit(
            s.inv.id,
            { expectedUpdatedAt: await token(s.inv.id), ...dto } as never,
            s.actor("TENANT_ADMIN"),
          ),
        );
      const confirm = (s: S, id: string, amount: number) =>
        run(s.tenantId, () =>
          invoicesService.updatePayment(
            s.inv.id,
            id,
            { amount, method: "CASH", status: "PAID" } as never,
            { user: s.actor("TENANT_ADMIN") } as never,
          ),
        );
      const due = async (s: S) => {
        const inv = (await read(s))!;
        return [Number(inv.total), inv.status, balance(inv)];
      };

      const TAXED: LineSeed = { ...TEN, taxRate: 0.1 };
      it.each<
        [string, Parameters<typeof waitingOn>[1], Record<string, unknown>, unknown[], unknown[]]
      >([
        ["up", { waiting: 10 }, { qty: 13 }, [130, "SENT", 130], [130, "PARTIAL", 120]],
        ["cut", { waiting: 60 }, { qty: 8 }, [80, "SENT", 80], [80, "PARTIAL", 20]],
        ["cut-to-it", { waiting: 80 }, { qty: 8 }, [80, "SENT", 80], [80, "PAID", 0]],
        [
          "part-up",
          { confirmed: 50, waiting: 10 },
          { qty: 13 },
          [130, "PARTIAL", 80],
          [130, "PARTIAL", 70],
        ],
        [
          "part-cut",
          { confirmed: 50, waiting: 10 },
          { qty: 6 },
          [60, "PARTIAL", 10],
          [60, "PAID", 0],
        ],
        [
          "taxed",
          { waiting: 88, lines: [TAXED], header: { taxAmount: 10, total: 110 } },
          { qty: 8, taxRate: 0.1 },
          [88, "SENT", 88],
          [88, "PAID", 0],
        ],
      ])(
        "%s: opens, previews, saves, then the payment is confirmed",
        async (label, o, line, saved, confirmed) => {
          const { s, check } = await waitingOn(`w-${label}`, o);
          expect(await detail(s)).toMatchObject({ editAction: "EDIT", editBlocked: null });
          const dto = { items: screen(s, line) };
          expect(await preview(s, dto)).toMatchObject({ wouldRefuse: null, totalAfter: saved[0] });
          await save(s, dto);
          expect(await due(s)).toEqual(saved);
          await save(s, dto);
          expect(await due(s)).toEqual(saved);
          await confirm(s, check.id, o.waiting);
          expect(await due(s)).toEqual(confirmed);
        },
      );

      it.each([
        ["part", { confirmed: 50, waiting: 10 }, 5.5],
        ["whole", { waiting: 100 }, 8],
      ])("%s: a cut below every live payment is PENDING_PAYMENT", async (label, o, unitPrice) => {
        const { s } = await waitingOn(`w-below-${label}`, o);
        const dto = { items: screen(s, { unitPrice }) };
        expect(await preview(s, dto)).toMatchObject({ wouldRefuse: "PENDING_PAYMENT" });
        await refusedUntouched(s, dto, refused("PENDING_PAYMENT"));
      });

      it("50.00 confirmed, 10.00 waiting, cut to 40.00: the waiting payment is the answer, no credit memo beside it", async () => {
        const { s } = await waitingOn("w-below-paid", { confirmed: 50, waiting: 10 });
        const dto = { items: screen(s, { qty: 4 }) };
        expect(await preview(s, dto)).toMatchObject({
          wouldRefuse: "PENDING_PAYMENT",
          route: "in_place",
        });
        // the save names the confirmed money first, as on master
        await refusedUntouched(s, dto, { code: "INVOICE_TOTAL_BELOW_PAID" });
      });

      /** 80.00 after 20.00 off the line, a check of 80.00 waiting, then Adjust prices to 9.00 a piece: 70.00. */
      const adjusted = (label: string) => {
        const line = { qty: 10, unitPrice: 9, discount: 20, subtotal: 70 } as LineSeed;
        return waitingOn(label, { waiting: 80, lines: [line] });
      };
      it.each([
        ["up, still below it", { unitPrice: 7.5 }, 75],
        ["the same total without the line's discount", { unitPrice: 7 }, 70],
      ])("80.00 waiting on 70.00, %s: refused, and it still confirms", async (_n, line, total) => {
        const { s, check } = await adjusted(`w-adj-${total}`);
        const dto = { items: screen(s, line) };
        expect(await preview(s, dto)).toMatchObject({
          wouldRefuse: "PENDING_PAYMENT",
          totalAfter: total,
        });
        await refusedUntouched(s, dto, refused("PENDING_PAYMENT"));
        await confirm(s, check.id, 80);
      });
      it("80.00 waiting on 70.00, the same total with its discount kept: saves, and it still confirms", async () => {
        const { s, check } = await adjusted("w-adj-kept");
        const dto = { items: screen(s, { qty: 9, unitPrice: 10, discount: 20 }) };
        expect(await preview(s, dto)).toMatchObject({ wouldRefuse: null, totalAfter: 70 });
        await save(s, dto);
        expect((await read(s))!.items.map((l) => Number(l.qty))).toEqual([9]);
        await confirm(s, check.id, 80);
      });

      it("a voided payment is not counted, and a page opened before a confirmation is stale", async () => {
        const { s, check } = await waitingOn("w-void", { waiting: 30 });
        const other = await pay(s, 70, "PENDING");
        const dto = { items: screen(s, { qty: 4 }) };
        await refusedUntouched(s, dto, refused("PENDING_PAYMENT"));
        await prisma.invoicePayment.update({ where: { id: other.id }, data: { status: "VOID" } });
        await save(s, dto);
        expect(await due(s)).toEqual([40, "SENT", 40]);
        const opened = await token(s.inv.id);
        await confirm(s, check.id, 30);
        await refusedUntouched(
          s,
          { items: screen(s, { qty: 5 }), expectedUpdatedAt: opened },
          { code: "INVOICE_STALE" },
        );
        expect(await due(s)).toEqual([40, "PARTIAL", 10]);
      });
    });

    describe("guards: each refuses with today's reason", () => {
      it.each(["CARD", "CASH"])(
        "open %s request no longer refuses, and stays open",
        async (kind) => {
          const s = await paidInvoice(`g-req-${kind}`, { status: "PARTIAL", paid: 50 });
          const request = await prisma.buyerPaymentRequest.create({
            data: {
              tenantId: s.tenantId,
              customerId: s.customerId,
              kind: kind as any,
              status: "PENDING",
              amount: 50,
            },
          });
          await save(s, { items: screen(s, { qty: 13 }) });
          expect(Number((await read(s))!.total)).toBe(130);
          expect(
            await prisma.buyerPaymentRequest.findUnique({ where: { id: request.id } }),
          ).toEqual(request);
        },
      );
      it("written off and void", async () => {
        for (const st of ["WRITTEN_OFF", "VOID"] as const) {
          const s = await seed(`g-${st}`, { status: st, lines: [TEN] });
          await switchOn(s);
          await refusedUntouched(s, { notes: "x" }, refused(st));
        }
      });
      it("unit line", async () => {
        const unitLine: LineSeed = {
          qty: 24,
          boxes: 2,
          pieces: 0,
          unitsPerBox: 12,
          unitLabel: "Case",
          unitPrice: 50,
          subtotal: 100,
        };
        const s = await paidInvoice("g-unit", { lines: [unitLine] });
        await refusedUntouched(
          s,
          { items: screen(s, { boxes: undefined, pieces: undefined, qty: 2, unitPrice: 60 }) },
          refused("UNIT_LINE"),
        );
      });
      it("issue date and deposit", async () => {
        const s = await paidInvoice("g-dates");
        await refusedUntouched(s, { issueDate: "2031-01-02", notes: "x" }, refused("ISSUE_DATE"));
        await refusedUntouched(s, { depositPercent: 50, notes: "x" }, refused("DEPOSIT"));
      });
      it("W-1761: a delivered order and its one invoice, totals equal, paid in full: the detail never says PART_OF_ORDER", async () => {
        const s = await paidInvoice("g-whole", { withOrder: true });
        const line = await prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId!,
            productId: s.product.id,
            qty: 10,
            deliveredQty: 10,
            invoicedQty: 10,
            unitPrice: 10,
            subtotal: 100,
            status: "DELIVERED",
          },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { orderItemId: line.id },
        });
        await prisma.order.update({ where: { id: s.orderId! }, data: { deliveredAt: new Date() } });
        expect((await detail(s)).editBlocked?.reason).not.toBe("PART_OF_ORDER");
      });
      it("W-1761: a paid invoice that covers its whole order, order reopened after delivery: Edit opens (W-3773)", async () => {
        const s = await paidInvoice("g-reopen", { withOrder: true });
        const line = await prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId!,
            productId: s.product.id,
            qty: 10,
            deliveredQty: 10,
            invoicedQty: 10,
            unitPrice: 10,
            subtotal: 100,
          },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { orderItemId: line.id },
        });
        await prisma.order.update({
          where: { id: s.orderId! },
          data: { status: "PENDING", deliveredAt: null },
        });
        expect(await detail(s)).toMatchObject({ editAction: "EDIT", editBlocked: null });
      });
      it("W-1761: prepaid, part delivered, never reopened: still PART_OF_ORDER", async () => {
        const s = await paidInvoice("g-prepaid-part", { withOrder: true });
        const line = await prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId!,
            productId: s.product.id,
            qty: 10,
            deliveredQty: 4,
            invoicedQty: 10,
            unitPrice: 10,
            subtotal: 100,
          },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { orderItemId: line.id },
        });
        await prisma.order.update({
          where: { id: s.orderId! },
          data: { status: "PARTIALLY_DELIVERED", deliveredAt: null },
        });
        expect((await detail(s)).editBlocked).toMatchObject({ reason: "PART_OF_ORDER" });
      });
      it("W-1761: prepaid, part delivered, the undelivered rest struck off: still PART_OF_ORDER", async () => {
        const s = await paidInvoice("g-struck", { withOrder: true });
        const mk = (qty: number, deliveredQty: number, status: "PENDING" | "CANCELLED") =>
          prisma.orderItem.create({
            data: {
              tenantId: s.tenantId,
              orderId: s.orderId!,
              productId: s.product.id,
              qty,
              deliveredQty,
              invoicedQty: deliveredQty,
              unitPrice: 10,
              subtotal: qty * 10,
              status,
            },
          });
        const line = await mk(4, 4, "PENDING");
        await mk(6, 0, "CANCELLED");
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { orderItemId: line.id },
        });
        await prisma.order.update({
          where: { id: s.orderId! },
          data: { status: "PARTIALLY_DELIVERED", deliveredAt: null },
        });
        expect((await detail(s)).editBlocked).toMatchObject({ reason: "PART_OF_ORDER" });
      });
      it("W-1761: never delivered, every line at qty 0: not read as reopened", async () => {
        const s = await paidInvoice("g-zero", { withOrder: true });
        const line = await prisma.orderItem.create({
          data: {
            tenantId: s.tenantId,
            orderId: s.orderId!,
            productId: s.product.id,
            qty: 0,
            deliveredQty: 0,
            invoicedQty: 0,
            unitPrice: 10,
            subtotal: 0,
          },
        });
        await prisma.invoiceItem.update({
          where: { id: s.rows[0].id },
          data: { orderItemId: line.id },
        });
        await prisma.order.update({
          where: { id: s.orderId! },
          data: { status: "CONFIRMED", deliveredAt: null },
        });
        expect((await detail(s)).editBlocked?.reason).not.toBe("ORDER_REOPENED_AFTER_PAYMENT");
      });
      it("part of an order: the detail says PART_OF_ORDER; the save is refused ORDER_LINKED (today's save reason)", async () => {
        // an undelivered order (no deliveredAt) whose invoice holds a live payment: orderReachOf => PART
        const s = await paidInvoice("g-part", { status: "PARTIAL", paid: 50, withOrder: true });
        await prisma.order.update({
          where: { id: s.orderId! },
          data: { status: "CONFIRMED", deliveredAt: null },
        });
        expect((await detail(s)).editBlocked).toMatchObject({
          reason: "PART_OF_ORDER",
          orderId: s.orderId,
        });
        await refusedUntouched(s, { notes: "x" }, refused("ORDER_LINKED"));
      });
    });

    it("two saves with the same token (guard): one 200, one 409 INVOICE_STALE; no token: 409 INVOICE_STALE", async () => {
      const s = await paidInvoice("token");
      const t = await token(s.inv.id);
      const body = (q: number) => ({ expectedUpdatedAt: t, items: screen(s, { qty: q }) });
      await run(s.tenantId, () =>
        invoicesService.update(s.inv.id, body(13) as never, s.actor("TENANT_ADMIN")),
      );
      await expect(
        run(s.tenantId, () =>
          invoicesService.update(s.inv.id, body(14) as never, s.actor("TENANT_ADMIN")),
        ),
      ).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
      await expect(
        save(s, { items: screen(s, { qty: 15 }) }, "TENANT_ADMIN", false),
      ).rejects.toMatchObject({ response: { code: "INVOICE_STALE" } });
    });

    it("switch turned off after the detail read: the save is 409 PAID", async () => {
      const s = await paidInvoice("off-after-read");
      expect((await detail(s)).editAction).toBe("EDIT");
      await prisma.systemConfig.updateMany({
        where: { tenantId: s.tenantId, key: SWITCH },
        data: { value: "false" },
      });
      // wrong value: 200
      await refusedUntouched(s, { items: screen(s, { qty: 13 }) }, refused("PAID"));
    });

    describe("switch off (guard): today's answers", () => {
      it("a PAID or PART-PAID invoice answers as today", async () => {
        const paid = await paidInvoice("off-paid", { off: true });
        await refusedUntouched(paid, { items: screen(paid, { qty: 13 }) }, refused("PAID"));
        await refusedUntouched(paid, { notes: "x" }, refused("PAID"));
        const part = await paidInvoice("off-part", { status: "PARTIAL", paid: 60, off: true });
        await refusedUntouched(part, { items: screen(part, { qty: 8 }) }, refused("PAID"));
        expect((await read(paid))!.paidAt?.toISOString()).toBe(PAID_AT.toISOString());
        expect((await detail(paid)).editBlocked).toMatchObject({ reason: "PAID" });
      });
      it("a credit note citing a line still refuses a money edit CREDIT on a SENT invoice, whatever the line", async () => {
        const s = await seed("off-credit", { status: "SENT", lines: [TEN] });
        // IF-2a: no row now means on, so the off case stores the opt-out.
        await prisma.systemConfig.create({
          data: { tenantId: s.tenantId, key: SWITCH, value: "false" },
        });
        await creditNote(s, 20, [{ invoiceItemId: s.rows[0].id, qty: 2, amount: 20 }]);
        await refusedUntouched(s, { items: screen(s, { qty: 12 }) }, refused("CREDIT"));
      });
      it("draft cut below what is paid: 409 INVOICE_TOTAL_BELOW_PAID, today's exact message plus paid, newTotal, excess", async () => {
        const s = await paidInvoice("off-draft", { status: "DRAFT", paid: 100, off: true });
        // wrong value: a changed message or status
        await refusedUntouched(
          s,
          { items: screen(s, { qty: 8 }) },
          {
            code: "INVOICE_TOTAL_BELOW_PAID",
            message:
              "This change would take the invoice total ($80.00) below the $100.00 already paid or credited. Remove the credit first, or change the lines or discount.",
            paid: 100,
            newTotal: 80,
            excess: 20,
          },
        );
        expect((await read(s))!.status).toBe("DRAFT");
      });
    });
  },
);
