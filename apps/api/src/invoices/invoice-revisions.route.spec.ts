import "reflect-metadata";
import { ExecutionContext, ForbiddenException } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { InvoicesController } from "./invoices.controller";
import { readInvoiceRevisions } from "./invoice-revisions";

/**
 * IF-2b: `GET /invoices/:id/revisions` is staff only, under the invoice read's own groups (FINANCE or ORDERS), and the
 * read numbers the rows by their order. The real-Postgres side (values, count, tenant 404) is
 * `invoice-revisions.db.spec.ts`.
 */
const handler = InvoicesController.prototype.revisions;
const contextFor = (role: UserRole): ExecutionContext =>
  ({
    getHandler: () => handler,
    getClass: () => InvoicesController,
    switchToHttp: () => ({
      getRequest: () => ({ user: { sub: "u1", role, tenantId: "t1" } }),
    }),
  }) as unknown as ExecutionContext;

describe("GET /invoices/:id/revisions: the guard", () => {
  const guardWith = (allowed: boolean) =>
    new RolesGuard(new Reflector(), {
      mode: () => "live",
      hasAny: jest.fn().mockResolvedValue(allowed),
    } as never);

  it("is a GET on :id/revisions", () => {
    expect(Reflect.getMetadata("path", handler)).toBe(":id/revisions");
    expect(Reflect.getMetadata("method", handler)).toBe(0); // RequestMethod.GET
  });

  it("caller without invoice read permission: an operator holding neither FINANCE nor ORDERS is a 403", async () => {
    const guard = guardWith(false);
    await expect(guard.canActivate(contextFor(UserRole.OPERATOR))).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  it("an operator holding FINANCE or ORDERS and the account admin pass; a customer and a driver never do", async () => {
    const perms = { mode: () => "live", hasAny: jest.fn().mockResolvedValue(true) };
    const guard = new RolesGuard(new Reflector(), perms as never);
    await expect(guard.canActivate(contextFor(UserRole.OPERATOR))).resolves.toBe(true);
    expect(perms.hasAny).toHaveBeenCalledWith(expect.anything(), ["FINANCE", "ORDERS"]);
    expect(guard.canActivate(contextFor(UserRole.TENANT_ADMIN))).toBe(true);
    expect(guard.canActivate(contextFor(UserRole.CUSTOMER))).toBe(false);
    expect(guard.canActivate(contextFor(UserRole.DRIVER))).toBe(false);
  });
});

describe("PATCH /invoices/:id/terms: the guard", () => {
  it("W-2915: staff holding Orders only pass", async () => {
    const hasAny = jest.fn(async (_user: unknown, groups: string[]) => groups.includes("ORDERS"));
    const guard = new RolesGuard(new Reflector(), { mode: () => "live", hasAny } as never);
    const context = {
      ...contextFor(UserRole.OPERATOR),
      getHandler: () => InvoicesController.prototype.updateTerms,
    } as ExecutionContext;
    await expect(guard.canActivate(context)).resolves.toBe(true);
  });
});

describe("readInvoiceRevisions", () => {
  const dbWith = (rows: any[] | null) => ({
    invoice: { findFirst: jest.fn().mockResolvedValue(rows ? { id: "inv-1" } : null) },
    auditLog: { findMany: jest.fn().mockResolvedValue(rows ?? []) },
  });
  const at = (h: number) => new Date(Date.UTC(2026, 11, 1, h));

  it("numbers the rows 1..n in read order (oldest first), never from a stored number", async () => {
    const db = dbWith([
      {
        userId: "u1",
        createdAt: at(9),
        meta: { source: "invoice-edit", number: 7, figureFree: false },
      },
      { userId: "u2", createdAt: at(10), meta: { source: "invoice-edit", figureFree: true } },
    ]);
    const out = await readInvoiceRevisions(db, "inv-1");
    expect(out.map((e) => [e.number, e.byUserId, e.moneyEdit])).toEqual([
      [1, "u1", true],
      [2, "u2", false],
    ]);
    expect(db.auditLog.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { entityType: "invoice", entityId: "inv-1", action: "invoice.revised" },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      }),
    );
  });

  it("a row written before IF-2b by the order-edit writer reads as an order edit with no before/after", async () => {
    const db = dbWith([
      {
        userId: null,
        createdAt: at(9),
        meta: { orderId: "o1", totalBefore: 100, totalAfter: 120.004 },
      },
    ]);
    const [e] = await readInvoiceRevisions(db, "inv-1");
    expect(e).toMatchObject({
      source: "order-edit",
      totalAfter: 120,
      before: null,
      after: null,
      reason: null,
      fromStatus: null,
    });
  });

  it("B1611 T1: a sale edit's row reads as a sale edit, with its reason and full figures", async () => {
    const figures = (total: number) => ({ total, lines: [{ productId: "p1", qty: total / 5 }] });
    const db = dbWith([
      {
        userId: "u1",
        createdAt: at(9),
        meta: {
          source: "sale-edit",
          reason: "Short on the truck",
          totalBefore: 50,
          totalAfter: 40,
          before: figures(50),
          after: figures(40),
          stock: [{ productId: "p1", pieces: 2 }],
        },
      },
    ]);
    const [e] = await readInvoiceRevisions(db, "inv-1");
    // eslint-disable-next-line no-console
    console.log("B1611 T1 source:", e.source);
    expect(e).toMatchObject({
      source: "sale-edit",
      reason: "Short on the truck",
      moneyEdit: true,
      totalBefore: 50,
      totalAfter: 40,
      before: figures(50),
      after: figures(40),
    });
  });

  it("B1611 T2: an unknown source and a missing source both read as an order edit (the legacy rule)", async () => {
    const db = dbWith([
      { userId: null, createdAt: at(9), meta: { source: "something-else", totalAfter: 1 } },
      { userId: null, createdAt: at(10), meta: { totalAfter: 2 } },
    ]);
    const out = await readInvoiceRevisions(db, "inv-1");
    expect(out.map((e) => e.source)).toEqual(["order-edit", "order-edit"]);
  });

  it("an invoice the tenant client cannot see is a 404 and no audit row is read", async () => {
    const db = dbWith(null);
    await expect(readInvoiceRevisions(db, "inv-x")).rejects.toMatchObject({ status: 404 });
    expect(db.auditLog.findMany).not.toHaveBeenCalled();
  });
});
