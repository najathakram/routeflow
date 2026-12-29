import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { SetCollectorDto } from "./dto/collector.dto";
import { FollowUpService } from "./follow-up.service";
import { followUpWorklist } from "./follow-up-worklist";
import { collectorWhere } from "./collector-flags";

/** W-1985: assign a collector to a customer, and filter the worklist and the invoice list by collector. */
function harness(opts: { customer?: unknown; staff?: unknown; current?: string | null } = {}) {
  const tx = {
    customerCollectionState: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      findFirst: jest.fn().mockResolvedValue({ collectorUserId: opts.current ?? null }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    collectionEntry: { create: jest.fn().mockResolvedValue({ id: "e1" }) },
  };
  const prisma = {
    getTenantId: () => "t1",
    customer: {
      findFirst: jest.fn().mockResolvedValue("customer" in opts ? opts.customer : { id: "c1" }),
    },
    user: { findFirst: jest.fn().mockResolvedValue("staff" in opts ? opts.staff : { id: "s1" }) },
    tenantTransaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { tx, prisma, svc: new FollowUpService(prisma as never) };
}

describe("FollowUpService.setCollector", () => {
  it("assigns: updates the state row and logs COLLECTOR_ASSIGNED with old and new, tenant scoped", async () => {
    const h = harness({ current: "s0" });
    expect(await h.svc.setCollector("u1", "c1", "s1")).toEqual({
      changed: true,
      collectorUserId: "s1",
    });
    expect(h.prisma.customer.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "c1", tenantId: "t1", deletedAt: null } }),
    );
    expect(h.prisma.user.findFirst.mock.calls[0][0].where).toEqual({
      id: "s1",
      tenantId: "t1",
      status: "ACTIVE",
      NOT: {
        role: "OPERATOR",
        deniedCapabilities: {
          hasSome: ["ALL_EXCEPT_INVOICING", "ALL_EXCEPT_INVOICING_AND_PAYMENTS"],
        },
      },
      role: { in: ["OPERATOR", "TENANT_ADMIN"] },
    });
    expect(h.tx.customerCollectionState.updateMany).toHaveBeenCalledWith({
      where: { tenantId: "t1", customerId: "c1", collectorUserId: "s0" },
      data: { collectorUserId: "s1" },
    });
    const data = h.tx.collectionEntry.create.mock.calls[0][0].data;
    expect(data).toMatchObject({ tenantId: "t1", customerId: "c1", kind: "COLLECTOR_ASSIGNED" });
    expect(JSON.parse(data.note)).toEqual({ from: "s0", to: "s1" });
  });

  it("null clears without checking a user, and logs the change", async () => {
    const h = harness({ current: "s0" });
    expect(await h.svc.setCollector("u1", "c1", null)).toEqual({
      changed: true,
      collectorUserId: null,
    });
    expect(h.prisma.user.findFirst).not.toHaveBeenCalled();
    expect(JSON.parse(h.tx.collectionEntry.create.mock.calls[0][0].data.note)).toEqual({
      from: "s0",
      to: null,
    });
  });

  it("the same collector again, or clearing none, is a no-op: no write, no log", async () => {
    for (const [current, next] of [
      ["s1", "s1"],
      [null, null],
    ] as const) {
      const h = harness({ current });
      expect((await h.svc.setCollector("u1", "c1", next)).changed).toBe(false);
      expect(h.tx.customerCollectionState.updateMany).not.toHaveBeenCalled();
      expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
    }
  });

  it("lost a race (the collector moved since we read it): 409 and nothing is logged", async () => {
    const h = harness({ current: "s0" });
    h.tx.customerCollectionState.updateMany.mockResolvedValue({ count: 0 });
    await expect(h.svc.setCollector("u1", "c1", "s1")).rejects.toThrow(ConflictException);
    expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
  });

  it("another tenant's customer is a 404", async () => {
    const h = harness({ customer: null });
    await expect(h.svc.setCollector("u1", "c1", "s1")).rejects.toThrow(NotFoundException);
    expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
  });

  it("a collector of another tenant, inactive or of the wrong role is a 400 (the lookup finds none)", async () => {
    const h = harness({ staff: null });
    await expect(h.svc.setCollector("u1", "c1", "s9")).rejects.toThrow(BadRequestException);
    expect(h.prisma.tenantTransaction).not.toHaveBeenCalled();
  });
});

describe("SetCollectorDto", () => {
  it("takes a user id or null, nothing else", async () => {
    const bad = (o: object) => validate(plainToInstance(SetCollectorDto, o));
    expect(await bad({ collectorUserId: "s1" })).toHaveLength(0);
    expect(await bad({ collectorUserId: null })).toHaveLength(0);
    expect(await bad({ collectorUserId: 5 })).not.toHaveLength(0);
    expect(await bad({})).not.toHaveLength(0);
    expect(await bad({ collectorUserId: "" })).not.toHaveLength(0);
  });
});

