/**
 * W-2627 part 1, real Postgres: an invoice-first draft is issued later from the invoice (no key from the client), stock
 * moves once; an order-door edit of that draft queued behind the promote is refused; issue and delete cannot both win.
 *
 * Collected only by jest.db.config.js. SAFETY: throwaway `qa-w2627-<run>-<n>` tenants approved by `assertTestTenant`;
 * `afterAll` deletes exactly the tenants this run created.
 */
jest.mock("../invoices/invoice-pdf.service", () => ({
  InvoicePdfService: jest.fn().mockImplementation(() => ({
    getOrGenerate: jest.fn().mockResolvedValue("https://example.com/invoice.pdf"),
  })),
}));
jest.mock("../storage/compress.util", () => ({ compressDocument: jest.fn() }));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { randomUUID } from "crypto";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { buildInvoiceLedHarness } from "../invoices/correction/testing/invoice-led-db-harness";
import { draftInvoiceFirstSale } from "./invoice-first-sale";
import { InvoiceIssueSaleController } from "./invoice-issue-sale.controller";
import { latestEditRevisionNumber } from "./order-revisions";
import { OrdersController } from "./orders.controller";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../../scripts/lib/test-tenants.cjs");

const RUN = randomUUID().slice(0, 8);
let tenantSeq = 0;

