jest.mock("./invoice-first-sale", () => ({
  finalizeInvoiceFirstSale: jest.fn(async (_o, _u, _k, _a, internal) => {
    await internal?.check?.();
    return { id: "inv-1" };
  }),
}));
jest.mock("./orders.service", () => ({ OrdersService: class {} }));

import { BadRequestException } from "@nestjs/common";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { OperatorPermissionsService } from "../auth/permissions/operator-permissions.service";
import type { JwtPayload } from "../auth/jwt-payload.interface";
import { assertSaleDraftNotRegulated } from "./invoice-draft-regulated";
import { finalizeInvoiceFirstSale } from "./invoice-first-sale";
import { issueSaleOffered } from "./invoice-issue-offer";
import { InvoiceIssueSaleController } from "./invoice-issue-sale.controller";

/**
 * W-2627: POST /invoices/:id/issue-sale and the invoice page's `issueSaleOffered` share one rule; no key comes from the
 * client; the page's `updatedAt` must still be the invoice's. Real stock behaviour: invoice-issue-sale.db.spec.ts.
 */
const AT = "2026-12-20T10:00:00.000Z";
const admin = { sub: "u-a", role: "TENANT_ADMIN", tenantId: "t1" } as JwtPayload;
const operator = { sub: "u-o", role: "OPERATOR", tenantId: "t1" } as JwtPayload;

type Case = {
  marked?: boolean;
  key?: string | null;
  orderStatus?: string;
  invoiceStatus?: string;
  orderId?: string | null;
  drafts?: number;
  led?: boolean;
  /** the operator's groups */
  held?: string[];
  savedBy?: string;
  /** the order's latest edit revision */
  revision?: number;
};

function fake(c: Case = {}) {
  const invoice = {
    id: "inv-1",
    orderId: c.orderId === undefined ? "o1" : c.orderId,
    status: c.invoiceStatus ?? "DRAFT",
    updatedAt: new Date(AT),
  };
  const db = {
    orderRevision: {
      aggregate: jest.fn(async () => ({ _max: { revisionNumber: c.revision ?? null } })),
    },
    invoice: {
      findFirst: jest.fn(async () => invoice),
      count: jest.fn(async () => c.drafts ?? (invoice.status === "DRAFT" ? 1 : 0)),
    },
    order: {
      findUnique: jest.fn(async () => ({
        id: "o1",
        status: c.orderStatus ?? "DRAFT",
        idempotencyKey: c.key === undefined ? "k1" : c.key,
      })),
      findFirst: jest.fn(async () => ({ id: "o1" })),
    },
    auditLog: {
      count: jest.fn(async (a: { where: { userId?: string } }) => {
        if (c.marked === false) return 0;
        return !a.where.userId || a.where.userId === (c.savedBy ?? "u-o") ? 1 : 0;
      }),
    },
  };
  const prisma = {
    getTenantId: () => "t1",
    forTenant: () => db,
    user: {
      findFirst: jest.fn(async () => ({
        deniedPermissionGroups: ["ORDERS", "FINANCE"].filter(
          (g) => !(c.held ?? ["ORDERS"]).includes(g),
        ),
        permissionsVersion: 1,
      })),
    },
  };
  const featureConfig = { getEffectiveMode: async () => (c.led === false ? "off" : "on") };
  const findOne = jest.fn(async () => ({ id: "inv-1", read: true }));
  const orders = { prisma, featureConfig, invoicesService: { findOne } };
  const permissions = {
    mode: () => "live",
    hasAny: async (_u: unknown, groups: string[]) =>
      groups.some((g) => (c.held ?? ["ORDERS"]).includes(g)),
    effective: async () => ({ groups: [], version: 1 }),
  };
  const controller = new InvoiceIssueSaleController(orders as never, permissions as never);
  return { controller, prisma, featureConfig, findOne, invoice };
}

const issue = (f: ReturnType<typeof fake>, user = admin, expectedUpdatedAt = AT) =>
  f.controller.issueSale(
    "inv-1",
    { expectedUpdatedAt, expectedOrderRevisionNumber: 0, warningHash: "h" },
    user,
  );
const offered = (f: ReturnType<typeof fake>, user: JwtPayload | undefined = admin) =>
  issueSaleOffered(f, user, f.invoice);

beforeEach(() => {
  jest.clearAllMocks();
  // the flag builds the real permissions service: judge it in the same mode as the injected one
  jest.spyOn(OperatorPermissionsService.prototype, "mode").mockReturnValue("live" as never);
});

