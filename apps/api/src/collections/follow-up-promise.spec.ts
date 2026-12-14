import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { FollowUpService } from "./follow-up.service";
import { followUpWorklist } from "./follow-up-worklist";

/** W-1983: record and clear a promise to pay; the worklist holds the invoice off until the promise date. */
const TODAY = "2026-12-05";
const NOW = new Date("2026-12-05T15:00:00.000Z");

function harness(invoice: Record<string, unknown> | null = { customerId: "c1", status: "SENT" }) {
  const tx = {
    collectionEntry: { create: jest.fn().mockResolvedValue({ id: "e1" }) },
    invoiceFollowUpState: {
      createMany: jest.fn().mockResolvedValue({ count: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
  };
  const prisma = {
    getTenantId: () => "t1",
    invoice: { findFirst: jest.fn().mockResolvedValue(invoice) },
    invoiceFollowUpState: { findFirst: jest.fn().mockResolvedValue(null) },
    tenantTransaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { tx, prisma, svc: new FollowUpService(prisma as never) };
}
const input = { invoiceId: "i1", amount: 50.005, date: "2026-12-20" };

describe("FollowUpService.recordPromise", () => {
  it("writes a PROMISE entry and the invoice state, amount rounded, all tenant scoped", async () => {
    const h = harness();
    await h.svc.recordPromise("u1", input, TODAY);
    expect(h.prisma.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", tenantId: "t1" } }),
    );
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      customerId: "c1",
      invoiceId: "i1",
      kind: "PROMISE",
      promiseAmount: 50.01,
      userId: "u1",
    });
    expect(h.tx.invoiceFollowUpState.createMany.mock.calls[0][0]).toMatchObject({
      data: [{ tenantId: "t1", invoiceId: "i1" }],
      skipDuplicates: true,
    });
    const upd = h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0];
    expect(upd.where).toEqual({ tenantId: "t1", invoiceId: "i1" });
    expect(upd.data.promiseAmount).toBe(50.01);
    expect((upd.data.promiseDate as Date).toISOString().slice(0, 10)).toBe("2026-12-20");
  });

  it("a second promise replaces the first and logs a second entry", async () => {
    const h = harness();
    await h.svc.recordPromise("u1", input, TODAY);
    await h.svc.recordPromise("u1", { ...input, date: "2026-12-30" }, TODAY);
    expect(h.tx.collectionEntry.create).toHaveBeenCalledTimes(2);
    expect(h.tx.invoiceFollowUpState.updateMany).toHaveBeenCalledTimes(2);
  });

  it.each(["PAID", "VOID", "WRITTEN_OFF"])("refuses a %s invoice with 409", async (status) => {
    const h = harness({ customerId: "c1", status });
    await expect(h.svc.recordPromise("u1", input, TODAY)).rejects.toThrow(ConflictException);
    expect(h.prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  it("404 for another tenant's invoice (the tenant-scoped read finds nothing)", async () => {
    const h = harness(null);
    await expect(h.svc.recordPromise("u1", input, TODAY)).rejects.toThrow(NotFoundException);
  });

  it("refuses a past date and a malformed date", async () => {
    const h = harness();
    await expect(
      h.svc.recordPromise("u1", { ...input, date: "2026-12-04" }, TODAY),
    ).rejects.toThrow(BadRequestException);
    await expect(
      h.svc.recordPromise("u1", { ...input, date: "12/20/2026" }, TODAY),
    ).rejects.toThrow(BadRequestException);
  });
});

describe("FollowUpService.clearPromise", () => {
  it("clears the state and logs PROMISE_CLEARED, tenant scoped", async () => {
    const h = harness();
    h.prisma.invoiceFollowUpState.findFirst.mockResolvedValue({ promiseDate: new Date() });
    expect(await h.svc.clearPromise("u1", "i1")).toEqual({ cleared: true });
    expect(h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0]).toEqual({
      where: { tenantId: "t1", invoiceId: "i1" },
      data: { promiseAmount: null, promiseDate: null },
    });
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      kind: "PROMISE_CLEARED",
      tenantId: "t1",
      invoiceId: "i1",
    });
  });

  it("clearing twice is a no-op", async () => {
    const h = harness();
    expect(await h.svc.clearPromise("u1", "i1")).toEqual({ cleared: false });
    expect(h.prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  it("404 for another tenant's invoice", async () => {
    await expect(harness(null).svc.clearPromise("u1", "i1")).rejects.toThrow(NotFoundException);
  });
});

describe("followUpWorklist promises", () => {
  const sqlRow = (id: string) => ({
    id,
    invoiceNumber: id,
    customerId: "c1",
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
  const run = async (promises: unknown[]) => {
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([sqlRow("live"), sqlRow("missed"), sqlRow("none"), sqlRow("today")])
      .mockResolvedValueOnce(promises)
      .mockResolvedValue([{ id: "c1", businessName: "Acme Market" }]);
    return followUpWorklist(
      {
        db: { $queryRaw, $executeRaw: jest.fn() },
        policies: { resolve: jest.fn().mockResolvedValue(10) },
        tenantContext: null,
      },
      "t1",
      { now: NOW },
    );
  };
  const p = (invoiceId: string, day: string) => ({
    invoiceId,
    promiseAmount: "40.00",
    promiseDate: new Date(`${day}T00:00:00.000Z`),
  });

  it("hides a live promise through its date, then shows it flagged missed", async () => {
    const page = await run([
      p("live", "2026-12-10"),
      p("today", "2026-12-05"),
      p("missed", "2026-12-04"),
    ]);
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["missed", "none"]);
    expect(page.rows[0].promise).toEqual({ amount: 40, date: "2026-12-04", missed: true });
    expect(page.rows[1].promise).toBeNull();
  });

  it("an invoice with no collection state behaves as before", async () => {
    const page = await run([]);
    expect(page.rows).toHaveLength(4);
    expect(page.rows.every((r) => r.promise === null)).toBe(true);
  });
});

describe("FollowUpController promise routes", () => {
  const { FollowUpController } = require("./follow-up.controller");
  const user = { sub: "u1" } as never;
  it("record and clear call the writer with the JWT user, refuse no tenant", async () => {
    const svc = { recordPromise: jest.fn().mockResolvedValue({}), clearPromise: jest.fn() };
    const prisma = {
      getTenantId: () => "t1",
      tenantConfig: { findUnique: jest.fn().mockResolvedValue(null) },
    };
    const c = new FollowUpController(prisma as never, {} as never, svc as never);
    await c.recordPromise({ invoiceId: "i1", amount: 5, date: "2999-01-01" }, user);
    expect(svc.recordPromise.mock.calls[0][0]).toBe("u1");
    await c.clearPromise("i1", user);
    expect(svc.clearPromise).toHaveBeenCalledWith("u1", "i1");
    const none = new FollowUpController(
      { getTenantId: () => null } as never,
      {} as never,
      svc as never,
    );
    await expect(none.clearPromise("i1", user)).rejects.toThrow();
  });
});

describe("promise range and the Promised list", () => {
  it("refuses a date more than a year out", async () => {
    const h = harness();
    await expect(
      h.svc.recordPromise("u1", { ...input, date: "2027-12-06" }, TODAY),
    ).rejects.toThrow(BadRequestException);
    await expect(
      h.svc.recordPromise("u1", { ...input, date: "2027-12-05" }, TODAY),
    ).resolves.toBeDefined();
  });

  const row = (id: string) => ({
    id,
    invoiceNumber: id,
    customerId: "c1",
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
  const run = async (promised: boolean) => {
    const $queryRaw = jest
      .fn()
      .mockResolvedValueOnce([row("live"), row("none")])
      .mockResolvedValueOnce([
        {
          invoiceId: "live",
          promiseAmount: "40.00",
          promiseDate: new Date("2026-12-10T00:00:00.000Z"),
        },
      ])
      .mockResolvedValue([{ id: "c1", businessName: "Acme Market" }]);
    const page = await followUpWorklist(
      {
        db: { $queryRaw, $executeRaw: jest.fn() },
        policies: { resolve: jest.fn().mockResolvedValue(10) },
        tenantContext: null,
      },
      "t1",
      { now: NOW, promised },
    );
    return { page, $queryRaw };
  };

  it("promised mode lists only live promises, flagged not missed", async () => {
    const { page } = await run(true);
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["live"]);
    expect(page.rows[0].promise).toEqual({ amount: 40, date: "2026-12-10", missed: false });
  });

  it("the promise read is one query bound to the invoices in hand", async () => {
    const { $queryRaw } = await run(false);
    const sql = $queryRaw.mock.calls[1][0];
    expect(sql.values).toEqual(expect.arrayContaining(["t1", "live", "none"]));
  });
});
