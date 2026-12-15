import * as fs from "fs";
import * as path from "path";
import { ConflictException, NotFoundException } from "@nestjs/common";
import { validate } from "class-validator";
import { plainToInstance } from "class-transformer";
import { OpenDisputeDto, ResolveDisputeDto } from "./dto/dispute.dto";
import { FollowUpService } from "./follow-up.service";
import { followUpWorklist } from "./follow-up-worklist";

/** W-1984: open and resolve an invoice dispute: a flag only; the worklist moves the invoice to Disputed. */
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
    tenantTransaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
  };
  return { tx, prisma, svc: new FollowUpService(prisma as never) };
}

describe("FollowUpService.openDispute", () => {
  it("claims the state row and logs DISPUTE_OPENED with the reason, tenant scoped", async () => {
    const h = harness();
    await h.svc.openDispute("u1", { invoiceId: "i1", reason: "  Short shipped  " });
    expect(h.prisma.invoice.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: "i1", tenantId: "t1" } }),
    );
    const upd = h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0];
    expect(upd.where).toEqual({ tenantId: "t1", invoiceId: "i1", disputeOpenedAt: null });
    expect(upd.data.disputeReason).toBe("Short shipped");
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t1",
      customerId: "c1",
      invoiceId: "i1",
      kind: "DISPUTE_OPENED",
      note: "Short shipped",
      userId: "u1",
    });
  });

  it("opening twice is a 409 and logs nothing the second time", async () => {
    const h = harness();
    h.tx.invoiceFollowUpState.updateMany.mockResolvedValue({ count: 0 });
    await expect(h.svc.openDispute("u1", { invoiceId: "i1", reason: "x" })).rejects.toThrow(
      ConflictException,
    );
    expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
  });

  it.each(["PAID", "VOID", "WRITTEN_OFF"])("refuses a %s invoice with 409", async (status) => {
    const h = harness({ customerId: "c1", status });
    await expect(h.svc.openDispute("u1", { invoiceId: "i1", reason: "x" })).rejects.toThrow(
      ConflictException,
    );
    expect(h.prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  it("404 for another tenant's invoice", async () => {
    await expect(
      harness(null).svc.openDispute("u1", { invoiceId: "i1", reason: "x" }),
    ).rejects.toThrow(NotFoundException);
  });

  it("refuses a blank reason and one over 500 characters", async () => {
    const h = harness();
    await expect(h.svc.openDispute("u1", { invoiceId: "i1", reason: "   " })).rejects.toThrow();
    await expect(
      h.svc.openDispute("u1", { invoiceId: "i1", reason: "x".repeat(501) }),
    ).rejects.toThrow();
    await expect(
      h.svc.openDispute("u1", { invoiceId: "i1", reason: "x".repeat(500) }),
    ).resolves.toBeDefined();
  });

  it("opens again after a resolve: two opens, one resolve, all in the log", async () => {
    const h = harness();
    await h.svc.openDispute("u1", { invoiceId: "i1", reason: "a" });
    await h.svc.resolveDispute("u1", "i1", "ok");
    await h.svc.openDispute("u1", { invoiceId: "i1", reason: "b" });
    expect(h.tx.collectionEntry.create.mock.calls.map((c) => c[0].data.kind)).toEqual([
      "DISPUTE_OPENED",
      "DISPUTE_RESOLVED",
      "DISPUTE_OPENED",
    ]);
  });
});

describe("FollowUpService.resolveDispute", () => {
  it("clears the flag and logs DISPUTE_RESOLVED with the note", async () => {
    const h = harness();
    expect(await h.svc.resolveDispute("u1", "i1", "Credit agreed")).toEqual({ resolved: true });
    expect(h.tx.invoiceFollowUpState.updateMany.mock.calls[0][0]).toEqual({
      where: { tenantId: "t1", invoiceId: "i1", disputeOpenedAt: { not: null } },
      data: { disputeOpenedAt: null, disputeReason: null },
    });
    expect(h.tx.collectionEntry.create.mock.calls[0][0].data).toMatchObject({
      kind: "DISPUTE_RESOLVED",
      note: "Credit agreed",
      tenantId: "t1",
    });
  });

  it("resolving with none open is a no-op", async () => {
    const h = harness();
    h.tx.invoiceFollowUpState.updateMany.mockResolvedValue({ count: 0 });
    expect(await h.svc.resolveDispute("u1", "i1", "n")).toEqual({ resolved: false });
    expect(h.tx.collectionEntry.create).not.toHaveBeenCalled();
  });

  it("needs a note, 404 for another tenant, and works on a paid invoice", async () => {
    await expect(harness().svc.resolveDispute("u1", "i1", " ")).rejects.toThrow();
    await expect(harness(null).svc.resolveDispute("u1", "i1", "n")).rejects.toThrow(
      NotFoundException,
    );
    const paid = harness({ customerId: "c1", status: "PAID" });
    expect(await paid.svc.resolveDispute("u1", "i1", "n")).toEqual({ resolved: true });
  });
});

describe("dispute DTOs", () => {
  it("require a reason and a note, trimmed, at most 500", async () => {
    const bad = (cls: never, o: object) => validate(plainToInstance(cls, o));
    expect(await bad(OpenDisputeDto as never, { invoiceId: "i", reason: "  " })).not.toHaveLength(
      0,
    );
    expect(
      await bad(OpenDisputeDto as never, { invoiceId: "i", reason: "x".repeat(501) }),
    ).not.toHaveLength(0);
    expect(await bad(OpenDisputeDto as never, { invoiceId: "i", reason: "ok" })).toHaveLength(0);
    expect(await bad(ResolveDisputeDto as never, { note: "" })).not.toHaveLength(0);
    expect(await bad(ResolveDisputeDto as never, { note: "done" })).toHaveLength(0);
  });
});

describe("followUpWorklist disputes", () => {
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
  const state = (invoiceId: string, openedAt: string | null, promiseDay?: string) => ({
    invoiceId,
    promiseAmount: promiseDay ? "40.00" : null,
    promiseDate: promiseDay ? new Date(`${promiseDay}T00:00:00.000Z`) : null,
    disputeOpenedAt: openedAt ? new Date(openedAt) : null,
    disputeReason: openedAt ? `why ${invoiceId}` : null,
  });
  const all = [sqlRow("plain"), sqlRow("d-new"), sqlRow("d-old"), sqlRow("both")];
  const run = async (opts: { disputed?: boolean; promised?: boolean }, rows: unknown[]) => {
    const $queryRaw = jest.fn().mockImplementation(async (sql: { strings?: string[] }) => {
      const text = (sql.strings ?? []).join(" ");
      if (text.includes("DISPUTE_OPENED")) return [{ invoiceId: "d-old", username: "pat" }];
      if (text.includes('"Customer"')) return [{ id: "c1", businessName: "Acme Market" }];
      if (text.includes("disputeOpenedAt")) return rows;
      if (text.includes("'CONTACT'")) return [];
      if (text.includes("PENDING")) return [];
      return all;
    });
    return followUpWorklist(
      {
        db: { $queryRaw, $executeRaw: jest.fn() },
        policies: { resolve: jest.fn().mockResolvedValue(10) },
        tenantContext: null,
      },
      "t1",
      { now: NOW, ...opts },
    );
  };
  const rows = [
    state("d-new", "2026-12-04T10:00:00.000Z"),
    state("d-old", "2026-12-01T10:00:00.000Z"),
    state("both", "2026-12-03T10:00:00.000Z", "2026-12-10"),
  ];

  it("an open dispute leaves the Overdue list, even with a live promise", async () => {
    const page = await run({}, rows);
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["plain"]);
    expect(page.rows[0].dispute).toBeNull();
  });

  it("the Disputed lens lists them oldest first with reason, opener and time", async () => {
    const page = await run({ disputed: true }, rows);
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["d-old", "both", "d-new"]);
    expect(page.rows[0].dispute).toEqual({
      reason: "why d-old",
      openedAt: "2026-12-01T10:00:00.000Z",
      by: "pat",
    });
    expect(page.rows[1].dispute?.by).toBeNull();
  });

  it("disputed beats promise: the Promised lens does not list it", async () => {
    const page = await run({ promised: true }, rows);
    expect(page.rows).toEqual([]);
  });

  it("resolving returns it: no open dispute and the invoice is back on Overdue", async () => {
    const page = await run({}, [state("d-new", null), state("both", null, "2026-12-10")]);
    expect(page.rows.map((r) => r.invoiceId)).toEqual(["d-new", "d-old", "plain"]);
  });

  it("no balance, aging or statement reader can see a dispute: disputeOpenedAt (the invoice dispute flag; InvoicePayment.disputeReason is another column) is read only under collections/", () => {
    const root = path.join(__dirname, "..");
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const f = path.join(dir, e.name);
        if (e.isDirectory()) walk(f);
        else if (/\.ts$/.test(e.name) && !/\.spec\.ts$/.test(e.name))
          if (/disputeOpenedAt/.test(fs.readFileSync(f, "utf8")))
            hits.push(path.relative(root, f).split(path.sep).join("/"));
      }
    };
    walk(root);
    expect(hits.filter((h) => !h.startsWith("collections/"))).toEqual([]);
    expect(hits.length).toBeGreaterThan(0);
  });
});

