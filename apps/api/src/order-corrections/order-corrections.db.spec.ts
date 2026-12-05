/**
 * B1659 owner-decided corrections (Amendment 1), the script's core against a real Postgres (throwaway
 * `qa-b1659-apply-<run>` tenant approved by `assertTestTenant`, DB lane). The REAL script-only module
 * (`OrderCorrectionsModule`) is built, so every write goes through the app's own `InvoicesService.resyncOrderInvoicesForEdit`
 * and `OrdersService.updateOrderItems`. Dummy data only ("acme" placeholders, invented figures).
 * T6 (guards) is unit: `order-corrections.guard.spec.ts`.
 */
import "reflect-metadata";
import { randomUUID } from "crypto";
import { Test, TestingModule } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { FeatureConfigService } from "../billing/feature-config.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { describeDb, requireLocalDatabaseUrl } from "../common/testing/db-spec";
import { CORRECT_ISSUED_KEY } from "../invoices/invoice-edit-policy";
import { OrderCorrectionsModule } from "./order-corrections.module";
import { OrderCorrectionsService } from "./order-corrections.service";
import type { Figures, Plan, PlanOp } from "./order-corrections.plan";
import type { JwtPayload } from "../auth/jwt-payload.interface";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
const FEE = "Card processing fee";

