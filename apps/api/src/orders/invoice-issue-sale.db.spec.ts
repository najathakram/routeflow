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
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { describeDb } from "../common/testing/db-spec";
import { linesOffered } from "../invoices/correction/mirror-door";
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
    await h.prisma.tenantFeatureConfig.deleteMany(w);
    await h.prisma.invoicePayment.deleteMany(w);
    await h.prisma.creditNoteItem.deleteMany(w);
    await h.prisma.creditNote.deleteMany(w);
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
    // `mark`: a delivered line changes only with the admin's confirm, `correctDelivered`
    const editTo8 = async (orderId: string, mark: { correctDelivered?: true } = {}) => {
      const line = (await prisma.orderItem.findFirstOrThrow({ where: { orderId } })).id;
      const items = [{ id: line, productId: pA.id, qty: 8, ...mark }];
      await inTenant(() => h.orders.updateOrderItems(orderId, { items } as never, user));
    };
    const invoiceNow = (id: string) => prisma.invoice.findUniqueOrThrow({ where: { id } });
    const orderNow = (id: string) =>
      prisma.order.findUnique({ where: { id }, include: { lineItems: true } });
    const moves = () => prisma.stockMovement.findMany({ where: { tenantId } });
    const onHand = async () =>
      Number((await prisma.product.findUniqueOrThrow({ where: { id: pA.id } })).currentStock);
    // ---- W-2672: the saved draft's lines, saved as the invoice page sends them ----
    const pB = await product("B");
    await prisma.product.update({ where: { id: pB.id }, data: { pricePerUnit: 3 } });
    const fee = { name: "Delivery fee", qty: 1, unitPrice: 10 };
    const draftOf = async (items: object[] = [{ productId: pA.id, qty: 10 }, fee], more = {}) => {
      const key = `w2672-${randomUUID()}`;
      const body = { ...(dto(key) as object), items, ...more } as never;
      const invoice: any = await inTenant(() => draftInvoiceFirstSale(h.orders, body, user));
      return { key, invoice, orderId: invoice.orderId as string };
    };
    type Row = {
      id?: string;
      productId?: string;
      description: string;
      qty: number;
      unitPrice: number;
    };
    const bodyOf = async (d: { invoice: any; orderId: string }, change: (rows: Row[]) => Row[]) => {
      const inv = await prisma.invoice.findUniqueOrThrow({
        where: { id: d.invoice.id },
        include: { items: { orderBy: { position: "asc" } } },
      });
      const rows = inv.items.map((r) => ({
        id: r.id,
        ...(r.productId ? { productId: r.productId } : {}),
        description: r.description,
        qty: Number(r.qty),
        unitPrice: Number(r.unitPrice),
      }));
      return {
        items: change(rows),
        expectedUpdatedAt: inv.updatedAt.toISOString(),
        expectedOrderRevisionNumber: await latestEditRevisionNumber(prisma as any, d.orderId),
      };
    };
    const send = (d: { invoice: any }, body: object, actor: JwtPayload = user) =>
      inTenant(() => h.invoicesService.update(d.invoice.id, body as never, actor));
    const save = async (
      d: { invoice: any; orderId: string },
      change: (rows: Row[]) => Row[],
      actor: JwtPayload = user,
    ) => send(d, await bodyOf(d, change), actor);
    const isA = (r: Row) => r.productId === pA.id;
    const qtyA = (qty: number) => (rows: Row[]) => rows.map((r) => (isA(r) ? { ...r, qty } : r));
    /** What a save may write: the invoice, its lines, the order's lines, the ledger and the shelf. */
    const book = async (d: { invoice: any; orderId: string }) => {
      const inv = await prisma.invoice.findUnique({
        where: { id: d.invoice.id },
        include: { items: true },
      });
      const lines = await prisma.orderItem.findMany({ where: { orderId: d.orderId } });
      return {
        status: inv?.status,
        total: Number(inv?.total),
        rows: (inv?.items ?? [])
          .map((r) => `${r.description} ${Number(r.qty)}@${Number(r.unitPrice)}`)
          .sort(),
        lines: lines.map((l) => `${l.id} ${Number(l.qty)}`).sort(),
        ledger: await prisma.regulatedSalesLedger.count({ where: { tenantId } }),
        shelf: await onHand(),
        moves: (await moves()).length,
      };
    };
    const member = async (role: string, deniedPermissionGroups: string[] = []) => {
      const id = await mk(`${role}${deniedPermissionGroups.join("")}`, role);
      await prisma.user.update({
        where: { id },
        data: { deniedPermissionGroups: deniedPermissionGroups as never },
      });
      return { ...user, sub: id, role } as JwtPayload;
    };
    const setMode = (mode: string) =>
      prisma.tenantFeatureConfig.updateMany({ where: { tenantId }, data: { mode } });
    return {
      pB,
      fee,
      draftOf,
      bodyOf,
      send,
      save,
      isA,
      qtyA,
      book,
      member,
      setMode,
      tenantId,
      user,
      inTenant,
      dto,
      draft,
      issue,
      page,
      // the invoice page's flag (the harness's invoice service has no switch reader to print it with)
      offered: async (id: string) => {
        const inv = await prisma.invoice.findUniqueOrThrow({ where: { id } });
        const featureConfig = { getEffectiveMode: async () => "on" } as never;
        const deps = { prisma: h.prisma, featureConfig };
        return inTenant(() => linesOffered(deps, tenantId, inv, user));
      },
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
        await t.editTo8(d.orderId, { correctDelivered: true });
        return real(...args);
      });

      await expect(t.issue(shown, shown.orderRevisionNumber)).rejects.toMatchObject(stale);

      expect((await t.invoiceNow(d.invoice.id)).status).toBe("DRAFT");
      expect(await t.onHand()).toBe(92); // the 5 sold and the edit's 3 more, once each
    },
    60_000,
  );

  // W-2672: the line door reads the STORED switch strictly; a stored "on" also refuses Return to draft, so it is opt-in
  const storeSwitchOn = (tenantId: string) =>
    h.prisma.tenantFeatureConfig.create({
      data: { tenantId, featureKey: "invoice_edit_moves_stock", mode: "on", reason: "test" },
    });
  async function seedStored() {
    const t = await seed();
    await storeSwitchOn(t.tenantId);
    return t;
  }

  it("W-2672: a draft of an issued sale (sent back before the switch) is not the saved-draft door", async () => {
    const t = await seed();
    const d = await t.draft();
    await t.issue(d.invoice);
    await t.inTenant(() => h.invoicesService.revertInvoiceToDraft(d.invoice.id, t.user));
    await storeSwitchOn(t.tenantId);
    const order = await h.prisma.order.findUniqueOrThrow({ where: { id: d.orderId } });
    const got = await t.save(d, t.qtyA(8)).then(
      () => "saved",
      (e) => e.getResponse(),
    );
    // the delivered order keeps the ordinary draft path: it saves, and the lines flag stays off
    expect([order.status, got, await t.offered(d.invoice.id)]).toEqual([
      "DELIVERED",
      "saved",
      false,
    ]);
    expect(await t.book(d)).toMatchObject({ status: "DRAFT", total: 40 });
  }, 60_000);

  // ---- W-2672: a saved draft's lines are changed on the invoice -------------------------------------------------

  it("W-2672: cut A to 8 saves at once, no stock moves; issue then takes the saved lines once", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    expect(await t.offered(d.invoice.id)).toBe(true);
    await t.save(d, t.qtyA(8));
    expect(await t.book(d)).toMatchObject({ status: "DRAFT", total: 50, shelf: 100, moves: 0 });
    await t.issue(await t.invoiceNow(d.invoice.id));
    expect((await t.moves()).map((m) => Number(m.quantity))).toEqual([-8]);
    expect(await t.onHand()).toBe(92);
  }, 60_000);

  it("W-2672: add, swap and a new price; the totals equal the lines and the shelf stays", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const b = { productId: t.pB.id, description: "B", qty: 2, unitPrice: 3 };
    await t.save(d, (rows) => [...rows, b]);
    expect((await t.book(d)).total).toBe(66);
    await t.save(d, (rows) => rows.map((r) => (t.isA(r) ? { ...r, unitPrice: 4 } : r)));
    expect((await t.book(d)).total).toBe(56);
    await t.save(
      d,
      (rows) => rows.filter((r) => r.productId !== t.pB.id).map((r) => (t.isA(r) ? b : r)), // no id: new
    );
    expect(await t.book(d)).toMatchObject({ total: 16, shelf: 100, moves: 0, status: "DRAFT" });
  }, 60_000);

  it("W-2672: a charge line is kept alone, changed, joined by a product and taken off", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    await t.save(d, (rows) => rows.filter((r) => !t.isA(r)));
    expect((await t.book(d)).total).toBe(10);
    await t.save(d, (rows) => rows.map((r) => ({ ...r, unitPrice: 12 })));
    expect((await t.book(d)).total).toBe(12);
    await t.save(d, (rows) => [
      ...rows,
      { productId: t.pA.id, description: "A", qty: 10, unitPrice: 5 },
    ]);
    expect((await t.book(d)).total).toBe(62);
    await t.save(d, (rows) => rows.filter(t.isA));
    expect(await t.book(d)).toMatchObject({ total: 50, shelf: 100, moves: 0 });
    const before = await t.book(d);
    await expect(
      t.save(d, (rows) => [...rows, { description: "Fuel", qty: 1, unitPrice: 2 }]),
    ).rejects.toMatchObject({ response: { message: "A line added to a sale needs a product." } });
    expect(await t.book(d)).toEqual(before);
  }, 60_000);

  it("W-2672: a delivery day that has since passed still saves and issues", async () => {
    const t = await seedStored();
    const tomorrow = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const d = await t.draftOf(undefined, { deliveredOn: tomorrow });
    await h.prisma.order.update({
      where: { id: d.orderId },
      data: { requestedDeliveryDate: new Date(Date.now() - 2 * 86_400_000) },
    });
    await t.save(d, t.qtyA(8));
    await t.issue(await t.invoiceNow(d.invoice.id));
    expect(await t.onHand()).toBe(92);
  }, 60_000);

  it.each(["added now", "already on a kept draft"])(
    "W-2672: a regulated product %s is 400, no ledger row, nothing written",
    async (how) => {
      const t = await seedStored();
      // the recurring run's own door keeps a regulated draft: it books its ledger rows on the save
      const d = await t.draftOf(how === "added now" ? undefined : [{ productId: t.pR.id, qty: 2 }]);
      const before = await t.book(d);
      const change =
        how === "added now"
          ? (rows: any[]) => [
              ...rows,
              { productId: t.pR.id, description: "R", qty: 1, unitPrice: 5 },
            ]
          : (rows: any[]) => rows.map((r) => ({ ...r, qty: 3 }));
      await expect(t.save(d, change)).rejects.toMatchObject({
        status: 400,
        response: { code: "REGULATED_SALE_ISSUES_NOW" },
      });
      expect(await t.book(d)).toEqual(before);
    },
    60_000,
  );

  it("W-2672: issued while the page is open: 409, lines and shelf as issued", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const body = await t.bodyOf(d, t.qtyA(8));
    await t.issue(d.invoice);
    const before = await t.book(d);
    await expect(t.send(d, body)).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_STALE" },
    });
    expect(await t.book(d)).toEqual(before);
  }, 60_000);

  it("W-2672: a save while the issue runs waits on the sale lock, then 409", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const body = await t.bodyOf(d, t.qtyA(8));
    const real = h.orders.changeStatus.bind(h.orders);
    let saving: Promise<unknown> | undefined;
    let settledEarly = false;
    jest.spyOn(h.orders, "changeStatus").mockImplementationOnce(async (...args: any[]) => {
      let done = false;
      saving = t
        .send(d, body)
        .then(
          () => "saved",
          (e) => e,
        )
        .finally(() => (done = true));
      await new Promise((r) => setTimeout(r, 1_500));
      settledEarly = done;
      return (real as any)(...args);
    });
    await t.issue(d.invoice);
    expect(await saving).toMatchObject({
      status: 409,
      response: { code: "ORDER_CHANGED_DURING_EDIT", message: "This invoice was issued." },
    });
    expect(settledEarly).toBe(false);
    expect(await t.book(d)).toMatchObject({ total: 60, shelf: 90, moves: 1 });
  }, 60_000);

  it("W-2672: a draft deleted meanwhile: 404, nothing written", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const body = await t.bodyOf(d, t.qtyA(8));
    await t.inTenant(() => h.invoicesService.deleteInvoice(d.invoice.id, t.user));
    await expect(t.send(d, body)).rejects.toMatchObject({ status: 404 });
    expect(await t.onHand()).toBe(100);
  }, 60_000);

  const pay = async (
    t: Awaited<ReturnType<typeof seed>>,
    d: { invoice: any },
    method: string,
    amount: number,
  ) =>
    h.prisma.invoicePayment.create({
      data: {
        tenantId: t.tenantId,
        invoiceId: d.invoice.id,
        amount,
        method: method as never,
        status: "PAID",
      },
    });
  const answer = (saving: Promise<unknown>) =>
    saving.then(
      () => "saved",
      (e) => e.getResponse(),
    );

  it.each([
    ["total still above it", 20, { paid: 20, balance: 30, used: 20, status: "APPLIED" }],
    [
      "total under it: released after the commit, as on the order page",
      55,
      { paid: 50, balance: 0, used: 50, status: "ISSUED" }, // the other 5.00 is credit again
    ],
  ])(
    "W-2672: a credit memo of another invoice applied, %s",
    async (_n, amount, want) => {
      const t = await seedStored();
      const d = await t.draftOf();
      const memo = await h.prisma.creditNote.create({
        data: {
          tenantId: t.tenantId,
          customerId: d.invoice.customerId,
          creditNoteNumber: `CN-W2672-${randomUUID().slice(0, 8)}`,
          amount,
          amountUsed: amount,
          status: "APPLIED",
        },
      });
      const applied = await pay(t, d, "CREDIT_NOTE", amount);
      await h.prisma.invoicePayment.update({
        where: { id: applied.id },
        data: { creditNoteId: memo.id },
      });
      // the harness stubs the settle; this case runs the real one, so the end figures are the stored ones
      const real = new CreditNotesService(
        h.prisma,
        {} as never,
        {} as never,
        { syncInvoiceCommissionSafe: async () => undefined } as never,
        {} as never,
      );
      const settle = jest
        .spyOn((h.orders as any).creditNotes, "settleOrderCreditsInTx")
        .mockImplementation((...args: any[]) =>
          (real.settleOrderCreditsInTx as any).apply(real, args),
        );
      await t.save(d, t.qtyA(8));
      settle.mockRestore();

      const total = (await t.book(d)).total;
      const payments = await h.prisma.invoicePayment.findMany({
        where: { invoiceId: d.invoice.id, status: { not: "VOID" } },
      });
      const paid = payments.reduce((sum, p) => sum + Number(p.amount), 0);
      const after = await h.prisma.creditNote.findUniqueOrThrow({ where: { id: memo.id } });
      expect([total, paid, total - paid, Number(after.amountUsed), after.status]).toEqual([
        50,
        want.paid,
        want.balance,
        want.used,
        want.status,
      ]);
    },
    60_000,
  );

  it("W-2672: 55 received, total under it: refused, nothing written", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    await pay(t, d, "CASH", 55);
    const before = await t.book(d);
    expect(await answer(t.save(d, t.qtyA(8)))).toMatchObject({
      code: "ORDER_EDIT_WOULD_OVERPAY",
      paid: 55,
      projectedTotal: 50,
    });
    expect(await t.book(d)).toEqual(before);
  }, 60_000);

  it.each([
    ["naming the line", true],
    ["naming no line", false],
  ])(
    "W-2672: a credit memo on this invoice %s refuses a cut",
    async (_n, named) => {
      const t = await seedStored();
      const d = await t.draftOf();
      const line = await h.prisma.invoiceItem.findFirstOrThrow({
        where: { invoiceId: d.invoice.id, productId: { not: null } },
      });
      await h.prisma.creditNote.create({
        data: {
          tenantId: t.tenantId,
          customerId: d.invoice.customerId,
          invoiceId: d.invoice.id,
          creditNoteNumber: `CN-W2672-${randomUUID().slice(0, 8)}`,
          amount: 45,
          status: "ISSUED",
          items: {
            create: [
              {
                tenantId: t.tenantId,
                invoiceItemId: named ? line.id : null,
                qty: 9,
                amount: 45,
              },
            ],
          },
        },
      });
      const before = await t.book(d);
      expect(await answer(t.save(d, t.qtyA(8)))).toMatchObject({ code: "ORDER_EDIT_BELOW_CREDIT" });
      expect(await t.book(d)).toEqual(before);
    },
    60_000,
  );

  it("W-2672: whoever may issue may edit: billing-only yes; driver and buyer as before", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const billing = await t.member("OPERATOR", ["ORDERS"]);
    await t.save(d, t.qtyA(8), billing);
    expect((await t.book(d)).total).toBe(50);
    const before = await t.book(d);
    for (const role of ["DRIVER", "CUSTOMER"]) {
      await expect(t.save(d, t.qtyA(7), await t.member(role))).rejects.toMatchObject({
        status: 400,
        response: { code: "INVOICE_SENDS_AFTER_DELIVERY" },
      });
    }
    expect(await t.book(d)).toEqual(before);
  }, 60_000);

  it("W-2672: switch off or unreadable: lines shut, nothing written", async () => {
    const t = await seedStored();
    const d = await t.draftOf();
    const before = await t.book(d);
    await t.setMode("off");
    await expect(t.save(d, t.qtyA(8))).rejects.toMatchObject({
      status: 400,
      response: { code: "INVOICE_SENDS_AFTER_DELIVERY" },
    });
    await t.setMode("maybe");
    await expect(t.save(d, t.qtyA(8))).rejects.toThrow(/Unknown invoice_edit_moves_stock/);
    expect(await t.book(d)).toEqual(before);
  }, 60_000);
});