describe("FollowUpController dispute routes", () => {
  const { FollowUpController } = require("./follow-up.controller");
  const user = { sub: "u1" } as never;
  it("call the writer with the JWT user and refuse no tenant", async () => {
    const svc = { openDispute: jest.fn().mockResolvedValue({}), resolveDispute: jest.fn() };
    const c = new FollowUpController(
      { getTenantId: () => "t1" } as never,
      {} as never,
      svc as never,
    );
    await c.openDispute({ invoiceId: "i1", reason: "r" }, user);
    expect(svc.openDispute).toHaveBeenCalledWith("u1", { invoiceId: "i1", reason: "r" });
    await c.resolveDispute("i1", { note: "n" }, user);
    expect(svc.resolveDispute).toHaveBeenCalledWith("u1", "i1", "n");
    const none = new FollowUpController(
      { getTenantId: () => null } as never,
      {} as never,
      svc as never,
    );
    await expect(none.openDispute({ invoiceId: "i1", reason: "r" }, user)).rejects.toThrow();
    await expect(none.resolveDispute("i1", { note: "n" }, user)).rejects.toThrow();
  });
});

describe("disputeFlagOf", () => {
  const { disputeFlagOf } = require("./dispute-flags");
  it("maps an open dispute, and null for none or no state row", () => {
    expect(
      disputeFlagOf({
        followUpState: {
          disputeOpenedAt: new Date("2026-12-01T10:00:00.000Z"),
          disputeReason: "r",
        },
      }),
    ).toEqual({ dispute: { reason: "r", openedAt: "2026-12-01T10:00:00.000Z", by: null } });
    expect(
      disputeFlagOf({ followUpState: { disputeOpenedAt: null, disputeReason: null } }),
    ).toEqual({
      dispute: null,
    });
    expect(disputeFlagOf({ followUpState: null })).toEqual({ dispute: null });
    expect(disputeFlagOf({})).toEqual({ dispute: null });
  });
});

