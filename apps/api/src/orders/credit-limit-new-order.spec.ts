import { ConflictException } from "@nestjs/common";
import { creditEnforcementMode } from "./credit-limit-guard";
import { judgeCreditPoint } from "./credit-sites";

/** W-1963 C1b: the new-order enforcement point is the site `order.create` of the one judge (it answers nothing on success). */
const atNewOrder = (d: unknown, p: Parameters<typeof judgeCreditPoint>[2]) =>
  judgeCreditPoint("order.create", d as never, p).then(() => undefined);

// B585 / W-1963 — the credit check for a NEW order behind the tenant's credit.limitMode (unset|off / watch / block).

const TENANT = "tenant-1";
const CUSTOMER = "cust-1";

const makeDeps = (
  over: {
    creditLimit?: number | null;
    mode?: "off" | "watch" | "block" | null;
    invoices?: unknown[];
    orders?: unknown[];
    modeError?: Error;
  } = {},
) => {
  const db = {
    customer: {
      findFirst: jest
        .fn()
        .mockResolvedValue({ creditLimit: "creditLimit" in over ? over.creditLimit : 100 }),
    },
    invoice: { findMany: jest.fn().mockResolvedValue(over.invoices ?? []) },
    order: { findMany: jest.fn().mockResolvedValue(over.orders ?? []) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    // The retired SystemConfig switches: nothing may read them any more.
    systemConfig: { findFirst: jest.fn().mockResolvedValue({ value: "true" }) },
  };
  return {
    db,
    prisma: { getTenantId: jest.fn().mockReturnValue(TENANT), forTenant: jest.fn(() => db) },
    policies: {
      resolve: over.modeError
        ? jest.fn().mockRejectedValue(over.modeError)
        : jest.fn().mockResolvedValue(over.mode ?? null),
    },
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
  };
};
const sent = (total: number) => ({
  total,
  status: "SENT",
  orderId: null,
  order: null,
  payments: [],
});

describe("creditEnforcementMode (the tenant's credit.limitMode)", () => {
  it("unset and off = OFF; watch OBSERVES; block ENFORCES", async () => {
    const values = [null, "off", "watch", "block"] as const;
    const modes = await Promise.all(
      values.map((v) => creditEnforcementMode(makeDeps({ mode: v }) as never, TENANT)),
    );
    expect(modes).toEqual(["OFF", "OFF", "DARK", "ENFORCED"]);
  });

  it("the read carries an EXPLICIT tenantId and the key (L-124: cron has no ambient tenant)", async () => {
    const d = makeDeps();
    await creditEnforcementMode(d as never, TENANT);
    expect(d.policies.resolve).toHaveBeenCalledWith(TENANT, "credit.limitMode");
  });

  it("the old switches are not read: a stored 'true' changes nothing, and a delivery is never held (always OFF, no read)", async () => {
    const d = makeDeps({ mode: "block" });
    expect(await creditEnforcementMode(d as never, TENANT)).toBe("ENFORCED");
    expect(await creditEnforcementMode(d as never, TENANT, "invoice")).toBe("ENFORCED");
    d.policies.resolve.mockClear();
    expect(await creditEnforcementMode(d as never, TENANT, "delivery")).toBe("OFF");
    expect(d.policies.resolve).not.toHaveBeenCalled();
    expect(d.db.systemConfig.findFirst).not.toHaveBeenCalled();
  });

  it("refuses a tenant that disagrees with the ambient one (the explicit id is not spread-overridden)", async () => {
    const d = makeDeps();
    await expect(creditEnforcementMode(d as never, "other-tenant")).rejects.toThrow();
    expect(d.policies.resolve).not.toHaveBeenCalled();
  });

  it("a DB error propagates from the read itself (the enforcement point decides what it means)", async () => {
    const d = makeDeps({ modeError: new Error("db down") });
    await expect(creditEnforcementMode(d as never, TENANT)).rejects.toThrow("db down");
  });
});

describe("judgeCreditPoint at order.create", () => {
  const run = (
    d: ReturnType<typeof makeDeps>,
    projectedTotal: number,
    tenantId = TENANT as string | null,
    principal: { role: string } | null = { role: "OPERATOR" },
  ) =>
    atNewOrder(d as never, {
      tenantId,
      customerId: CUSTOMER,
      projectedTotal,
      principal,
    });

  it("OFF (mode unset) is FREE: one mode read and NOTHING else — no entitlement, customer or exposure read", async () => {
    const d = makeDeps({ creditLimit: 100, invoices: [sent(60)] });
    await expect(run(d, 1_000_000)).resolves.toBeUndefined();
    expect(d.policies.resolve).toHaveBeenCalledTimes(1);
    expect(d.entitlements.hasFlag).not.toHaveBeenCalled();
    expect(d.db.customer.findFirst).not.toHaveBeenCalled();
    expect(d.db.invoice.findMany).not.toHaveBeenCalled();
    expect(d.db.order.findMany).not.toHaveBeenCalled();
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("within the limit (observing): resolves, nothing logged", async () => {
    const d = makeDeps({ creditLimit: 100, invoices: [sent(60)], mode: "watch" });
    await expect(run(d, 40)).resolves.toBeUndefined(); // 100 = limit, not over
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("no credit limit configured: resolves without reading exposure", async () => {
    const d = makeDeps({ creditLimit: null, mode: "watch" });
    await expect(run(d, 1_000_000)).resolves.toBeUndefined();
    expect(d.db.invoice.findMany).not.toHaveBeenCalled();
  });

  it("DARK (watch): an over-limit order is ALLOWED and exactly one would-deny line is logged (ids + figures only)", async () => {
    const d = makeDeps({ creditLimit: 100, invoices: [sent(60)], mode: "watch" });
    await expect(run(d, 40.01)).resolves.toBeUndefined();

    expect(d.logger.warn).toHaveBeenCalledTimes(1);
    const line = d.logger.warn.mock.calls[0][0] as string;
    expect(line).toContain("over the limit at order.create");
    expect(line).toContain(`tenant=${TENANT}`);
    expect(line).toContain(`customer=${CUSTOMER}`);
    expect(line).toContain("counted=100.01");
    expect(line).toContain("limit=100");
  });

  it("ENFORCED (block), STAFF: the same order is refused with the full 409 body — and nothing is logged as dark", async () => {
    const d = makeDeps({ creditLimit: 100, invoices: [sent(60)], mode: "block" });
    const attempt = run(d, 40.01);

    await expect(attempt).rejects.toBeInstanceOf(ConflictException);
    const error = (await attempt.catch((e: unknown) => e)) as ConflictException;
    expect(error.getResponse()).toEqual({
      code: "CREDIT_LIMIT_EXCEEDED",
      message:
        "This order would take the customer's exposure to 100.01, over their credit limit of 100.00.",
      limit: 100,
      exposure: 100.01,
    });
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it.each([
    ["a CUSTOMER", { role: "CUSTOMER" }],
    ["the buyer pseudo-user", { role: "CUSTOMER", type: "BUYER" }],
    ["an unknown role", { role: "SALES_AGENT" }],
    ["no principal at all", null],
  ])(
    "ENFORCED, %s: refused with the code but NO limit and NO exposure (a buyer never sees the figures)",
    async (_who, principal) => {
      const d = makeDeps({ creditLimit: 100, invoices: [sent(60)], mode: "block" });
      const error = (await run(d, 40.01, TENANT, principal).catch(
        (e: unknown) => e,
      )) as ConflictException;
      expect(error).toBeInstanceOf(ConflictException);
      expect(error.getResponse()).toEqual({
        code: "CREDIT_LIMIT_REFUSED",
        message: "This order can't be placed right now. Please contact your account manager.",
        action: "order",
      });
    },
  );

  it("no tenant on the caller: OFF, and neither the switch nor anything else is read", async () => {
    const d = makeDeps({ creditLimit: 10, mode: "block" });
    await expect(run(d, 11, null)).resolves.toBeUndefined();
    expect(d.policies.resolve).not.toHaveBeenCalled();
    expect(d.db.customer.findFirst).not.toHaveBeenCalled();
    expect(d.logger.warn).not.toHaveBeenCalled();
  });

  it("a new order excludes NOTHING: every existing invoice counts, including one that carries an order id", async () => {
    const d = makeDeps({
      creditLimit: 100,
      mode: "watch",
      invoices: [
        { ...sent(90), orderId: "o-1", order: { id: "o-1", status: "CONFIRMED", total: 90 } },
      ],
      orders: [{ id: "o-1", total: 90 }],
    });
    await expect(run(d, 11)).resolves.toBeUndefined();
    expect(d.logger.warn).toHaveBeenCalledTimes(1); // 90 + 11 = 101 > 100
  });

  it("the plan-flag gate still applies: flag.credit_limits off means NO check and NO reads at all", async () => {
    const original = process.env.PLAN_FLAG_ENFORCEMENT;
    process.env.PLAN_FLAG_ENFORCEMENT = "on";
    try {
      const d = makeDeps({ creditLimit: 1, mode: "block" });
      d.entitlements.hasFlag.mockResolvedValue(false);
      await expect(run(d, 1_000_000)).resolves.toBeUndefined();
      expect(d.db.customer.findFirst).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.PLAN_FLAG_ENFORCEMENT;
      else process.env.PLAN_FLAG_ENFORCEMENT = original;
    }
  });

  it("DARK never breaks a create: a failure to reach a verdict logs ERROR and ALLOWS; an unreadable mode is OFF with an ERROR", async () => {
    const noVerdict = makeDeps({ creditLimit: 100, mode: "watch" });
    noVerdict.db.invoice.findMany.mockRejectedValue(new Error("invoice read failed"));
    await expect(run(noVerdict, 1)).resolves.toBeUndefined();
    expect(noVerdict.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("credit check unavailable, allowing (dark)"),
      expect.any(Error),
    );

    const noSwitch = makeDeps({ creditLimit: 10, modeError: new Error("config down") });
    await expect(run(noSwitch, 11)).resolves.toBeUndefined();
    expect(noSwitch.logger.error).toHaveBeenCalledWith(
      expect.stringContaining("switch unreadable (treated as off)"),
      expect.any(Error),
    );
    expect(noSwitch.db.invoice.findMany).not.toHaveBeenCalled(); // and nothing else ran
  });

  it("ENFORCED: a failure to reach a verdict propagates (a tenant that opted in never gets a silent allow)", async () => {
    const d = makeDeps({ creditLimit: 100, mode: "block" });
    d.db.invoice.findMany.mockRejectedValue(new Error("invoice read failed"));
    await expect(run(d, 1)).rejects.toThrow("invoice read failed");
    expect(d.logger.error).not.toHaveBeenCalled();
  });
});
