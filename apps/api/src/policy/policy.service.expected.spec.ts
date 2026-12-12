/**
 * W-1954 A5-api: a platform write of a policy setting carries `expected` (compare-and-set on what the admin saw), has a
 * dry run that writes nothing, and keeps the W1b refusal. Same 409 shape as A1c (`FEATURE_INPUTS_CHANGED`, `cause`).
 */
import { ConflictException, ForbiddenException } from "@nestjs/common";
import { PolicyService } from "./policy.service";
import { API_ERROR_CODES } from "../common/api-error-codes";

jest.mock("../common/db-locks", () => {
  const actual = jest.requireActual("../common/db-locks");
  return {
    ...actual,
    withAdvisoryLock: jest.fn(async (_opts: unknown, fn: () => Promise<unknown>) => ({
      acquired: true,
      value: await fn(),
    })),
  };
});

jest.mock("./policy-registry", () => {
  const actual = jest.requireActual("./policy-registry");
  // Same fixture as policy.service.platform-only.spec.ts: a real entry marked only-we (no real policy key is, until FLIP).
  const only = { ...actual.policyEntry("orders.driverAtDoorEdit"), editableBy: "platform" };
  return {
    ...actual,
    policyEntry: (k: string) =>
      k === "orders.onlyWeFixture" ? { ...only, key: k } : actual.policyEntry(k),
  };
});

const T = "tenant-acme";
const KEY = "orders.driverAtDoorEdit"; // a TENANT-scope enum key (no PLATFORM-only marker)
const MONEY_KEY = "credit.approvalThreshold";
const actor = { id: "admin-1", name: "Admin", impersonatedBy: null };
const stored = (id: string, value: unknown, key = KEY) => ({
  id,
  key,
  scopeType: "TENANT",
  scopeId: null,
  value,
  createdAt: new Date(Date.UTC(2026, 8, 24)),
});

function build(active: unknown[]) {
  const tx = {
    policyValue: {
      findMany: jest.fn(async () => active),
      create: jest.fn(async ({ data }: any) => ({ id: "new-row", ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    policyValue: { findMany: jest.fn(async () => active) },
    customer: { findFirst: jest.fn() },
    trackedCategory: { findFirst: jest.fn() },
    tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    getTenantId: jest.fn().mockReturnValue(null),
  };
  return { svc: new PolicyService(prisma as never), prisma, tx };
}

const base = (extra: Record<string, unknown> = {}) => ({
  tenantId: T,
  key: KEY,
  scopeType: "TENANT" as const,
  scopeId: null,
  value: "replace",
  reason: "Pilot asked for it",
  actor,
  actorKind: "platform" as const,
  ...extra,
});

describe("A5-api: policy setting write, compare-and-set", () => {
  it("a stale `expected` is a 409 FEATURE_INPUTS_CHANGED with cause CHANGED, and nothing is written", async () => {
    const { svc, tx } = build([stored("r1", "amend")]);
    await expect(svc.set(base({ expected: "not-the-hash" }) as never)).rejects.toMatchObject({
      response: { code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED, cause: "CHANGED" },
    });
    await expect(svc.set(base({ expected: "not-the-hash" }) as never)).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(tx.policyValue.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("the hash the dry run returned saves, and the audit row carries the reason and the actor", async () => {
    const { svc, tx } = build([stored("r1", "amend")]);
    const dry = await svc.previewSet(base() as never);
    await svc.set(base({ expected: dry.expectedHash }) as never);
    const audit = (tx.auditLog.create.mock.calls[0] as any[])[0].data;
    expect(audit.userId).toBe("admin-1");
    expect(audit.meta.reason).toBe("Pilot asked for it");
  });

  it("no `expected` is no check (the customer route is unchanged)", async () => {
    const { svc, tx } = build([stored("r1", "amend")]);
    await svc.set(base({ actorKind: "customer" }) as never);
    expect(tx.policyValue.create).toHaveBeenCalledTimes(1);
  });
});

describe("A5-api: policy setting dry run", () => {
  it("returns before, after, confirm and lines, and writes nothing", async () => {
    const { svc, prisma, tx } = build([stored("r1", "amend")]);
    const dry = await svc.previewSet(base() as never);
    expect(dry.before).toBe("amend");
    expect(dry.after).toBe("replace");
    expect(dry.unchanged).toBe(false);
    expect(["none", "tick", "typed"]).toContain(dry.confirm);
    expect(dry.lines.length).toBeGreaterThan(0);
    expect(typeof dry.expectedHash).toBe("string");
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(tx.policyValue.create).not.toHaveBeenCalled();
  });

  it("a money-kind setting needs a tick; a plain enum needs none", async () => {
    const money = await build([]).svc.previewSet(base({ key: MONEY_KEY, value: 5000 }) as never);
    expect(money.confirm).toBe("tick");
    const plain = await build([]).svc.previewSet(base() as never);
    expect(plain.confirm).toBe("none");
  });

  it("the dry run refuses what the write would: a bad value is a 400, a blank reason a 400", async () => {
    const { svc } = build([]);
    await expect(svc.previewSet(base({ value: "nonsense" }) as never)).rejects.toMatchObject({
      response: { code: "POLICY_VALUE_INVALID" },
    });
    await expect(svc.previewSet(base({ reason: "  " }) as never)).rejects.toMatchObject({
      response: { code: "POLICY_REASON_REQUIRED" },
    });
  });

  it("unchanged accounts for the registry default: no row and the value equals the default", async () => {
    const same = await build([]).svc.previewSet(base({ value: "amend" }) as never);
    expect(same.unchanged).toBe(true);
    const diff = await build([]).svc.previewSet(base({ value: "replace" }) as never);
    expect(diff.unchanged).toBe(false);
  });

  it("a dry run of block for credit.limitMode is refused like the write: 409 CREDIT_BLOCK_NOT_READY, nothing written", async () => {
    const { svc, prisma, tx } = build([]);
    const err = (await svc
      .previewSet(base({ key: "credit.limitMode", value: "block" }) as never)
      .catch((e: unknown) => e)) as ConflictException;
    expect(err).toBeInstanceOf(ConflictException);
    expect(err.getResponse()).toMatchObject({ statusCode: 409, code: "CREDIT_BLOCK_NOT_READY" });
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(tx.policyValue.create).not.toHaveBeenCalled();
  });

  it("a tenant (customer) actor is still refused a platform-only row, on the dry run too (W1b)", async () => {
    const { svc } = build([]);
    const platformOnly = "orders.onlyWeFixture";
    await expect(
      svc.previewSet(base({ key: platformOnly, actorKind: "customer" }) as never),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });
});
