import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { LoweredAfterPaymentController } from "./lowered-after-payment.controller";
import { readLoweredAfterPayment } from "./lowered-after-payment";

/** W-2590 (ruling 10): the day's lowered paid invoices, read from `invoice.revised` rows and the credits they made. */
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

/** A tenant client over in-memory rows: only the filters the reader uses. */
function world(tenant: string, rows: any[], o: { refunds?: any[]; voided?: string[] } = {}) {
  const mine = <T extends { tenantId: string }>(all: T[]) =>
    all.filter((r) => r.tenantId === tenant);
  const inRange = (r: any, w: any) =>
    r.createdAt >= w.createdAt.gte && r.createdAt < w.createdAt.lt && r.action === w.action;
  const ids = [...new Set(rows.map((r) => r.entityId))];
  const invoices = ids.map((id) => ({
    tenantId: "t1",
    id,
    invoiceNumber: `INV-${id}`,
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
    user: { findMany: jest.fn(async () => [{ id: "u1", username: "sam" }]) },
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
const read = (p: ReturnType<typeof world>) => readLoweredAfterPayment(p as never, NOW);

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
          totalBefore: 100,
          totalAfter: 80,
          lowered: 20,
          paidBack: 0,
          by: ["sam"],
        },
      ],
    });
  });

  it("lowered then raised back the same day is nothing", async () => {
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

  it("leaves out unpaid, voided, and rows from before with no figures", async () => {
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

  it("support is named as RouteFlow support, never by a user id", async () => {
    const got = await read(world("t1", [revised("a", 100, 80, 100, { impersonatedBy: "s1" })]));
    expect(got.invoices[0].by).toEqual(["RouteFlow support"]);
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

  it("is today in the business's own zone", async () => {
    const p = world("t1", [
      revised("a", 100, 80, 100, { createdAt: new Date("2026-03-10T03:00:00.000Z") }), // the 9th in Chicago
    ]);
    expect((await read(p)).count).toBe(0);
  });

  it("a cut just before the business's midnight counts for that day only", async () => {
    // 23:59 on the 10th in Chicago (daylight time, UTC-5).
    const p = world("t1", [
      revised("a", 100, 80, 100, { createdAt: new Date("2026-03-11T04:59:00.000Z") }),
    ]);
    expect((await read(p)).count).toBe(1);
    const nextDay = await readLoweredAfterPayment(p as never, new Date("2026-03-11T05:01:00.000Z"));
    expect(nextDay.count).toBe(0);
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