describe("the invoice list's dispute field (staff only)", () => {
  const { listInvoices } = require("../invoices/invoice-list");
  const row = () => ({
    id: "i1",
    status: "SENT",
    total: 100,
    dueDate: new Date("2026-11-23T00:00:00.000Z"),
    payments: [],
    customer: { id: "c1", businessName: "Acme Co" },
    order: null,
    followUpState: { disputeOpenedAt: new Date("2026-12-01T10:00:00.000Z"), disputeReason: "r" },
  });
  const run = async (user?: unknown) => {
    // like the database: the state is only on the row when the include asked for it
    const findMany = jest.fn(async (a: { include: Record<string, unknown> }) => {
      const { followUpState, ...rest } = row();
      return [a.include.followUpState ? { ...rest, followUpState } : rest];
    });
    const db = {
      invoice: { findMany, count: jest.fn().mockResolvedValue(1) },
      auditLog: { groupBy: jest.fn().mockResolvedValue([]) },
    };
    const prisma = {
      forTenant: () => db,
      getTenantId: () => "t1",
      $queryRaw: jest.fn().mockResolvedValue([]),
    };
    const deps = { prisma, resolveTenantInvoiceDefaults: async () => ({ timezone: null }) };
    const out = await listInvoices(deps, {}, user);
    return { out, include: findMany.mock.calls[0][0].include };
  };

  it("a staff row carries dispute and no raw state; a buyer never loads or sees it", async () => {
    const staff = await run({ role: "OPERATOR" });
    expect(staff.include.followUpState).toBeDefined();
    expect(staff.out.data[0].dispute).toEqual({
      reason: "r",
      openedAt: "2026-12-01T10:00:00.000Z",
      by: null,
    });
    expect(staff.out.data[0].followUpState).toBeUndefined();
    const buyer = await run({ role: "OPERATOR", type: "BUYER" });
    expect(buyer.include.followUpState).toBeUndefined();
    expect(JSON.stringify(buyer.out)).not.toMatch(/dispute/i);
  });
});