describe("followUpWorklist collector filter", () => {
  const NOW = new Date("2026-12-05T15:00:00.000Z");
  const sqlRow = (id: string, customerId: string) => ({
    id,
    invoiceNumber: id,
    customerId,
    status: "SENT",
    orderStatus: null,
    total: "100.00",
    confirmedPaid: "0.00",
    dueDate: new Date("2026-11-25T00:00:00.000Z"),
    issueDate: new Date("2026-11-01T00:00:00.000Z"),
    sentAt: new Date("2026-11-01T00:00:00.000Z"),
    depositPercent: null,
    depositDueDate: null,
    expectedPaymentMethod: null,
  });
  const all = [sqlRow("a", "c1"), sqlRow("b", "c2"), sqlRow("c", "c3"), sqlRow("d", "c1")];
  // c1 -> s1, c2 -> s2, c3 unassigned; "d" is disputed, "c" has a live promise.
  const run = async (opts: Parameters<typeof followUpWorklist>[2] = {}) => {
    const $queryRaw = jest.fn().mockImplementation(async (sql: { strings?: string[] }) => {
      const text = (sql.strings ?? []).join(" ");
      if (text.includes("CustomerCollectionState"))
        return [
          { customerId: "c1", collectorUserId: "s1" },
          { customerId: "c2", collectorUserId: "s2" },
        ];
      if (text.includes("DISPUTE_OPENED")) return [];
      if (text.includes("'CONTACT'"))
        return [
          {
            customerId: "c1",
            createdAt: new Date("2026-12-04T10:00:00.000Z"),
            channel: "EMAIL",
            username: "pat",
            userId: "s7",
          },
        ];
      if (text.includes('"Customer"')) return [{ id: "c1", businessName: "Acme" }];
      if (text.includes("InvoiceFollowUpState"))
        return [
          {
            invoiceId: "d",
            promiseAmount: null,
            promiseDate: null,
            disputeOpenedAt: new Date("2026-12-01T00:00:00.000Z"),
            disputeReason: "r",
          },
          {
            invoiceId: "c",
            promiseAmount: "10.00",
            promiseDate: new Date("2026-12-10T00:00:00.000Z"),
            disputeOpenedAt: null,
            disputeReason: null,
          },
        ];
      if (text.includes("PENDING")) return [];
      return all;
    });
    const page = await followUpWorklist(
      {
        db: { $queryRaw, $executeRaw: jest.fn() },
        policies: { resolve: jest.fn().mockResolvedValue(10) },
        tenantContext: null,
      },
      "t1",
      { now: NOW, ...opts },
    );
    return page;
  };
  const ids = (p: { rows: Array<{ invoiceId: string }> }) => p.rows.map((r) => r.invoiceId).sort();

  it("All lists everyone and every row names its collector (null = Unassigned)", async () => {
    const p = await run({});
    expect(ids(p)).toEqual(["a", "b"]);
    expect(p.rows.find((r) => r.invoiceId === "a")?.collectorUserId).toBe("s1");
  });

  it("W-1986: a row carries the customer's last contact (when, who, channel); none = null", async () => {
    const p = await run({});
    expect(p.rows.find((r) => r.invoiceId === "a")?.lastContact).toEqual({
      at: "2026-12-04T10:00:00.000Z",
      by: "pat",
      byId: "s7",
      invoiceId: null,
      channel: "EMAIL",
    });
    expect(p.rows.find((r) => r.invoiceId === "b")?.lastContact).toBeNull();
  });

  it("a user id keeps that collector's customers, across each lens", async () => {
    expect(ids(await run({ collector: "s1" }))).toEqual(["a"]);
    expect(ids(await run({ collector: "s1", disputed: true }))).toEqual(["d"]);
    expect(ids(await run({ collector: "s2", disputed: true }))).toEqual([]);
    expect(ids(await run({ collector: "s2" }))).toEqual(["b"]);
  });

  it("unassigned keeps customers with no collector, across each lens", async () => {
    expect(ids(await run({ collector: "unassigned", promised: true }))).toEqual(["c"]);
    expect(ids(await run({ collector: "unassigned" }))).toEqual([]);
    expect((await run({ promised: true })).rows[0].collectorUserId).toBeNull();
  });

  it("keeps paging: the filter runs before the page is cut", async () => {
    const first = await run({ collector: "s1", limit: 1 });
    expect(first.rows).toHaveLength(1);
    expect(first.hasMore).toBe(false); // d is disputed, so s1 has one overdue row
    const none = await run({ collector: "s2", limit: 1, offset: 1 });
    expect(none.rows).toEqual([]);
  });
});

describe("collectorWhere (the invoice list filter)", () => {
  it("is null with no filter, resolves me, and matches unassigned on a missing row or a null", () => {
    expect(collectorWhere(undefined, "u1")).toBeNull();
    expect(collectorWhere("me", "u1")).toEqual({
      customer: { collectionState: { collectorUserId: "u1" } },
    });
    expect(collectorWhere("s2", "u1")).toEqual({
      customer: { collectionState: { collectorUserId: "s2" } },
    });
    expect(collectorWhere("unassigned", "u1")).toEqual({
      customer: { OR: [{ collectionState: null }, { collectionState: { collectorUserId: null } }] },
    });
  });
});

describe("the invoice list's collector filter (staff only)", () => {
  const { listInvoices } = require("../invoices/invoice-list");
  const run = async (user: unknown, query: object) => {
    const findMany = jest.fn().mockResolvedValue([]);
    const db = {
      invoice: { findMany, count: jest.fn().mockResolvedValue(0) },
      auditLog: { groupBy: jest.fn().mockResolvedValue([]) },
      customer: { findFirst: jest.fn().mockResolvedValue({ id: "c1" }) },
    };
    const prisma = {
      forTenant: () => db,
      getTenantId: () => "t1",
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    await listInvoices(
      { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: null }) },
      query,
      user,
    );
    return findMany.mock.calls[0][0];
  };

  it("staff: collector=me is ANDed in and the row reads the collector; a buyer's filter and select are ignored", async () => {
    const staff = await run({ role: "OPERATOR", sub: "u1" }, { collector: "me" });
    expect(staff.where.AND).toContainEqual({
      customer: { collectionState: { collectorUserId: "u1" } },
    });
    expect(staff.include.customer.select.collectionState).toBeDefined();
    const buyer = await run({ role: "CUSTOMER", sub: "b1" }, { collector: "me" });
    expect(buyer.where.AND).toBeUndefined();
    expect(buyer.include.customer.select.collectionState).toBeUndefined();
  });
});