describe("POST /invoices/:id/issue-sale", () => {
  it("has finalize's roles and permission groups", () => {
    expect(Reflect.getMetadata(PERMISSION_KEY, InvoiceIssueSaleController)).toEqual([
      "ORDERS",
      "FINANCE",
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, InvoiceIssueSaleController)).toEqual(["OPERATOR"]);
  });

  it("a good call finalizes under the stored key with the acknowledgement and returns the invoice", async () => {
    const f = fake();
    await expect(issue(f)).resolves.toEqual({ id: "inv-1", read: true });
    expect(finalizeInvoiceFirstSale).toHaveBeenCalledWith(
      expect.anything(),
      admin,
      "k1",
      { warningHash: "h" },
      expect.objectContaining({ check: expect.any(Function) }),
    );
  });

  it.each<[string, Case]>([
    ["no marker (a till sale or an ordinary order's draft invoice)", { marked: false }],
    ["no stored key", { key: null }],
    ["no order", { orderId: null }],
    ["a cancelled sale", { orderStatus: "CANCELLED" }],
    ["a sale staff moved on", { orderStatus: "CONFIRMED" }],
    ["a void invoice", { invoiceStatus: "VOID" }],
    [
      "a sent invoice whose sibling is still a draft",
      { orderStatus: "DELIVERED", invoiceStatus: "SENT", drafts: 1 },
    ],
  ])("%s: 409 INVOICE_ISSUE_NOT_AVAILABLE, nothing run, flag false", async (_name, c) => {
    const f = fake(c);
    await expect(issue(f)).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_ISSUE_NOT_AVAILABLE" },
    });
    expect(finalizeInvoiceFirstSale).not.toHaveBeenCalled();
    await expect(offered(f)).resolves.toBe(false);
  });

  it("a stale page token is 409 INVOICE_STALE", async () => {
    await expect(issue(fake(), admin, "2026-12-19T10:00:00.000Z")).rejects.toMatchObject({
      status: 409,
      response: { code: "INVOICE_STALE" },
    });
  });

  it("the pressed invoice voided while waiting for the lock is INVOICE_ISSUE_NOT_AVAILABLE", async () => {
    const f = fake();
    jest.mocked(finalizeInvoiceFirstSale).mockImplementationOnce(async (...args) => {
      f.invoice.status = "VOID";
      await args[4]!.check!();
      return null as never;
    });
    await expect(issue(f)).rejects.toMatchObject({
      response: { code: "INVOICE_ISSUE_NOT_AVAILABLE" },
    });
  });

  it("an issued sale returns the invoice, runs no finalize (whatever the old token) and is not offered", async () => {
    const f = fake({ orderStatus: "DELIVERED", invoiceStatus: "SENT" });
    await expect(issue(f, admin, "2026-01-01T00:00:00.000Z")).resolves.toMatchObject({
      id: "inv-1",
    });
    expect(finalizeInvoiceFirstSale).not.toHaveBeenCalled();
    await expect(offered(f)).resolves.toBe(false);
  });

  it.each<[string, Case]>([
    ["delivered but still a draft invoice", { orderStatus: "DELIVERED" }],
    ["promoted, not delivered", { orderStatus: "PENDING" }],
  ])("a half-done sale (%s) is offered and finished", async (_name, c) => {
    const f = fake(c);
    await expect(offered(f)).resolves.toBe(true);
    await issue(f);
    expect(finalizeInvoiceFirstSale).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Case, boolean]>([
    ["orders staff", { held: ["ORDERS"] }, true],
    ["billing, switch on", { held: ["FINANCE"] }, true],
    ["billing, switch off, their own draft", { held: ["FINANCE"], led: false }, true],
    [
      "billing, switch off, another's draft",
      { held: ["FINANCE"], led: false, savedBy: "x" },
      false,
    ],
    ["neither group", { held: [] }, false],
    ["orders staff, switch off", { led: false }, true],
  ])("%s: the door and the flag agree", async (_name, c, ok) => {
    const f = fake(c);
    await expect(offered(f, operator)).resolves.toBe(ok);
    const call = issue(f, operator);
    if (ok) await expect(call).resolves.toBeDefined();
    else await expect(call).rejects.toMatchObject({ status: 403 });
  });

  it.each(["DRIVER", "CUSTOMER"])("flag false for a %s", async (role) => {
    await expect(offered(fake(), { ...admin, role } as JwtPayload)).resolves.toBe(false);
  });

  it("no business on the request is refused before any read", async () => {
    const f = fake();
    f.prisma.getTenantId = () => null as never;
    await expect(issue(f)).rejects.toMatchObject({ status: 403 });
    await expect(offered(f)).resolves.toBe(false);
  });
});

