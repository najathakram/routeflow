import { ConflictException } from "@nestjs/common";
import { PolicyService } from "../policy/policy.service";
import { assertWithinCreditLimit, creditEnforcementMode } from "./credit-limit-guard";
import { judgeCreditPoint, resolveCreditMode } from "./credit-sites";

/**
 * W-1963 C1a: the ONE reader of how a business's credit limit is applied (`credit.limitMode`). A real PolicyService
 * reads rows the spec puts straight into the store, so the registry key, the resolver and the guard are all the real ones.
 * Nothing stored must behave exactly as today: an over-limit EDIT is refused, a NEW order is not judged.
 */

const TENANT = "tenant-1";
const CUSTOMER = "cust-1";
const OLD_ORDER_KEY = "credit_limit.enforce_new_orders";
const OLD_DELIVERY_KEY = "credit_limit.enforce_delivery";

const sent = (total: number) => ({
  total,
  status: "SENT",
  orderId: null,
  order: null,
  payments: [],
});

function build(over: { stored?: unknown; oldKeyValue?: string } = {}) {
  const policyRows =
    over.stored === undefined
      ? []
      : [
          {
            id: "p1",
            key: "credit.limitMode",
            scopeType: "TENANT",
            scopeId: null,
            value: over.stored,
            createdAt: new Date(0),
          },
        ];
  const db = {
    customer: { findFirst: jest.fn().mockResolvedValue({ creditLimit: 100 }) },
    invoice: { findMany: jest.fn().mockResolvedValue([sent(60)]) },
    order: { findMany: jest.fn().mockResolvedValue([]) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
    invoicePayment: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn() },
    // A stale value of an OLD key: it must never be read again.
    systemConfig: {
      findFirst: jest.fn().mockResolvedValue(over.oldKeyValue ? { value: over.oldKeyValue } : null),
    },
  };
  const prisma = {
    getTenantId: jest.fn().mockReturnValue(TENANT),
    forTenant: jest.fn(() => db),
    policyValue: { findMany: jest.fn().mockResolvedValue(policyRows) },
  };
  return {
    db,
    prisma,
    policies: new PolicyService(prisma as never),
    entitlements: { hasFlag: jest.fn().mockResolvedValue(true) },
    logger: { error: jest.fn(), warn: jest.fn() },
  };
}

const newOrder = (d: ReturnType<typeof build>, total: number) =>
  judgeCreditPoint("order.create", d as never, {
    tenantId: TENANT,
    customerId: CUSTOMER,
    projectedTotal: total,
    principal: { role: "OPERATOR" },
  }).then(() => undefined);

describe("credit.limitMode reader (W-1963 C1a)", () => {
  it("unset: an over-limit edit is refused and a new order is not judged", async () => {
    const d = build();
    // The edit guard has always blocked, whatever is stored (an unset business keeps today's refusal).
    const edit = assertWithinCreditLimit(d.db, CUSTOMER, "order-1", 40.01, true).catch((e) => e);
    const refusal = (await edit) as ConflictException;
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal.getResponse() as { code: string }).code).toBe("CREDIT_LIMIT_EXCEEDED");
    // A new order, far over the limit, is allowed and nothing else is read.
    d.db.invoice.findMany.mockClear();
    await expect(newOrder(d, 1_000_000)).resolves.toBeUndefined();
    expect(d.db.invoice.findMany).not.toHaveBeenCalled();
    expect(d.logger.warn).not.toHaveBeenCalled();
    expect(await creditEnforcementMode(d as never, TENANT)).toBe("OFF");
  });

  it("watch and block on a new order behave as the old dark and true values did", async () => {
    const watch = build({ stored: "watch" });
    await expect(newOrder(watch, 40.01)).resolves.toBeUndefined(); // 60 + 40.01 > 100, allowed
    expect(watch.logger.warn).toHaveBeenCalledTimes(1);
    expect(watch.logger.warn.mock.calls[0][0]).toContain("over the limit at order.create");

    const block = build({ stored: "block" });
    const refusal = (await newOrder(block, 40.01).catch((e: unknown) => e)) as ConflictException;
    expect(refusal).toBeInstanceOf(ConflictException);
    expect((refusal.getResponse() as { code: string }).code).toBe("CREDIT_LIMIT_EXCEEDED");
    expect(block.logger.warn).not.toHaveBeenCalled();

    const off = build({ stored: "off" });
    await expect(newOrder(off, 1_000_000)).resolves.toBeUndefined();
    expect(off.db.invoice.findMany).not.toHaveBeenCalled();
  });

  it("the reader has one source: a stored old key is not read", async () => {
    const d = build({ oldKeyValue: "true" });
    await expect(newOrder(d, 1_000_000)).resolves.toBeUndefined(); // the old "true" would have refused
    expect(d.db.systemConfig.findFirst).not.toHaveBeenCalled();
    // The retired delivery key is not read either: a delivery is never held in v1.
    expect(await creditEnforcementMode(d as never, TENANT, "delivery")).toBe("OFF");
    expect(d.db.systemConfig.findFirst).not.toHaveBeenCalled();
    expect([OLD_ORDER_KEY, OLD_DELIVERY_KEY].length).toBe(2);
  });

  it("a stored block on a business whose check does not apply is reported stored and not applied", async () => {
    const original = process.env.PLAN_FLAG_ENFORCEMENT;
    process.env.PLAN_FLAG_ENFORCEMENT = "on";
    try {
      const d = build({ stored: "block" });
      d.entitlements.hasFlag.mockResolvedValue(false);
      expect(await resolveCreditMode(d as never, TENANT)).toMatchObject({
        stored: "block",
        applied: false,
      });
      // Not applied = not judged: a new order is allowed and nothing else is read.
      await expect(newOrder(d, 1_000_000)).resolves.toBeUndefined();
      expect(d.db.invoice.findMany).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) delete process.env.PLAN_FLAG_ENFORCEMENT;
      else process.env.PLAN_FLAG_ENFORCEMENT = original;
    }
  });

  it("an explicit tenant that disagrees with the ambient one is refused (L-124)", async () => {
    const d = build({ stored: "watch" });
    await expect(resolveCreditMode(d as never, "other-tenant")).rejects.toThrow();
    expect(d.prisma.policyValue.findMany).not.toHaveBeenCalled();
  });

  it("unset reads as null, applied true, and no judging mode", async () => {
    const d = build();
    expect(await resolveCreditMode(d as never, TENANT)).toEqual({
      stored: null,
      applied: true,
      mode: "unset",
    });
  });
});
