import { execFileSync } from "child_process";
import { readFileSync } from "fs";
import { join } from "path";
import { ServiceUnavailableException } from "@nestjs/common";
import { readAuditHistory } from "../audit/audit-history-query";
import { pickCustomerInvoiceFields } from "../common/staff-only-fields";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import { InvoicesService } from "./invoices.service";
import { movedLines, movedPricesOf } from "./moved-prices";

/** W-3621 T9: the prices a move wrote down are for staff on the invoice itself, and they never stop it from opening. */
const line = {
  id: "l1",
  orderItemId: null,
  productId: "p1",
  unitLabel: null,
  unitsPerBox: null,
  qty: 5,
  unitPrice: 20,
  subtotal: 100,
  priceType: "STANDARD",
  overrideReason: "deal for a",
};
const meta = {
  v: 1,
  via: "USER",
  before: { customerId: "a" },
  after: { customerId: "b" },
  reason: null,
  refs: [],
  extra: { lines: movedLines([line]), paidBy: "NEW_CUSTOMER" },
};
const inv = {
  id: "i1",
  tenantId: "t1",
  customerId: "b",
  status: "SENT",
  total: 100,
  items: [line],
};

function prismaWith(findMany: jest.Mock) {
  const db = {
    auditLog: {
      findMany,
      groupBy: jest.fn().mockResolvedValue([]),
      count: jest.fn().mockResolvedValue(0),
      findFirst: jest.fn().mockResolvedValue(null),
    },
    invoice: {
      findUnique: jest.fn().mockResolvedValue({ ...inv, dueDate: null, payments: [] }),
    },
    customer: { findFirst: jest.fn().mockResolvedValue({ id: "b" }) },
    creditNote: { findMany: jest.fn().mockResolvedValue([]) },
    creditNoteItem: { findMany: jest.fn().mockResolvedValue([]) },
    returnItem: { findMany: jest.fn().mockResolvedValue([]) },
    buyerPaymentRequest: { findMany: jest.fn().mockResolvedValue([]) },
    product: { findMany: jest.fn().mockRejectedValue(new ServiceUnavailableException()) },
  };
  return { getTenantId: () => null, forTenant: () => db } as never;
}
const admin = { sub: "u0", role: "TENANT_ADMIN" as const, tenantId: "t1" };
const moves = () => jest.fn().mockResolvedValue([{ meta }]);

function serviceWith(read: jest.Mock) {
  const service = new (InvoicesService as unknown as new (...a: unknown[]) => InvoicesService)(
    ...Array(14).fill(undefined),
  );
  Object.assign(service, {
    prisma: prismaWith(read),
    systemConfig: {
      get: jest.fn().mockResolvedValue(null),
      getAll: jest.fn().mockResolvedValue({}),
    },
  });
  return service;
}