describe("assertSaleDraftNotRegulated", () => {
  const prisma = (count: number) => ({
    forTenant: () => ({ product: { count: async () => count } }),
  });

  it("a tracked-category product is 400 REGULATED_SALE_ISSUES_NOW", async () => {
    await expect(
      assertSaleDraftNotRegulated(prisma(1), [{ productId: "p1" }]),
    ).rejects.toMatchObject({
      status: 400,
      response: { code: "REGULATED_SALE_ISSUES_NOW", message: "A regulated sale is issued now." },
    });
    await expect(
      assertSaleDraftNotRegulated(prisma(1), [{ productId: "p1" }]),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it("no tracked product, or only unlisted lines, passes", async () => {
    await expect(
      assertSaleDraftNotRegulated(prisma(0), [{ productId: "p1" }]),
    ).resolves.toBeUndefined();
    await expect(assertSaleDraftNotRegulated(prisma(1), [{}])).resolves.toBeUndefined();
  });
});

describe("W-2609: issuing a repeating run's draft clears the run's message", () => {
  const CLAIMED = new Date("2026-12-01T06:00:00.000Z");
  const KEY = `recurring:tpl-1:${CLAIMED.getTime()}`;
  const UNSENT = "The invoice was created but could not be emailed (invoice inv-1): bounced";
  type Where = {
    id: string;
    lastRunAt: Date;
    OR: { lastError: { in?: string[]; startsWith?: string } }[];
  };

  /** The one template row, behind an updateMany that honours the where. */
  function template(f: ReturnType<typeof fake>, lastError: string, lastRunAt = CLAIMED) {
    const row = {
      id: "tpl-1",
      lastRunAt,
      lastRunStatus: "FAILED",
      lastError: lastError as unknown,
    };
    const updateMany = jest.fn(async ({ where, data }: { where: Where; data: object }) => {
      const hit =
        where.id === row.id &&
        where.lastRunAt.getTime() === row.lastRunAt.getTime() &&
        where.OR.some(({ lastError: c }) =>
          c.in ? c.in.includes(lastError) : lastError.startsWith(c.startsWith!),
        );
      if (hit) Object.assign(row, data);
      return { count: hit ? 1 : 0 };
    });
    Object.assign(f.prisma.forTenant(), { recurringInvoice: { updateMany } });
    return { row, updateMany };
  }

  it.each(["RECURRING_SALE_CREDIT", "RECURRING_SALE_RESTRICTED", "RECURRING_SALE_FAILED", UNSENT])(
    "clears %s once its draft is issued",
    async (lastError) => {
      const f = fake({ key: KEY });
      const { row } = template(f, lastError);
      await issue(f);
      expect(row).toMatchObject({ lastRunStatus: "SUCCESS", lastError: null });
    },
  );

  it("a second press that finds the sale done clears it too", async () => {
    const f = fake({ key: KEY, orderStatus: "DELIVERED", invoiceStatus: "SENT" });
    const { row } = template(f, "RECURRING_SALE_CREDIT");
    await issue(f);
    expect(row.lastError).toBeNull();
    expect(finalizeInvoiceFirstSale).not.toHaveBeenCalled();
  });

  it("a newer run's message stays", async () => {
    const f = fake({ key: KEY });
    const { row } = template(f, "RECURRING_SALE_CREDIT", new Date("2027-01-01T06:00:00.000Z"));
    await issue(f);
    expect(row.lastError).toBe("RECURRING_SALE_CREDIT");
  });

  it("RECURRING_SALE_DRAFT_KEPT stays", async () => {
    const f = fake({ key: KEY });
    const { row } = template(f, "RECURRING_SALE_DRAFT_KEPT");
    await issue(f);
    expect(row.lastError).toBe("RECURRING_SALE_DRAFT_KEPT");
  });

  it.each(["k1", "recurring:tpl-1", "recurring:tpl-1:soon", `x-recurring:tpl-1:1`])(
    "the key %s touches nothing",
    async (key) => {
      const f = fake({ key });
      const { updateMany } = template(f, "RECURRING_SALE_CREDIT");
      await issue(f);
      expect(updateMany).not.toHaveBeenCalled();
    },
  );

  it("a refused finalize leaves the message", async () => {
    const f = fake({ key: KEY });
    const { updateMany } = template(f, "RECURRING_SALE_CREDIT");
    jest.mocked(finalizeInvoiceFirstSale).mockRejectedValueOnce(new BadRequestException("no"));
    await expect(issue(f)).rejects.toMatchObject({ status: 400 });
    expect(updateMany).not.toHaveBeenCalled();
  });

  it("a failed clear never turns an issued sale into an error", async () => {
    const f = fake({ key: KEY });
    const { updateMany } = template(f, "RECURRING_SALE_CREDIT");
    updateMany.mockRejectedValueOnce(new Error("db down"));
    await expect(issue(f)).resolves.toEqual({ id: "inv-1", read: true });
    expect(updateMany).toHaveBeenCalledTimes(1);
  });
});
