import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { InvoicesController } from "./invoices.controller";
import { InvoicesModule } from "./invoices.module";
import { LoweredAfterPaymentController } from "./lowered-after-payment.controller";
import { readLoweredAfterPayment } from "./lowered-after-payment";

/** W-2590 (ruling 10): the last 7 days' lowered paid invoices, read from `invoice.revised` rows and the credits they made. */
const NOW = new Date("2026-03-10T18:00:00.000Z"); // 13:00 in Chicago
const at = (hh: string) => new Date(`2026-03-10T${hh}:00:00.000Z`);

const revised = (inv: string, before: number, after: number, paid: unknown, extra: any = {}) => ({
  tenantId: "t1",
  action: "invoice.revised",
  entityId: inv,
  userId: "u1",
  impersonatedBy: null,
  createdAt: at("15"),
  meta: { totalBefore: before, totalAfter: after, before: { paid } },
  ...extra,
});
/** The refs each real writer puts on its `customer-credit.created` row. */
const REFS = {
  cut: ["InvoicePayment", "Invoice", "Order"], // excess-to-credit.ts
  overpayment: ["InvoicePayment", "Invoice"], // standalone-payment-writer.ts
  door: ["Invoice"], // delivery-payment-writer.ts
};
const credit = (advanceId: string, invoiceId: string, from: keyof typeof REFS = "cut") => ({
  tenantId: "t1",
  action: "customer-credit.created",
  entityId: advanceId,
  createdAt: at("15"),
  meta: { refs: REFS[from].map((type) => ({ type, id: type === "Invoice" ? invoiceId : "x" })) },
});

const paidBackOf = (advancePaymentId: string, amount: string) => ({
  tenantId: "t1",
  advancePaymentId,
  status: "PAID",
  amount,
});

/** A tenant client over in-memory rows: only the filters the reader uses. */
function world(tenant: string | null, rows: any[], o: { refunds?: any[]; voided?: string[] } = {}) {
  const mine = <T extends { tenantId: string }>(all: T[]) =>
    all.filter((r) => r.tenantId === tenant);
  const inRange = (r: any, w: any) => r.createdAt >= w.createdAt.gte && r.action === w.action;
  const ids = [...new Set(rows.map((r) => r.entityId))];
  const invoices = ids.map((id) => ({
    tenantId: "t1",
    id,
    invoiceNumber: `INV-${id}`,
    customer: { businessName: `Acme ${id}` },
    status: o.voided?.includes(id) ? "VOID" : "PARTIAL",
  }));
  const db = {
    auditLog: {
      findMany: jest.fn(async ({ where }: any) => mine(rows).filter((r) => inRange(r, where))),
    },
    invoice: {
      findMany: jest.fn(async ({ where }: any) =>
        mine(invoices).filter((i) => where.id.in.includes(i.id)),
      ),
    },
    user: {
      // "gone" was removed; the history's own filter leaves them out.
      findMany: jest.fn(async ({ where }: any) =>
        [
          { id: "u1", username: "sam", deletedAt: null },
          { id: "u2", username: "kim", deletedAt: null },
          { id: "gone", username: "old", deletedAt: NOW },
        ].filter((u) => where.id.in.includes(u.id) && u.deletedAt === where.deletedAt),
      ),
    },
    customerRefund: {
      findMany: jest.fn(async ({ where }: any) =>
        mine(o.refunds ?? []).filter(
          (r: any) =>
            where.advancePaymentId.in.includes(r.advancePaymentId) && r.status === where.status,
        ),
      ),
    },
  };
  return {
    forTenant: () => db,
    getTenantId: () => tenant,
    tenantConfig: { findUnique: async () => ({ timezone: "America/Chicago" }) },
    db,
  };
}
const read = (p: ReturnType<typeof world>, now = NOW) => readLoweredAfterPayment(p as never, now);
const who = (byName: string | null, byUserId: string | null, bySupport = false) => ({
  byName,
  byUserId,
  bySupport,
});