describeDb("W-2627: issue a saved invoice-first draft from the invoice, real Postgres", () => {
  let h: Awaited<ReturnType<typeof buildInvoiceLedHarness>>;
  const createdTenantIds: string[] = [];

  async function cleanupTenant(tenantId: string): Promise<void> {
    const w = { where: { tenantId } };
    await h.prisma.regulatedSalesLedger.deleteMany(w);
    await h.prisma.auditLog.deleteMany(w);
    await h.prisma.stockMovement.deleteMany(w);
    await h.prisma.deliveryMutation.deleteMany(w);
    await h.prisma.invoiceItem.deleteMany(w);
    await h.prisma.invoice.deleteMany(w);
    await h.prisma.orderRevision.deleteMany(w);
    await h.prisma.orderItem.deleteMany(w);
    await h.prisma.order.deleteMany(w);
    await h.prisma.customer.deleteMany(w);
    await h.prisma.product.deleteMany(w);
    await h.prisma.trackedCategory.deleteMany(w);
    await h.prisma.user.deleteMany(w);
    await h.prisma.tenant.delete({ where: { id: tenantId } });
  }

  beforeAll(async () => {
    h = await buildInvoiceLedHarness();
    // the harness has no ledger or commission engine; deleteOrder reaches both
    const noop = new Proxy(
      {},
      { get: (_t, p) => (p === "then" ? undefined : async () => undefined) },
    );
    Object.assign(h.orders, { ledger: noop, commissionEngine: noop });
  }, 120_000);

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    for (const tenantId of createdTenantIds) {
      // eslint-disable-next-line no-await-in-loop
      await cleanupTenant(tenantId).catch(() => undefined);
    }
    await h?.prisma.$disconnect();
  }, 120_000);

  async function seed() {
    const { prisma } = h;
    tenantSeq += 1;
    const slug = assertTestTenant(`qa-w2627-${RUN}-${tenantSeq}`, "invoice-issue-sale.db.spec.ts");
    const tenantId = (await prisma.tenant.create({ data: { slug, name: `w2627 ${slug}` } })).id;
    createdTenantIds.push(tenantId);
    h.switchOn.add(tenantId);
    const mk = async (tag: string, role: string) =>
      (
        await prisma.user.create({
          data: {
            email: `${tag}-${slug}@example.invalid`,
            username: `${tag}-${slug}`,
            role: role as never,
            tenantId,
          },
        })
      ).id;
    const buyer = await mk("c", "CUSTOMER");
    const adminId = await mk("a", "TENANT_ADMIN");
    const customer = await prisma.customer.create({
      data: { userId: buyer, businessName: "Acme Retail", contactName: "Tester", tenantId },
    });
    const category = await prisma.trackedCategory.create({
      data: { name: `Regulated ${slug}`, tenantId } as never,
    });
    const product = (tag: string, trackedCategoryId?: string) =>
      prisma.product.create({
        data: {
          name: `${tag} ${slug}`,
          unit: "ea",
          pricePerUnit: 5,
          currentStock: 100,
          trackedCategoryId,
          tenantId,
        },
      });
    const pA = await product("A");
    const pR = await product("R", category.id);
    const user = {
      sub: adminId,
      username: "admin",
      role: "TENANT_ADMIN",
      status: "ACTIVE",
      forcePasswordChange: false,
      tenantId,
      tenantSlug: slug,
    } as JwtPayload;
    const inTenant = <T>(fn: () => Promise<T>) => h.tenantCtx.run(tenantId, fn);
    const dto = (key: string, productId = pA.id) =>
      ({
        customerId: customer.id,
        items: [{ productId, qty: 5 }],
        deliveredNow: false,
        idempotencyKey: key,
        asDraft: true,
      }) as never;
    const draft = async () => {
      const key = `w2627-${randomUUID()}`;
      const invoice: any = await inTenant(() => draftInvoiceFirstSale(h.orders, dto(key), user));
      return { key, invoice, orderId: invoice.orderId as string };
    };
    const door = new InvoiceIssueSaleController(h.orders);
    // `revision` is the one the page showed; a caller that says nothing holds the current one
    const issue = (inv: { id: string; updatedAt: Date | string }, revision?: number) =>
      inTenant(async () => {
        const { orderId } = await prisma.invoice.findUniqueOrThrow({ where: { id: inv.id } });
        const dto = {
          expectedUpdatedAt: new Date(inv.updatedAt).toISOString(),
          expectedOrderRevisionNumber:
            revision ?? (await latestEditRevisionNumber(prisma as any, orderId!)),
        };
        return (await door.issueSale(inv.id, dto as never, user)) as any;
      });
    const page = (id: string): Promise<any> => inTenant(() => h.invoicesService.findOne(id, user));
    const editTo8 = async (orderId: string) => {
      const line = (await prisma.orderItem.findFirstOrThrow({ where: { orderId } })).id;
      const items = [{ id: line, productId: pA.id, qty: 8 }];
      await inTenant(() => h.orders.updateOrderItems(orderId, { items } as never, user));
    };
    const invoiceNow = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });
    const orderNow = (id: string) =>
      prisma.order.findUnique({ where: { id }, include: { lineItems: true } });
    const moves = () => prisma.stockMovement.findMany({ where: { tenantId } });
    const onHand = async () =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: pA.id } })).currentStock);
    return {
      tenantId,
      user,
      inTenant,
      dto,
      draft,
      issue,
      page,
      editTo8,
      invoiceNow,
      orderNow,
      moves,
      onHand,
      pA,
      pR,
    };
  }

  const spySend = () => jest.spyOn(h.invoicesService, "send");

  it("issue moves stock once, equal to the lines; a second call sends nothing", async () => {
    const t = await seed();
    const d = await t.draft();
    expect(await t.onHand()).toBe(100);
    const send = spySend();

    const issued = await t.issue(d.invoice);
    expect(issued.status).toBe("SENT");
    expect((await t.orderNow(d.orderId))!.status).toBe("DELIVERED");
    expect((await t.moves()).map((m) => Number(m.quantity))).toEqual([-5]);
    expect(await t.onHand()).toBe(95);

    // the page still holds the token it saved before the issue
    const again = await t.issue(d.invoice);
    expect(again.id).toBe(issued.id);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await t.moves()).toHaveLength(1);
  }, 60_000);

  it("double press: two calls at once give one send, one stock move, one delivery", async () => {
    const t = await seed();
    const d = await t.draft();
    const send = spySend();

    const both = await Promise.allSettled([t.issue(d.invoice), t.issue(d.invoice)]);

    for (const r of both)
      if (r.status === "rejected") expect(r.reason).toMatchObject({ status: 409 });
    expect(both.some((r) => r.status === "fulfilled")).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
    expect(await t.moves()).toHaveLength(1);
    expect(await t.onHand()).toBe(95);
  }, 60_000);

  it("a call after a crash past the promote finishes the job with no second stock move", async () => {
    const t = await seed();
    const d = await t.draft();
    await t.inTenant(() =>
      h.orders.changeStatus(d.orderId, { status: "PENDING" }, t.user, { silent: true }),
    );

    const issued = await t.issue(await t.invoiceNow(d.invoice.id));

    expect(issued.status).toBe("SENT");
    expect((await t.orderNow(d.orderId))!.status).toBe("DELIVERED");
    expect(await t.moves()).toHaveLength(1);
    expect(await t.onHand()).toBe(95);
  }, 60_000);

  it("a stale page token is 409 INVOICE_STALE: nothing moved, nothing sent", async () => {
    const t = await seed();
    const d = await t.draft();
    const send = spySend();

    await expect(t.issue({ ...d.invoice, updatedAt: new Date(0) })).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_STALE" },
    });
    expect((await t.orderNow(d.orderId))!.status).toBe("DRAFT");
    expect(await t.moves()).toHaveLength(0);
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it("test 10: an order-door edit of a draft queued behind the promote is 409, on hand 95 and 5 on the line", async () => {
    const t = await seed();
    const d = await t.draft();
    const before = (await t.orderNow(d.orderId))!;
    // The edit has read the order as DRAFT; the issue's promote commits before the edit takes its lock.
    const real = (h.orders as any).resolveCreditMode.bind(h.orders);
    jest.spyOn(h.orders as any, "resolveCreditMode").mockImplementationOnce(async () => {
      // the finalize's first step only: the promote takes the stock, the delivery stamp has not landed yet
      await h.orders.changeStatus(d.orderId, { status: "PENDING" }, t.user, { silent: true });
      return real();
    });

    await expect(
      t.inTenant(() =>
        h.orders.updateOrderItems(
          d.orderId,
          { items: [{ id: before.lineItems[0].id, productId: t.pA.id, qty: 8 }] } as never,
          t.user,
        ),
      ),
    ).rejects.toMatchObject({ status: 409, response: { code: "ORDER_CHANGED_DURING_EDIT" } });

    expect(await t.onHand()).toBe(95);
    expect((await t.orderNow(d.orderId))!.lineItems.map((l) => Number(l.qty))).toEqual([5]);
  }, 60_000);

  it("a delete that wins before the promote: issue fails, nothing sent, no stock, no order, no invoice", async () => {
    const t = await seed();
    const d = await t.draft();
    const send = spySend();
    const release = jest.spyOn((h.orders as any).creditNotes, "releaseOrderCreditsInTx");
    const real = h.orders.changeStatus.bind(h.orders);
    jest.spyOn(h.orders, "changeStatus").mockImplementationOnce(async (...args: any[]) => {
      await h.orders.deleteOrder(d.orderId, t.user);
      return (real as any)(...args);
    });

    await expect(t.issue(d.invoice)).rejects.toMatchObject({
      status: expect.any(Number),
    });

    expect(send).not.toHaveBeenCalled();
    expect(await t.orderNow(d.orderId)).toBeNull();
    expect(await h.prisma.invoice.count({ where: { tenantId: t.tenantId } })).toBe(0);
    expect(await t.onHand()).toBe(100);
    // the discard of a draft gives an applied credit memo back through this call
    expect(release).toHaveBeenCalledWith(expect.anything(), d.orderId);
  }, 60_000);

  it("after the issue, discarding the order is refused and the invoice stays", async () => {
    const t = await seed();
    const d = await t.draft();
    await t.issue(d.invoice);

    await expect(t.inTenant(() => h.orders.deleteOrder(d.orderId, t.user))).rejects.toMatchObject({
      status: expect.any(Number),
    });

    expect(await h.prisma.invoice.count({ where: { tenantId: t.tenantId } })).toBe(1);
    expect(await t.onHand()).toBe(95);
  }, 60_000);

  it("a regulated draft writes nothing: 400, no order, invoice, ledger row or number", async () => {
    const t = await seed();
    const controller = new OrdersController(
      h.orders,
      undefined as never,
      undefined as never,
      undefined as never,
      undefined as never,
    );
    const counts = async () => [
      await h.prisma.order.count({ where: { tenantId: t.tenantId } }),
      await h.prisma.invoice.count({ where: { tenantId: t.tenantId } }),
      await h.prisma.regulatedSalesLedger.count({ where: { tenantId: t.tenantId } }),
    ];

    await expect(
      t.inTenant(async () =>
        controller.sell(t.dto("unused", t.pR.id), t.user, `w2627-${randomUUID()}`),
      ),
    ).rejects.toMatchObject({ status: 400, response: { code: "REGULATED_SALE_ISSUES_NOW" } });

    expect(await counts()).toEqual([0, 0, 0]);
    // the number sequence was not used: the next draft takes the first number
    const next = await t.draft();
    expect(next.invoice.invoiceNumber).toMatch(/0*1$/);
  }, 60_000);

  it.each([
    ["untouched", undefined, ["2026-11-30", "2026-12-30"]],
    [
      "reopened from paid",
      { issueDate: "2026-11-20", dueDate: "2026-12-20" },
      ["2026-11-20", "2026-12-20"],
    ],
    [
      "corrected by a person",
      { issueDate: "2026-11-20", dueDate: "2026-12-20" },
      ["2026-11-20", "2026-12-20"],
    ],
  ])(
    "issue, revert, issue later, dates %s: they stay, stock moved once",
    async (name, fix, want) => {
      const t = await seed();
      const d = await t.draft();
      await t.issue(d.invoice);
      // the sale was delivered and issued three weeks ago, on Net 30
      const day = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
      await h.prisma.order.update({
        where: { id: d.orderId },
        data: { deliveredAt: new Date("2026-11-30T12:00:00.000Z") },
      });
      await h.prisma.invoice.update({
        where: { id: d.invoice.id },
        data: { issueDate: day("2026-11-30"), dueDate: day("2026-12-30") },
      });
      if (name === "reopened from paid") {
        const where = { id: d.invoice.id };
        await h.prisma.invoice.update({ where, data: { status: "PAID" } });
        await t.inTenant(() => h.invoicesService.reopenInvoice(d.invoice.id, t.user));
      } else {
        await t.inTenant(() => h.invoicesService.revertInvoiceToDraft(d.invoice.id, t.user));
      }
      if (fix) await t.inTenant(() => h.invoicesService.update(d.invoice.id, fix as never, t.user));

      const issued = await t.issue(await t.invoiceNow(d.invoice.id));

      expect(["SENT", "OVERDUE"]).toContain(issued.status); // a due date in the past reads overdue
      const now = await t.invoiceNow(d.invoice.id);
      expect([now.issueDate, now.dueDate].map((x) => x!.toISOString().slice(0, 10))).toEqual(want);
      expect(await t.moves()).toHaveLength(1);
      expect(await t.onHand()).toBe(95);
    },
    60_000,
  );

  const stale = { status: 409, response: { code: "ORDER_REVISION_STALE" } };

  it("a colleague saved 8, the invoice not rebuilt yet: 409, nothing leaves the shelf", async () => {
    const t = await seed();
    const d = await t.draft();
    const shown = await t.page(d.invoice.id);
    jest
      .spyOn(h.orders as any, "reconcileOrderAfterEdit")
      .mockResolvedValue({ issuedPartialsUnchanged: [] });
    await t.editTo8(d.orderId);
    // the gap: the order is committed, the invoice still carries the token the page holds
    await h.prisma.invoice.update({
      where: { id: d.invoice.id },
      data: { updatedAt: shown.updatedAt },
    });
    const send = spySend();

    await expect(t.issue(shown, shown.orderRevisionNumber)).rejects.toMatchObject(stale);

    expect((await t.orderNow(d.orderId))!.status).toBe("DRAFT");
    expect(await t.onHand()).toBe(100);
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it("an edit landing between the check and the promote is 409 at the claim", async () => {
    const t = await seed();
    const d = await t.draft();
    const shown = await t.page(d.invoice.id);
    jest
      .spyOn(h.orders as any, "reconcileOrderAfterEdit")
      .mockResolvedValue({ issuedPartialsUnchanged: [] });
    const real = h.orders.changeStatus.bind(h.orders);
    jest.spyOn(h.orders, "changeStatus").mockImplementationOnce(async (...args: any[]) => {
      await t.editTo8(d.orderId);
      return (real as any)(...args);
    });
    const send = spySend();

    await expect(t.issue(shown, shown.orderRevisionNumber)).rejects.toMatchObject(stale);

    expect((await t.orderNow(d.orderId))!.status).toBe("DRAFT");
    expect(await t.onHand()).toBe(100);
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it("W-2706: on a Pending sale, an edit landing between the check and the delivery is 409, nothing sent", async () => {
    const t = await seed();
    const d = await t.draft();
    await t.inTenant(() =>
      h.orders.changeStatus(d.orderId, { status: "PENDING" }, t.user, { silent: true }),
    );
    const shown = await t.page(d.invoice.id);
    // the delivery write is the issue's first tenant transaction here (no promote)
    const real = h.prisma.tenantTransaction.bind(h.prisma);
    jest.spyOn(h.prisma, "tenantTransaction").mockImplementationOnce(async (...args: any[]) => {
      await t.editTo8(d.orderId);
      return (real as any)(...args);
    });
    const send = spySend();

    await expect(t.issue(shown, shown.orderRevisionNumber)).rejects.toMatchObject(stale);

    expect((await t.orderNow(d.orderId))!.status).toBe("PENDING");
    expect(await t.onHand()).toBe(92); // the edit's own 3 more, nothing from the issue
    expect(send).not.toHaveBeenCalled();
  }, 60_000);

  it.each(["a draft order", "a pending order", "a delivered order with a draft invoice"])(
    "W-2706: %s, an edit landing right before the send is 409: the invoice is not sent although the order changed",
    async (path) => {
      const t = await seed();
      const d = await t.draft();
      if (path === "a pending order")
        await t.inTenant(() =>
          h.orders.changeStatus(d.orderId, { status: "PENDING" }, t.user, { silent: true }),
        );
      if (path === "a delivered order with a draft invoice") {
        await t.issue(d.invoice);
        await t.inTenant(() => h.invoicesService.revertInvoiceToDraft(d.invoice.id, t.user));
      }
      const shown = await t.page(d.invoice.id);
      const real = h.invoicesService.send.bind(h.invoicesService);
      spySend().mockImplementationOnce(async (...args) => {
        const [line] = await h.prisma.invoiceItem.findMany({ where: { invoiceId: d.invoice.id } });
        const items = [
          {
            id: line.id,
            productId: t.pA.id,
            description: line.description,
            qty: 8,
            unitPrice: Number(line.unitPrice),
          },
        ];
        await h.invoicesService.update(d.invoice.id, { items } as never, t.user);
        return real(...args);
      });

      await expect(t.issue(shown, shown.orderRevisionNumber)).rejects.toMatchObject(stale);

      expect((await t.invoiceNow(d.invoice.id)).status).toBe("DRAFT");
      expect(await t.onHand()).toBe(92); // the 5 sold and the edit's 3 more, once each
    },
    60_000,
  );
});
