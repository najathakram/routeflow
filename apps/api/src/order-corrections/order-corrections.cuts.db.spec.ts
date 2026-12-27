/**
 * W-1726 PR2, the script's `cut` op against a real Postgres, through the REAL script-only module: the dry run is the app's
 * own edit (the draft's void included) rolled back, and apply writes only when those figures equal the plan's expectAfter.
 * The server's own void refusals are `delivered-line-correction.void-draft.db.spec.ts`. Acme figures only.
 *
 * Collected only by jest.db.config.js. SAFETY: one throwaway `qa-w1726c-<run>` tenant approved by `assertTestTenant`.
 */
import "reflect-metadata";
import { randomUUID } from "crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { OrdersService } from "../orders/orders.service";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { OrderCorrectionsModule } from "./order-corrections.module";
import { OrderCorrectionsService } from "./order-corrections.service";
import { parsePlan, type Figures, type Plan, type PlanOp } from "./order-corrections.plan";
import type { JwtPayload } from "../auth/jwt-payload.interface";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);

interface InvSpec {
  status: "PAID" | "DRAFT";
  qty: number;
  unitPrice?: number;
  cash?: number;
  credit?: number;
}

describeDb("W-1726 apply corrections: cut a line to what its paid invoice bills", () => {
  let moduleRef: TestingModule;
  let prisma: PrismaService;
  let ctx: TenantContextService;
  let svc: OrderCorrectionsService;
  let tenantId = "";
  let adminId = "";
  let actor: JwtPayload;
  let seq = 0;

  beforeAll(async () => {
    requireLocalDatabaseUrl();
    process.env.JWT_SECRET = "test-only-order-corrections-cuts-db-spec-secret-0123456789abcdef";
    process.env.JWT_REFRESH_SECRET = "test-only-order-corrections-cuts-db-spec-refresh-012345678";
    moduleRef = await Test.createTestingModule({ imports: [OrderCorrectionsModule] }).compile();
    await moduleRef.init();
    prisma = moduleRef.get(PrismaService);
    ctx = moduleRef.get(TenantContextService);
    svc = moduleRef.get(OrderCorrectionsService);
    const slug = assertTestTenant(`qa-w1726c-${RUN}`, "order-corrections.cuts.db.spec.ts");
    tenantId = (
      await prisma.tenant.create({
        data: { slug, name: `Acme ${slug}`, status: "ACTIVE" } as never,
      })
    ).id;
    adminId = (
      await prisma.user.create({
        data: {
          email: `admin-${RUN}@example.test`,
          username: `admin-${RUN}`,
          role: "TENANT_ADMIN",
          tenantId,
        } as never,
      })
    ).id;
    actor = (await svc.actorFor({ tenantId, actorUserId: adminId }))!;
  }, 120_000);

  afterAll(async () => {
    await moduleRef?.close();
  });

  /** One office-delivered line of `qty` at 10.00, and the invoices that bill it. */
  async function world(invoices: InvSpec[], qty = 40, invoiced = qty) {
    seq += 1;
    const buyer = await prisma.user.create({
      data: {
        email: `c${seq}-${RUN}@example.test`,
        username: `c${seq}-${RUN}`,
        role: "CUSTOMER",
        tenantId,
      } as never,
    });
    const customer = await prisma.customer.create({
      data: {
        userId: buyer.id,
        businessName: "Acme Retail",
        contactName: "Tester",
        tenantId,
      } as never,
    });
    const product = await prisma.product.create({
      data: {
        tenantId,
        name: `acme cola ${RUN}-${seq}`,
        unit: "ea",
        pricePerUnit: "10.00",
        currentStock: "90",
      } as never,
    });
    const total = (qty * 10).toFixed(2);
    const order: any = await prisma.order.create({
      data: {
        tenantId,
        customerId: customer.id,
        status: "PARTIALLY_DELIVERED" as never,
        subtotal: total,
        total,
        lineItems: {
          create: [
            {
              tenantId,
              productId: product.id,
              qty,
              deliveredQty: qty,
              invoicedQty: invoiced,
              unitPrice: "10.00",
              subtotal: total,
            },
          ],
        },
      } as never,
      include: { lineItems: true },
    });
    const line = order.lineItems[0];
    await prisma.deliveryMutation.create({
      data: {
        orderId: order.id,
        orderItemId: line.id,
        productId: product.id,
        type: "DELIVERED",
        quantityDelivered: qty,
        note: "OFFICE_MARKED",
        tenantId,
      } as never,
    });
    const ids: string[] = [];
    for (const s of invoices) {
      seq += 1;
      const price = s.unitPrice ?? 10;
      const sum = (s.qty * price).toFixed(2);
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId: customer.id,
          orderId: order.id,
          invoiceNumber: `INV-ACME-${RUN}-${seq}`,
          status: s.status as never,
          subtotal: sum,
          total: sum,
          items: {
            create: [
              {
                tenantId,
                orderItemId: line.id,
                productId: product.id,
                description: "acme cola",
                qty: s.qty,
                unitPrice: price.toFixed(2),
                subtotal: sum,
              },
            ],
          } as never,
        } as never,
      });
      ids.push(inv.id);
      for (const [amount, method] of [
        [s.cash, "CASH"],
        [s.credit, "CREDIT_NOTE"],
      ] as const)
        if (amount)
          await prisma.invoicePayment.create({
            data: {
              tenantId,
              invoiceId: inv.id,
              amount: amount.toFixed(2),
              method: method as never,
              status: "PAID" as never,
            } as never,
          });
    }
    return { orderId: order.id as string, lineId: line.id as string, invoices: ids };
  }
  type World = Awaited<ReturnType<typeof world>>;

  /** Shape A: line 40, I1 PAID bills 20, I2 the unsent DRAFT bills 20. */
  const shapeA = (paid: Partial<InvSpec> = {}) =>
    world([
      { status: "PAID", qty: 20, cash: 200, ...paid },
      { status: "DRAFT", qty: 20 },
    ]);
  /** Shape C1: line 201, the PAID invoice bills 200. */
  const shapeC1 = () => world([{ status: "PAID", qty: 200, cash: 2000 }], 201, 200);

  const plan = (ops: PlanOp[]): Plan => ({
    tenantId,
    actorUserId: adminId,
    reason: "acme cut to billed",
    ops,
  });
  const readNow = (op: PlanOp) => ctx.run(tenantId, async () => (await svc.read(op)).figures);
  const cutOf = (w: World, toQty: number, voidDraftId?: string): PlanOp => ({
    id: "C1",
    kind: "cut",
    orderId: w.orderId,
    lineId: w.lineId,
    toQty,
    voidDraftId,
    expectBefore: undefined as never,
    expectAfter: undefined as never,
  });

  /**
   * The plan a person writes: expectBefore is what the script reads now; expectAfter cuts the line and the order and keeps
   * every invoice. The figures the server decides (delivered, stock, row counts) are copied from the first dry run.
   */
  async function planned(
    w: World,
    toQty: number,
    voidDraftId?: string,
    otherLines = 0,
  ): Promise<PlanOp> {
    const op = cutOf(w, toQty, voidDraftId);
    const before = await readNow(op);
    const guess: Figures = {
      ...before,
      order: { total: (toQty * 10 + otherLines).toFixed(2) },
      line: { ...before.line!, qty: toQty, invoicedQty: toQty },
      invoices: before.invoices.map((i) => (i.id === voidDraftId ? { ...i, status: "VOID" } : i)),
    };
    op.expectBefore = before;
    op.expectAfter = guess;
    const [first] = await svc.check(plan([op]), actor);
    if (first.preview) {
      const { line, stock, commissionRows, ledgerRows } = first.preview;
      op.expectAfter = {
        ...guess,
        line: { ...guess.line!, deliveredQty: line!.deliveredQty },
        stock,
        commissionRows,
        ledgerRows,
      };
    }
    return op;
  }

  const rowsOf = async (orderId: string) => ({
    order: await prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
    lines: await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    invoices: await prisma.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
    payments: await prisma.invoicePayment.findMany({
      where: { invoice: { orderId } },
      orderBy: { id: "asc" },
    }),
    revisions: await prisma.orderRevision.count({ where: { orderId } }),
    movements: await prisma.stockMovement.count({ where: { tenantId } }),
    audits: await prisma.auditLog.count({ where: { tenantId } }),
    outbound:
      (await prisma.emailDelivery.count({ where: { tenantId } })) +
      (await prisma.message.count({ where: { tenantId } })),
  });
  /** The in-place rebuild rewrites a paid invoice's row, so only its `updatedAt` may move. */
  const money = ({ updatedAt: _updatedAt, ...rest }: { updatedAt: Date }) => rest;
  const applied = (orderId: string) =>
    prisma.auditLog.findMany({
      where: { tenantId, action: "ORDER_CORRECTION_APPLIED", entityId: orderId },
    });
  const refusedUntouched = async (w: World, op: PlanOp, why: RegExp) => {
    const before = await rowsOf(w.orderId);
    const [report] = await svc.check(plan([op]), actor);
    expect(report.state).toBe("refuse");
    expect(report.why).toMatch(/^not cut: .*; nothing was voided$/);
    expect(report.why).toMatch(why);
    await expect(svc.apply(plan([op]), actor)).rejects.toThrow(/REFUSED before any write: op C1/);
    expect(await rowsOf(w.orderId)).toEqual(before);
  };

  it("shape A: one cut op voids the draft and cuts the line; the paid invoice is unchanged, one audit row", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    // the written plan file reads back as the same op
    expect(parsePlan(JSON.stringify(plan([{ ...op, billOnly: false } as never]))).ops[0]).toEqual(
      op,
    );
    const before = await rowsOf(w.orderId);
    expect(await svc.apply(plan([op]), actor, "sha-test")).toEqual({
      applied: ["C1"],
      alreadyApplied: [],
    });
    const rows = await rowsOf(w.orderId);
    const byId = (id: string) => rows.invoices.find((i) => i.id === id)!;
    expect(byId(w.invoices[1]).status).toBe("VOID");
    expect(money(byId(w.invoices[0]))).toEqual(
      money(before.invoices.find((i) => i.id === w.invoices[0])!),
    );
    expect(rows.payments).toEqual(before.payments);
    expect([Number(rows.lines[0].qty), Number(rows.lines[0].invoicedQty)]).toEqual([20, 20]);
    expect(Number(rows.order.total)).toBe(200);
    expect(rows.outbound).toBe(before.outbound);
    const audit = await applied(w.orderId);
    expect(audit).toHaveLength(1);
    expect(audit[0].meta).toMatchObject({
      kind: "cut",
      lineId: w.lineId,
      voidDraftId: w.invoices[1],
    });
    // eslint-disable-next-line no-console
    console.log(`W-1726 PR2 observed shape A: ${JSON.stringify(op.expectAfter)}`);
    // the same plan again writes nothing
    expect(await svc.apply(plan([op]), actor)).toEqual({ applied: [], alreadyApplied: ["C1"] });
    expect(await rowsOf(w.orderId)).toEqual(rows);
  }, 120_000);

  it("shape C1: a cut alone, 201 to 200; the invoice is unchanged", async () => {
    const w = await shapeC1();
    const op = await planned(w, 200);
    const before = await rowsOf(w.orderId);
    expect((await svc.apply(plan([op]), actor)).applied).toEqual(["C1"]);
    const rows = await rowsOf(w.orderId);
    expect(rows.invoices.map(money)).toEqual(before.invoices.map(money));
    expect(Number(rows.lines[0].qty)).toBe(200);
    // eslint-disable-next-line no-console
    console.log(`W-1726 PR2 observed shape C1: ${JSON.stringify(op.expectAfter)}`);
  }, 120_000);

  it("a dry run of shape A shows invoiced, delivered and stock figures read on the tx, and changes no row", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    const before = await rowsOf(w.orderId);
    const [report] = await svc.check(plan([op]), actor);
    expect(report.state).toBe("apply");
    expect(report.reading.figures.line).toMatchObject({ qty: 40, invoicedQty: 40 });
    expect(report.preview!.line).toMatchObject({ qty: 20, invoicedQty: 20 });
    expect(report.preview!.stock! - report.reading.figures.stock!).toBe(20); // the cut units go back
    expect(await rowsOf(w.orderId)).toEqual(before);
  }, 120_000);

  it("a preview that differs from expectAfter writes nothing", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    op.expectAfter = { ...op.expectAfter, stock: op.expectAfter.stock! + 1 };
    await refusedUntouched(w, op, /\(d\) the preview's figures differ/);
  }, 120_000);

  it("shape A with the paid invoice priced under the order: the server refuses on the dry run and the draft stays", async () => {
    const w = await shapeA({ unitPrice: 9.5, cash: 190 });
    const op = await planned(w, 20, w.invoices[1]);
    await refusedUntouched(w, op, /issued invoice would cost more/);
  }, 120_000);

  it("refuses a toQty that is not what the invoice bills, or not below the line's qty", async () => {
    const w = await shapeC1();
    await refusedUntouched(w, await planned(w, 199), /toQty is not the line's invoicedQty 200/);
    await refusedUntouched(w, await planned(w, 201), /toQty is not below the line's qty 201/);
    const a = await shapeA();
    await refusedUntouched(a, await planned(a, 25, a.invoices[1]), /not cut/);
  }, 120_000);

  it.each([
    ["part paid", { cash: 100 }],
    ["paid in part by credit memo", { cash: 150, credit: 50 }],
  ])(
    "refuses an invoice %s",
    async (_name, paid) => {
      const w = await shapeA(paid);
      await refusedUntouched(w, await planned(w, 20, w.invoices[1]), /not paid in full by cash/);
    },
    120_000,
  );

  it("a draft created after the plan was written stops the cut before any write", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    const extra = await prisma.invoice.create({
      data: {
        tenantId,
        customerId: (await prisma.order.findUniqueOrThrow({ where: { id: w.orderId } })).customerId,
        orderId: w.orderId,
        invoiceNumber: `INV-ACME-${RUN}-late`,
        status: "DRAFT" as never,
        subtotal: "0.00",
        total: "0.00",
      } as never,
    });
    await refusedUntouched(w, op, new RegExp(`invoice ${extra.id} is not listed`));
  }, 120_000);

  /** Runs `around` in place of the edit for the real write only (the dry runs pass through). */
  const atTheWrite = (around: (write: () => Promise<any>) => Promise<any>) => {
    const orders = moduleRef.get(OrdersService);
    const real = orders.updateOrderItems.bind(orders);
    return jest.spyOn(orders, "updateOrderItems").mockImplementation((...args: any[]) => {
      const write = () => (real as any)(...args);
      return args[3]?.correction?.dryRun ? write() : around(write);
    });
  };
  /** The rows as they were just before the write, after `change`: the refused write must leave exactly these. */
  const refusedAtTheWrite = async (change: (w: World) => Promise<unknown>, why: RegExp) => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    let before: Awaited<ReturnType<typeof rowsOf>>;
    const spy = atTheWrite(async (write) => {
      await change(w);
      before = await rowsOf(w.orderId);
      return write();
    });
    const result = await svc.apply(plan([op]), actor).finally(() => spy.mockRestore());
    expect(result.applied).toEqual([]);
    expect(result.stopped).toMatchObject({ id: "C1", nothingWritten: true });
    expect(result.stopped!.why).toMatch(why);
    expect(await rowsOf(w.orderId)).toEqual(before!);
  };

  it("a payment voided between judging and writing: nothing is written", async () => {
    await refusedAtTheWrite(async (w) => {
      await prisma.invoicePayment.updateMany({
        where: { invoiceId: w.invoices[0] },
        data: { status: "VOID" as never },
      });
      await prisma.invoice.update({
        where: { id: w.invoices[0] },
        data: { status: "SENT" as never },
      });
    }, /not cut: .*not paid in full by cash.*nothing was voided/);
  }, 120_000);

  it("the draft sent between judging and writing: the true reason, nothing is written", async () => {
    await refusedAtTheWrite(
      (w) => prisma.invoice.update({ where: { id: w.invoices[1] }, data: { sentAt: new Date() } }),
      /^not cut: the invoice was sent; nothing was voided$/,
    );
  }, 120_000);

  it("an unrelated mail during the write: the cut is saved, recorded and warned about", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    const spy = atTheWrite(async (write) => {
      const out = await write();
      await prisma.emailDelivery.create({
        data: { tenantId, kind: "acme", toAddress: "someone@example.test" } as never,
      });
      return out;
    });
    const result = await svc.apply(plan([op]), actor).finally(() => spy.mockRestore());
    expect(result.applied).toEqual(["C1"]);
    expect(result.stopped).toBeUndefined();
    expect(result.warnings).toEqual([expect.stringContaining("the cut IS saved")]);
    expect(await applied(w.orderId)).toHaveLength(1);
  }, 120_000);

  it("two runs at once cut once", async () => {
    const w = await shapeA();
    const op = await planned(w, 20, w.invoices[1]);
    const runs = await Promise.allSettled([
      svc.apply(plan([op]), actor),
      svc.apply(plan([op]), actor),
    ]);
    const results = runs.map((r) => (r.status === "fulfilled" ? r.value : r.reason));
    expect(results.flatMap((r) => r.applied)).toEqual(["C1"]);
    const loser = results.find((r) => r.applied.length === 0)!;
    expect(loser.stopped).toBeUndefined();
    expect(loser.alreadyApplied).toEqual(["C1"]);
    expect(loser.warnings).toEqual(["op C1: another run did this already"]);
    expect(await applied(w.orderId)).toHaveLength(1);
    expect(Number((await rowsOf(w.orderId)).lines[0].qty)).toBe(20);
  }, 120_000);

  it("W-3286 T8: cutting another line of a paid invoice keeps the wording of the line it was sent with", async () => {
    const w = await shapeC1();
    const cola = await prisma.product.create({
      data: {
        tenantId,
        name: "Acme Cola",
        unit: "ea",
        pricePerUnit: "5.00",
        currentStock: "90",
      } as never,
    });
    const other = await prisma.orderItem.create({
      data: {
        tenantId,
        orderId: w.orderId,
        productId: cola.id,
        qty: 10,
        deliveredQty: 10,
        invoicedQty: 10,
        unitPrice: "5.00",
        subtotal: "50.00",
      } as never,
    });
    await prisma.deliveryMutation.create({
      data: {
        orderId: w.orderId,
        orderItemId: other.id,
        productId: cola.id,
        type: "DELIVERED",
        quantityDelivered: 10,
        note: "OFFICE_MARKED",
        tenantId,
      } as never,
    });
    await prisma.invoiceItem.create({
      data: {
        tenantId,
        invoiceId: w.invoices[0],
        orderItemId: other.id,
        productId: cola.id,
        description: "Acme Cola 2024",
        qty: 10,
        unitPrice: "5.00",
        subtotal: "50.00",
      } as never,
    });
    await prisma.order.update({
      where: { id: w.orderId },
      data: { subtotal: "2060.00", total: "2060.00" },
    });
    await prisma.invoice.update({
      where: { id: w.invoices[0] },
      data: { subtotal: "2050.00", total: "2050.00" },
    });
    await prisma.invoicePayment.updateMany({
      where: { invoiceId: w.invoices[0] },
      data: { amount: "2050.00" },
    });
    const op = await planned(w, 200, undefined, 50);
    expect((await svc.apply(plan([op]), actor)).applied).toEqual(["C1"]);
    const kept = await prisma.invoiceItem.findMany({
      where: { invoiceId: w.invoices[0], orderItemId: other.id },
    });
    expect(kept.map((i) => [i.description, Number(i.subtotal)])).toEqual([["Acme Cola 2024", 50]]);
  }, 120_000);
});