describeDb(
  "B1659 apply corrections (restate the order's fee line onto its invoice) - real Postgres",
  () => {
    let moduleRef: TestingModule;
    let prisma: PrismaService;
    let ctx: TenantContextService;
    let svc: OrderCorrectionsService;
    let features: FeatureConfigService;
    let tenantId = "";
    let customerId = "";
    let adminId = "";
    let actor: JwtPayload;
    let seq = 0;
    const orderIds: string[] = [];
    const productIds: string[] = [];

    beforeAll(async () => {
      requireLocalDatabaseUrl();
      process.env.JWT_SECRET = "test-only-order-corrections-db-spec-secret-0123456789abcdef";
      process.env.JWT_REFRESH_SECRET =
        "test-only-order-corrections-db-spec-refresh-0123456789abcdef";
      moduleRef = await Test.createTestingModule({ imports: [OrderCorrectionsModule] }).compile();
      await moduleRef.init();
      prisma = moduleRef.get(PrismaService);
      ctx = moduleRef.get(TenantContextService);
      svc = moduleRef.get(OrderCorrectionsService);
      features = moduleRef.get(FeatureConfigService);
      const slug = assertTestTenant(`qa-b1659-apply-${RUN}`, "order-corrections.db.spec.ts");
      tenantId = (
        await prisma.tenant.create({
          data: { slug, name: `Acme ${slug}`, status: "ACTIVE" } as never,
        })
      ).id;
      const user = (role: string, tag: string) =>
        prisma.user.create({
          data: {
            email: `${tag}-${RUN}@example.test`,
            username: `${tag}-${RUN}`,
            role,
            tenantId,
          } as never,
        });
      adminId = (await user("TENANT_ADMIN", "admin")).id;
      const buyer = await user("CUSTOMER", "buyer");
      customerId = (
        await prisma.customer.create({
          data: {
            userId: buyer.id,
            businessName: "Acme Retail",
            contactName: "Tester",
            tenantId,
          } as never,
        })
      ).id;
      actor = (await svc.actorFor({ tenantId, actorUserId: adminId }))!;
    }, 120_000);

    afterAll(async () => {
      const where = { tenantId };
      const q = (p: Promise<unknown>) => p.catch(() => undefined);
      await q(prisma.auditLog.deleteMany({ where }));
      await q(prisma.invoicePayment.deleteMany({ where }));
      await q(prisma.invoiceItem.deleteMany({ where }));
      await q(prisma.invoice.deleteMany({ where }));
      await q(prisma.orderRevision.deleteMany({ where: { orderId: { in: orderIds } } }));
      await q(prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } }));
      await q(prisma.order.deleteMany({ where: { id: { in: orderIds } } }));
      await q(prisma.stockMovement.deleteMany({ where: { productId: { in: productIds } } }));
      await q(prisma.product.deleteMany({ where: { id: { in: productIds } } }));
      await q(prisma.customer.deleteMany({ where }));
      await q(prisma.user.deleteMany({ where }));
      await q(prisma.tenant.deleteMany({ where: { id: tenantId } }));
      await moduleRef?.close();
    }, 120_000);

    const product = async () => {
      seq += 1;
      const p = await prisma.product.create({
        data: {
          tenantId,
          name: `acme cola ${RUN}-${seq}`,
          unit: "ea",
          pricePerUnit: "10.00",
          currentStock: "500",
        } as never,
      });
      productIds.push(p.id);
      return p.id;
    };

    /**
     * A delivered order of one product line (10 x 10.00, billed) and one unlisted fee line (1 x 3.20, invoicedQty 0), whose
     * ONE issued invoice bills the product line only, part-paid 40.00. Options seed the refusal shapes.
     */
    async function seedFeeOrder(
      opts: {
        feeName?: string;
        feeTax?: boolean;
        secondInvoice?: boolean;
        otherLinePrice?: string;
        handLine?: boolean;
      } = {},
    ) {
      const p = await product();
      const linePrice = opts.otherLinePrice ?? "10.00";
      const lineTotal = (10 * Number(linePrice)).toFixed(2);
      const orderTotal = (Number(lineTotal) + 3.2).toFixed(2);
      const o = await prisma.order.create({
        data: {
          tenantId,
          customerId,
          status: "DELIVERED" as never,
          subtotal: orderTotal,
          total: orderTotal,
          lineItems: {
            create: [
              {
                tenantId,
                productId: p,
                qty: 10,
                invoicedQty: 10,
                deliveredQty: 10,
                unitPrice: linePrice,
                subtotal: lineTotal,
              },
              {
                tenantId,
                name: opts.feeName ?? FEE,
                qty: 1,
                invoicedQty: 0,
                deliveredQty: 1,
                unitPrice: "3.20",
                subtotal: "3.20",
                ...(opts.feeTax ? { taxRate: "0.1" } : {}),
              },
            ],
          },
        } as never,
        include: { lineItems: true },
      });
      orderIds.push(o.id);
      const product_ = o.lineItems.find((l: any) => l.productId === p)!;
      const fee = o.lineItems.find((l: any) => l.productId == null)!;
      seq += 1;
      const inv = await prisma.invoice.create({
        data: {
          tenantId,
          customerId,
          orderId: o.id,
          invoiceNumber: `INV-ACME-${RUN}-${seq}`,
          status: "PARTIAL" as never,
          subtotal: "100.00",
          total: "100.00",
          sentAt: new Date(),
          items: {
            create: [
              {
                tenantId,
                orderItemId: product_.id,
                productId: p,
                description: "acme cola",
                qty: 10,
                unitPrice: "10.00",
                subtotal: "100.00",
              },
              ...(opts.handLine
                ? [
                    {
                      tenantId,
                      orderItemId: null,
                      description: "hand note",
                      qty: 1,
                      unitPrice: "1.00",
                      subtotal: "1.00",
                    },
                  ]
                : []),
            ],
          } as never,
        } as never,
      });
      await prisma.invoicePayment.create({
        data: { tenantId, invoiceId: inv.id, amount: "40.00", method: "CASH" as never } as never,
      });
      let second: { id: string } | null = null;
      if (opts.secondInvoice) {
        seq += 1;
        second = await prisma.invoice.create({
          data: {
            tenantId,
            customerId,
            orderId: o.id,
            invoiceNumber: `INV-ACME-${RUN}-${seq}`,
            status: "SENT" as never,
            subtotal: "5.00",
            total: "5.00",
            sentAt: new Date(),
          } as never,
        });
      }
      return { order: o, fee, invoice: inv, second };
    }

    const invFig = (
      id: string,
      status: string,
      total: string,
      paid: string,
      lines: number,
    ): Figures["invoices"][0] => ({
      id,
      status,
      total,
      paid,
      balance: (Number(total) - Number(paid)).toFixed(2),
      lines,
    });
    /** The two figure sets of the restate op: the invoice bills 1 line at 100.00 before, 2 lines at 103.20 after. */
    const restateFigures = (s: Awaited<ReturnType<typeof seedFeeOrder>>) => ({
      before: {
        order: { total: "103.20" },
        feeInvoicedQty: 0,
        invoices: [invFig(s.invoice.id, "PARTIAL", "100.00", "40.00", 1)],
      } as Figures,
      after: {
        order: { total: "103.20" },
        feeInvoicedQty: 1,
        invoices: [invFig(s.invoice.id, "PARTIAL", "103.20", "40.00", 2)],
      } as Figures,
    });
    const restateOp = (s: Awaited<ReturnType<typeof seedFeeOrder>>): PlanOp => {
      const f = restateFigures(s);
      return {
        id: "B1",
        kind: "restate",
        orderId: s.order.id,
        feeLineId: s.fee.id,
        expectBefore: f.before,
        expectAfter: f.after,
      };
    };
    const renameOp = (s: Awaited<ReturnType<typeof seedFeeOrder>>): PlanOp => ({
      id: "B2",
      kind: "rename",
      orderId: s.order.id,
      feeLineId: s.fee.id,
      name: FEE,
      expectBefore: restateFigures(s).after,
      expectAfter: restateFigures(s).after,
    });
    const plan = (ops: PlanOp[]): Plan => ({
      tenantId,
      actorUserId: adminId,
      reason: "B1659 owner-decided correction",
      ops,
    });
    const rowsOf = async (orderId: string) => ({
      order: await prisma.order.findUniqueOrThrow({ where: { id: orderId } }),
      lines: await prisma.orderItem.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
      invoices: await prisma.invoice.findMany({ where: { orderId }, orderBy: { id: "asc" } }),
      items: await prisma.invoiceItem.findMany({
        where: { invoice: { orderId } },
        orderBy: { id: "asc" },
      }),
      payments: await prisma.invoicePayment.findMany({
        where: { invoice: { orderId } },
        orderBy: { id: "asc" },
      }),
    });
    const outbound = async () => ({
      email: await prisma.emailDelivery.count({ where: { tenantId } }),
      messages: await prisma.message.count({ where: { tenantId } }),
    });

    it("T2a B1 restate: the issued part-paid invoice now bills the order's fee line; payments, status and the switch are unchanged; nothing sent", async () => {
      const s = await seedFeeOrder();
      const mode = await features.getEffectiveMode(tenantId, CORRECT_ISSUED_KEY);
      expect(["off", "unset"]).toContain(mode);
      const out0 = await outbound();
      const emit = jest.spyOn(moduleRef.get(RouteFlowGateway), "emitInvoiceUpdated");
      expect(await svc.apply(plan([restateOp(s)]), actor)).toEqual({
        applied: ["B1"],
        alreadyApplied: [],
      });
      const rows = await rowsOf(s.order.id);
      const inv = rows.invoices[0];
      expect([String(inv.status), Number(inv.total), Number(inv.taxAmount)]).toEqual([
        "PARTIAL",
        103.2,
        0,
      ]);
      expect(rows.payments.map((p) => Number(p.amount))).toEqual([40]);
      const feeItem = rows.items.find((i) => i.orderItemId === s.fee.id);
      expect([feeItem?.description, Number(feeItem?.subtotal)]).toEqual([FEE, 3.2]);
      expect(Number(rows.lines.find((l) => l.id === s.fee.id)?.invoicedQty)).toBe(1);
      expect(Number(rows.order.total)).toBe(103.2);
      expect(await features.getEffectiveMode(tenantId, CORRECT_ISSUED_KEY)).toBe(mode);
      expect(await outbound()).toEqual(out0); // T7
      emit.mockRestore();
    }, 90_000);

    it("T9 audit: one ORDER_CORRECTION_APPLIED row per applied op names the actor, reason, plan sha, op id and both figure sets", async () => {
      const s = await seedFeeOrder();
      const p = plan([restateOp(s)]);
      expect(await svc.apply(p, actor, "sha-test")).toEqual({
        applied: ["B1"],
        alreadyApplied: [],
      });
      const rows = await prisma.auditLog.findMany({
        where: { tenantId, action: "ORDER_CORRECTION_APPLIED", entityId: s.order.id },
      });
      expect(rows).toHaveLength(1);
      expect(rows[0].userId).toBe(adminId);
      const meta = rows[0].meta as any;
      expect([meta.reason, meta.planSha, meta.opId, meta.kind]).toEqual([
        "B1659 owner-decided correction",
        "sha-test",
        "B1",
        "restate",
      ]);
      expect(meta.before.invoices[0].total).toBe("100.00");
      expect(meta.after.invoices[0].total).toBe("103.20");
      // a second run applies nothing and adds no second row
      expect((await svc.apply(p, actor, "sha-test")).applied).toEqual([]);
      expect(
        await prisma.auditLog.count({
          where: { tenantId, action: "ORDER_CORRECTION_APPLIED", entityId: s.order.id },
        }),
      ).toBe(1);
    }, 90_000);

    it("T10 a DRAFT payment is not paid: the invoice's paid stays at the confirmed 40.00", async () => {
      const s = await seedFeeOrder();
      const inv = await prisma.invoice.findFirstOrThrow({ where: { orderId: s.order.id } });
      await prisma.invoicePayment.create({
        data: {
          tenantId,
          invoiceId: inv.id,
          amount: "5.00",
          method: "CASH" as never,
          status: "DRAFT" as never,
        } as never,
      });
      expect(await svc.apply(plan([restateOp(s)]), actor, "sha-test")).toEqual({
        applied: ["B1"],
        alreadyApplied: [],
      });
      const after = await svc.read(restateOp(s), prisma as never);
      expect(after.figures.invoices[0].paid).toBe("40.00");
    }, 90_000);

    it("T2b: a second non-void invoice on the order is refused (a), nothing written", async () => {
      const s = await seedFeeOrder({ secondInvoice: true });
      const before = await rowsOf(s.order.id);
      await expect(svc.apply(plan([restateOp(s)]), actor)).rejects.toThrow(
        /REFUSED before any write: op B1: \(a\) the order has 2 non-void invoices/,
      );
      expect(await rowsOf(s.order.id)).toEqual(before);
    }, 90_000);

    it("T2c: a taxed fee line is refused (b), nothing written", async () => {
      const s = await seedFeeOrder({ feeTax: true });
      const before = await rowsOf(s.order.id);
      await expect(svc.apply(plan([restateOp(s)]), actor)).rejects.toThrow(
        /\(b\) fee line .* is taxed/,
      );
      expect(await rowsOf(s.order.id)).toEqual(before);
    }, 90_000);

    it("T2c2: an unlinked hand-added invoice line is refused (c), so the fee cannot bill twice", async () => {
      const s = await seedFeeOrder({ handLine: true });
      const before = await rowsOf(s.order.id);
      const op = restateOp(s);
      op.expectBefore.invoices[0].lines = 2;
      op.expectAfter.invoices[0].lines = 3;
      await expect(svc.apply(plan([op]), actor)).rejects.toThrow(
        /\(c\) the invoice holds 1 unlinked/,
      );
      expect(await rowsOf(s.order.id)).toEqual(before);
    }, 90_000);

    it("T2d: a dry run (the check) rolls back: every row is unchanged and nothing is emitted", async () => {
      const s = await seedFeeOrder();
      const before = await rowsOf(s.order.id);
      const emit = jest.spyOn(moduleRef.get(RouteFlowGateway), "emitInvoiceUpdated");
      const [report] = await svc.check(plan([restateOp(s)]), actor);
      expect(report.state).toBe("apply");
      expect(report.preview?.invoices[0]).toMatchObject({
        total: "103.20",
        paid: "40.00",
        lines: 2,
      });
      expect(report.preview?.feeInvoicedQty).toBe(1);
      expect(await rowsOf(s.order.id)).toEqual(before); // updatedAt included
      expect(emit).not.toHaveBeenCalled();
      emit.mockRestore();
    }, 90_000);

    it("T2e: B2 renames the fee line; the order line and the invoice line both read the new name, totals unchanged", async () => {
      const s = await seedFeeOrder({ feeName: "Card fee" });
      const result = await svc.apply(plan([restateOp(s), renameOp(s)]), actor);
      expect(result).toEqual({ applied: ["B1", "B2"], alreadyApplied: [] });
      const rows = await rowsOf(s.order.id);
      expect(rows.lines.find((l) => l.id === s.fee.id)?.name).toBe(FEE);
      expect(rows.items.find((i) => i.orderItemId === s.fee.id)?.description).toBe(FEE);
      expect([Number(rows.order.total), Number(rows.invoices[0].total)]).toEqual([103.2, 103.2]);
      expect(rows.payments.map((p) => Number(p.amount))).toEqual([40]);
    }, 90_000);

    it("T2f: another line whose order price differs from the invoice makes the preview differ from expectAfter (d), nothing written", async () => {
      const s = await seedFeeOrder({ otherLinePrice: "11.00" }); // order bills 110.00 + 3.20; the invoice still bills 100.00
      const before = await rowsOf(s.order.id);
      const op = restateOp(s);
      op.expectBefore.order.total = "113.20";
      op.expectAfter.order.total = "113.20"; // the plan still expects the owner's 103.20 on the invoice
      await expect(svc.apply(plan([op]), actor)).rejects.toThrow(
        /\(d\) the preview's figures differ/,
      );
      expect(await rowsOf(s.order.id)).toEqual(before);
    }, 90_000);

    it("T4: one expectBefore figure off by 0.01 refuses the whole run before any write", async () => {
      const a = await seedFeeOrder();
      const b = await seedFeeOrder();
      const ops = [restateOp(a), { ...restateOp(b), id: "B1b" }];
      ops[1].expectBefore.invoices[0].total = "100.01"; // the second op is wrong, the first is right
      const [ba, bb] = [await rowsOf(a.order.id), await rowsOf(b.order.id)];
      await expect(svc.apply(plan(ops), actor)).rejects.toThrow(/REFUSED before any write: op B1b/);
      expect(await rowsOf(a.order.id)).toEqual(ba); // updatedAt unchanged on every row of both orders
      expect(await rowsOf(b.order.id)).toEqual(bb);
      // a chained plan (two ops on one order) whose second op does not continue from the first is refused statically
      const c = await seedFeeOrder({ feeName: "Card fee" });
      const chain = [restateOp(c), renameOp(c)];
      chain[1].expectBefore.invoices[0].total = "103.21";
      const bc = await rowsOf(c.order.id);
      await expect(svc.apply(plan(chain), actor)).rejects.toThrow(
        /REFUSED before any write: op B1: op B2/,
      );
      expect(await rowsOf(c.order.id)).toEqual(bc);
    }, 120_000);

    it("T5: a second apply run finds every op already applied and writes nothing", async () => {
      const s = await seedFeeOrder({ feeName: "Card fee" });
      const ops = [restateOp(s), renameOp(s)];
      expect(await svc.apply(plan(ops), actor)).toEqual({
        applied: ["B1", "B2"],
        alreadyApplied: [],
      });
      const rows = await rowsOf(s.order.id);
      expect(await svc.apply(plan(ops), actor)).toEqual({
        applied: [],
        alreadyApplied: ["B1", "B2"],
      });
      expect(await rowsOf(s.order.id)).toEqual(rows); // no write: updatedAt unchanged
      expect(rows.items.filter((i) => i.orderItemId === s.fee.id)).toHaveLength(1); // the fee is not billed twice
    }, 120_000);

    it("T8: op 2's after-figure forced to mismatch leaves op 1 applied, stops the run and names what was applied", async () => {
      const s = await seedFeeOrder({ feeName: "Card fee" });
      const ops = [restateOp(s), renameOp(s)];
      ops[1].expectAfter.invoices[0].total = "103.00"; // the rename really leaves 103.20
      const result = await svc.apply(plan(ops), actor);
      expect(result.applied).toEqual(["B1"]);
      expect(result.stopped).toEqual({
        id: "B2",
        why: expect.stringMatching(/^(the figures after the write|the service refused)/),
      });
      const rows = await rowsOf(s.order.id);
      expect(Number(rows.invoices[0].total)).toBe(103.2); // op 1 stays applied
    }, 90_000);
  },
);