describe("W-3621 T9: who gets the moved prices", () => {
  it("prices that can't be read (503) leave the price before, and the invoice opens", async () => {
    expect(await movedPricesOf(prismaWith(moves()), undefined, inv, admin)).toEqual([
      { id: "l1", was: 20, reason: "deal for a", unread: true },
    ]);
  });

  it("past moves that can't be read (503) leave the prices out, and the invoice opens for staff", async () => {
    const read = jest.fn().mockRejectedValue(new ServiceUnavailableException());
    const out = await serviceWith(read).findOne("i1", admin as never);
    expect(read).toHaveBeenCalled();
    expect(out).toMatchObject({ id: "i1", total: 100 });
    expect((out as { movedPrices?: unknown }).movedPrices).toBeUndefined();
  });

  it.each([
    ["the buyer app (it reads without a user)", undefined],
    ["a customer's own sign-in", { sub: "u1", role: "CUSTOMER", tenantId: "t1" }],
    ["a driver", { sub: "u2", role: "DRIVER", tenantId: "t1" }],
  ])("%s gets nothing, and nothing is read for it", async (_name, user) => {
    const read = moves();
    const out = await serviceWith(read).findOne("i1", user as never);
    expect((out as { movedPrices?: unknown }).movedPrices).toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(
      pickCustomerInvoiceFields({ ...out, movedPrices: [{ id: "l1", was: 20 }] }),
    ).not.toHaveProperty("movedPrices");
  });

  it.each([
    ["was on the invoice when it came: not theirs", "o1", undefined, "p1"],
    ["was made again under new ids: not theirs", "o2", undefined, "p1"],
    ["is of a product that wasn't there: theirs", "o2", 20, "p2"],
    ["came with a move that wrote no lines down: not theirs", "o2", undefined, null],
  ])(
    "a line whose earlier price can't be told apart %s",
    async (_name, orderItemId, price, productId) => {
      const at = (id: string, unitPrice: number) => ({ ...line, id, orderItemId, unitPrice });
      const came = ["x1", "x2"].map((id) => ({ ...at(id, 20), orderItemId: "o1", productId }));
      const step = (from: string, to: string, items?: object[]) => ({
        meta: {
          ...meta,
          before: { customerId: from },
          after: { customerId: to },
          extra: items && { lines: movedLines(items) },
        },
      });
      const read = jest
        .fn()
        .mockResolvedValue([
          step("a", "b", [at("l1", 19), at("l2", 19)]),
          step("b", "a", [at("l1", 20), at("l2", 20)]),
          step("a", "b", productId ? came : undefined),
        ]);
      const items = [at("l1", 19), at("l2", 19)];
      const out = await movedPricesOf(prismaWith(read), undefined, { ...inv, items }, admin);
      expect(out?.map((m) => m.price)).toEqual([price, price]);
    },
  );

  it.each([
    [
      "a line that is only named says so with its price",
      { priceType: "PROMO" },
      { price: 20, left: true },
    ],
    ["any other line has nothing to offer", {}, {}],
  ])("back at a former customer, the price already right: %s", async (_name, more, then) => {
    const back = { before: { customerId: "b" }, after: { customerId: "a" } };
    const read = jest.fn().mockResolvedValue([{ meta }, { meta: { ...meta, ...back } }]);
    const out = await movedPricesOf(
      prismaWith(read),
      undefined,
      {
        ...inv,
        items: [{ ...line, ...more }],
      },
      admin,
    );
    expect(out).toEqual([{ id: "l1", was: 20, reason: "deal for a", ...then }]);
  });

  it.each([
    [true, undefined],
    [false, true],
  ])(
    "a limited person, the price switch %s: a former price is only named without it",
    async (on, left) => {
      const effective = { groups: [], priceEditAllowed: on } as never;
      jest.spyOn(OperatorPermissionsService.prototype, "effective").mockResolvedValue(effective);
      const step = (from: string, to: string, unitPrice: number) => ({
        meta: {
          ...meta,
          before: { customerId: from },
          after: { customerId: to },
          extra: { lines: movedLines([{ ...line, unitPrice }]) },
        },
      });
      const read = jest.fn().mockResolvedValue([step("a", "b", 20), step("b", "a", 18)]);
      const clerk = { sub: "u3", role: "OPERATOR" as const, tenantId: "t1" };
      const out = await movedPricesOf(prismaWith(read), undefined, inv, clerk);
      expect(out).toMatchObject([{ price: 18, back: true }]);
      expect(out![0].left).toBe(left);
      jest.restoreAllMocks();
    },
  );

  it.each([
    ["one line, at 18.00 its own discount", "SENT", 1, 0, true],
    ["two lines, together the invoice's discount", "SENT", 2, 20, true],
    ["two lines, a dollar more than that", "SENT", 2, 19, undefined],
    ["a draft, which may be 0.00", "DRAFT", 1, 0, undefined],
  ])(
    "prices that would bring the invoice to 0.00: %s",
    async (_name, status, n, discount, left) => {
      // 5 x 20.00 - 90.00 = 10.00 a line; at 18.00 nothing is left of it
      const own = n === 1 ? 90 : 80;
      const items = Array.from({ length: n }, (_, i) => {
        return { ...line, id: `l${i}`, productId: `p${i}`, discount: own, subtotal: 100 - own };
      });
      const step = (from: string, to: string, unitPrice: number) => ({
        meta: {
          ...meta,
          before: { customerId: from },
          after: { customerId: to },
          extra: { lines: movedLines(items.map((l) => ({ ...l, unitPrice }))) },
        },
      });
      const read = jest.fn().mockResolvedValue([step("a", "b", 20), step("b", "a", 18)]);
      const total = n * (100 - own) - discount;
      const out = await movedPricesOf(
        prismaWith(read),
        undefined,
        { ...inv, status, items, total, discount, shippingFee: 0 },
        admin,
      );
      expect(out).toHaveLength(n);
      for (const m of out!) expect([m.price, m.back, m.left]).toEqual([18, true, left]);
    },
  );

  it("two prices that together would bring it to 0.00, though all three would not: the two are only named", async () => {
    // 5 x 20.00 a line, 285.00 off: 15.00 left. Two go down by 10.00, one goes up by 10.00.
    const items = ["l0", "l1", "l2"].map((id, i) => ({
      ...line,
      id,
      productId: `p${i}`,
      subtotal: 100,
    }));
    const step = (from: string, to: string, prices: number[]) => ({
      meta: {
        ...meta,
        before: { customerId: from },
        after: { customerId: to },
        extra: { lines: movedLines(items.map((l, i) => ({ ...l, unitPrice: prices[i] }))) },
      },
    });
    const moves = [step("a", "b", [20, 20, 20]), step("b", "a", [18, 18, 22])];
    const out = await movedPricesOf(
      prismaWith(jest.fn().mockResolvedValue(moves)),
      undefined,
      { ...inv, status: "SENT", items, total: 15, discount: 285, shippingFee: 0 },
      admin,
    );
    expect(out!.map((m) => [m.price, m.left])).toEqual([
      [18, true],
      [18, true],
      [22, undefined],
    ]);
  });

  it("History shows the move without its lines", async () => {
    const row = {
      id: "e1",
      createdAt: new Date("2026-12-05T10:00:00.000Z"),
      userId: null,
      impersonatedBy: null,
      action: "invoice.customer-changed",
      entityType: "invoice",
      entityId: "i1",
      meta,
    };
    const db = {
      auditLog: { findMany: jest.fn().mockResolvedValue([row]) },
      invoicePayment: { findMany: jest.fn().mockResolvedValue([]) },
      emailDelivery: { findMany: jest.fn().mockResolvedValue([]) },
      user: { findMany: jest.fn().mockResolvedValue([]) },
      customer: { findMany: jest.fn().mockResolvedValue([]) },
    };
    const page = await readAuditHistory(
      db as never,
      {
        tenantId: "t1",
        tenantContext: null,
        costVisible: true,
        entity: { type: "invoice", id: "i1" },
      } as never,
    );
    expect(page.entries).toHaveLength(1);
    expect(JSON.stringify(page)).not.toMatch(/unitPrice|deal for a/);
  });

  it("only the invoice read asks for them (no list, PDF or email), and every writer of a move sends `lines`", () => {
    const src = join(__dirname, "..");
    const files = (pattern: string) =>
      execFileSync(
        "git",
        ["grep", "-lE", pattern, "--", "*.ts", ":!*.spec.ts", ":!**/testing/**"],
        {
          cwd: src,
          encoding: "utf8",
        },
      )
        .trim()
        .split("\n");
    expect(files("movedPricesOf")).toEqual([
      "invoices/invoice-find-one.ts",
      "invoices/moved-prices.ts",
    ]);
    const writes = files('"invoice\\.customer-changed"').flatMap((f) =>
      readFileSync(join(src, f), "utf8")
        .split("writeAuditEvent(")
        .slice(1)
        .filter((call) => /^[^]{0,120}action: "invoice\.customer-changed"/.test(call)),
    );
    expect(writes).toHaveLength(1);
    for (const call of writes) expect(call.slice(0, 900)).toContain("lines: movedLines(");
  });
});