describe("W-2590 invoices lowered after payment", () => {
  it("paid 100.00 and lowered to 80.00: one invoice, 20.00, who", async () => {
    const got = await read(world("t1", [revised("a", 100, 80, 100)]));
    expect(got).toEqual({
      count: 1,
      total: 20,
      invoices: [
        {
          invoiceId: "a",
          invoiceNumber: "INV-a",
          customerName: "Acme a",
          day: "2026-03-10",
          reason: null,
          fromPaid: false,
          totalBefore: 100,
          totalAfter: 80,
          lowered: 20,
          paidBack: 0,
          by: [who("sam", "u1")],
        },
      ],
    });
  });

  it("lowered then raised back with nothing paid back is nothing", async () => {
    const got = await read(world("t1", [revised("a", 100, 80, 100), revised("a", 80, 100, 80)]));
    expect(got).toEqual({ count: 0, total: 0, invoices: [] });
  });

  it("lowered twice (the second after the first payment moved to credit) counts once, with the sum", async () => {
    const got = await read(
      world("t1", [
        revised("a", 100, 80, 100),
        revised("a", 80, 70.1, 80),
        revised("b", 5.3, 5.1, 2),
      ]),
    );
    expect([got.count, got.total]).toEqual([2, 30.1]);
  });

  it("counts from the first paid row: a rise before the payment is not part of it", async () => {
    const got = await read(world("t1", [revised("a", 80, 100, 0), revised("a", 100, 90, 100)]));
    expect(got.total).toBe(10);
  });

  it.each([
    [120, 30],
    [100, 50],
  ])("a raise does not hide a later cut: raised to 150, paid, cut to %s", async (to, by) => {
    const got = await read(world("t1", [revised("a", 100, 150, 100), revised("a", 150, to, 150)]));
    expect([got.count, got.total, got.invoices[0].totalBefore]).toEqual([1, by, 150]);
  });

  it("says when the from figure is what had been paid, not a total the invoice had", async () => {
    // 100.00 paid, raised to 150.00, 20.00 more paid, lowered to 110.00: the invoice never read 120.00.
    const got = await read(world("t1", [revised("a", 100, 150, 100), revised("a", 150, 110, 120)]));
    expect(got.invoices[0]).toMatchObject({
      totalBefore: 120,
      totalAfter: 110,
      lowered: 10,
      fromPaid: true,
    });
  });

  it("names only who lowered it, not who raised it back", async () => {
    const rows = [
      revised("a", 100, 80, 100),
      credit("adv1", "a"),
      revised("a", 80, 100, 80, { userId: "u2" }),
    ];
    const got = await read(world("t1", rows, { refunds: [paidBackOf("adv1", "20.00")] }));
    expect(got.invoices[0].by).toEqual([who("sam", "u1")]);
  });

  it("an unpaid typo raise that is put back is nothing", async () => {
    const got = await read(
      world("t1", [revised("a", 100, 1000, 100), revised("a", 1000, 100, 100)]),
    );
    expect(got.count).toBe(0);
  });

  it("stays listed when money was paid back, even raised again: net cut 0", async () => {
    const rows = [revised("a", 100, 80, 100), credit("adv1", "a"), revised("a", 80, 100, 80)];
    const got = await read(world("t1", rows, { refunds: [paidBackOf("adv1", "20.00")] }));
    expect([got.count, got.total]).toEqual([1, 0]);
    expect(got.invoices[0]).toMatchObject({ lowered: 0, totalAfter: 100, paidBack: 20 });
  });

  it("carries the saved reasons, and each day is the last cut's day in the business's zone", async () => {
    const meta = (before: number, after: number, reason?: string) => ({
      meta: { totalBefore: before, totalAfter: after, before: { paid: 100 }, reason },
    });
    const got = await read(
      world("t1", [
        revised("a", 100, 90, 100, { ...meta(100, 90, "Damaged"), createdAt: at("03") }),
        revised("a", 90, 80, 100, { ...meta(90, 80, "Returned"), createdAt: at("04") }),
      ]),
    );
    expect(got.invoices[0]).toMatchObject({ reason: "Damaged; Returned", day: "2026-03-09" });
  });

  it("names every editor in the history's terms: removed, system, two on one invoice", async () => {
    const got = await read(
      world("t1", [
        revised("a", 100, 90, 100, { userId: "gone" }),
        revised("a", 90, 80, 100, { userId: null }),
        revised("a", 80, 70, 100, { userId: "u2" }),
        revised("a", 70, 60, 100, { userId: "u2" }),
      ]),
    );
    expect(got.invoices[0].by).toEqual([who(null, "gone"), who(null, null), who("kim", "u2")]);
  });

  it("with no business selected the list is empty", async () => {
    const p = world(null, [revised("a", 100, 80, 100)]);
    expect(await read(p)).toEqual({ count: 0, total: 0, invoices: [] });
    expect(p.db.auditLog.findMany).not.toHaveBeenCalled();
  });

  it("leaves out unpaid and rows with no figures; a voided invoice stays listed once", async () => {
    const got = await read(
      world(
        "t1",
        [
          revised("a", 100, 80, 0),
          revised("b", 100, 80, null),
          revised("c", 100, 80, 100, { meta: {} }),
          revised("d", 100, 80, 100),
        ],
        { voided: ["d"] },
      ),
    );
    // "d" was lowered first, then voided: it is still shown once, from its revision rows only.
    expect([got.count, got.invoices.map((i) => i.invoiceId)]).toEqual([1, ["d"]]);
  });

  it("support is marked, never by the support user's id", async () => {
    const got = await read(world("t1", [revised("a", 100, 80, 100, { impersonatedBy: "s1" })]));
    expect(got.invoices[0].by).toEqual([who("sam", "u1", true)]);
  });

  it("money paid back is the paid refunds of the credit that cut made, no other", async () => {
    const got = await read(
      world(
        "t1",
        [
          revised("a", 100, 80, 100),
          credit("adv1", "a"),
          credit("door", "a", "door"),
          credit("over", "a", "overpayment"),
        ],
        {
          refunds: [
            { tenantId: "t1", advancePaymentId: "adv1", status: "PAID", amount: "15.00" },
            { tenantId: "t1", advancePaymentId: "adv1", status: "REQUESTED", amount: "5.00" },
            { tenantId: "t1", advancePaymentId: "door", status: "PAID", amount: "9.00" },
            { tenantId: "t1", advancePaymentId: "over", status: "PAID", amount: "7.00" },
          ],
        },
      ),
    );
    expect(got.invoices[0].paidBack).toBe(15);
  });

  it("knows the credit of a cut with no order by its mark: paid back shows, raised back or not", async () => {
    const made = credit("adv1", "a", "overpayment"); // the same refs as an overpayment's
    const marked = {
      ...made,
      meta: { ...made.meta, reason: "Kept as credit when a paid invoice was lowered" },
    };
    const rows = [revised("a", 100, 70, 100), marked, revised("a", 70, 100, 70)];
    const got = await read(world("t1", rows, { refunds: [paidBackOf("adv1", "30.00")] }));
    expect(got.invoices).toMatchObject([{ lowered: 0, totalAfter: 100, paidBack: 30 }]);
  });

  it("covers the last 7 days in the business's own zone", async () => {
    // Now is the 10th in Chicago: the window opens on the 4th at 00:00 there (06:00Z, before the clocks move).
    const p = world("t1", [
      revised("old", 100, 80, 100, { createdAt: new Date("2026-03-04T05:59:00.000Z") }),
      revised("a", 100, 80, 100, { createdAt: new Date("2026-03-04T06:00:00.000Z") }),
    ]);
    expect((await read(p)).invoices.map((i) => i.invoiceId)).toEqual(["a"]);
  });

  it("a cut just before midnight is shown the next morning, and gone after the window", async () => {
    // 23:59 on the 10th in Chicago (daylight time, UTC-5).
    const p = world("t1", [
      revised("a", 100, 80, 100, { createdAt: new Date("2026-03-11T04:59:00.000Z") }),
    ]);
    const on = async (iso: string) => (await read(p, new Date(iso))).count;
    expect(await on("2026-03-11T13:00:00.000Z")).toBe(1);
    expect(await on("2026-03-17T04:59:00.000Z")).toBe(1); // still the 16th there
    expect(await on("2026-03-17T05:01:00.000Z")).toBe(0);
  });

  it("the literal route is registered before GET /invoices/:id", () => {
    const list: unknown[] = Reflect.getMetadata("controllers", InvoicesModule);
    expect(list.indexOf(LoweredAfterPaymentController)).toBeGreaterThanOrEqual(0);
    expect(list.indexOf(LoweredAfterPaymentController)).toBeLessThan(
      list.indexOf(InvoicesController),
    );
  });

  it("two businesses never mix", async () => {
    const rows = [revised("a", 100, 80, 100), revised("z", 50, 10, 50, { tenantId: "t2" })];
    expect((await read(world("t1", rows))).total).toBe(20);
    expect((await read(world("t2", rows))).invoices).toEqual([]); // t2 has no invoice row here
  });

  const may = (role: UserRole, canActAsDriver = false) =>
    new RolesGuard(new Reflector()).canActivate({
      getHandler: () => LoweredAfterPaymentController.prototype.read,
      getClass: () => LoweredAfterPaymentController,
      switchToHttp: () => ({ getRequest: () => ({ user: { role, canActAsDriver } }) }),
    } as never);

  it("only an admin may call it (a clerk or driver is refused: 403)", () => {
    expect(may(UserRole.TENANT_ADMIN)).toBe(true);
    expect(may(UserRole.OPERATOR)).toBe(false);
    expect(may(UserRole.OPERATOR, true)).toBe(false);
    expect(may(UserRole.DRIVER)).toBe(false);
    expect(may(UserRole.CUSTOMER)).toBe(false);
  });
});
