/**
 * W-1962 W1b: the server refuses a customer write of an "only we change" policy row, and a policy write
 * that names no actor kind. The fixture key is marked platform (no real policy key is, until FLIP).
 */
import { ForbiddenException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { PolicyService } from "./policy.service";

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

const FIXTURE_KEY = "orders.driverAtDoorEdit";
jest.mock("./policy-registry", () => {
  const actual = jest.requireActual("./policy-registry");
  // The real entry for the key, marked only-we: the value, scopes and schema stay valid.
  const fixture = { ...actual.policyEntry("orders.driverAtDoorEdit"), editableBy: "platform" };
  return {
    ...actual,
    policyEntry: (k: string) => (k === fixture.key ? fixture : actual.policyEntry(k)),
  };
});

const actor = { id: "u1", name: "admin", impersonatedBy: null };

function build() {
  const tx = {
    policyValue: {
      findMany: jest.fn().mockResolvedValue([{ id: "old", value: "amend" }]),
      create: jest.fn(async ({ data }: any) => ({ id: "new-row", ...data })),
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
    },
    auditLog: { create: jest.fn().mockResolvedValue({}) },
  };
  const prisma = {
    tenantTransaction: jest.fn(async (fn: (t: unknown) => unknown) => fn(tx)),
    getTenantId: jest.fn().mockReturnValue(null),
  };
  return { svc: new PolicyService(prisma as never), tx };
}

const base = {
  tenantId: "t1",
  key: FIXTURE_KEY,
  scopeType: "TENANT" as const,
  scopeId: null,
  reason: "test",
  actor,
};

async function refusal(p: Promise<unknown>) {
  const err = await p.then(
    () => null,
    (e) => e,
  );
  return err;
}

describe("PolicyService: an only-we row is refused for a customer write (W-1962 W1b)", () => {
  it("a customer set of an only-we row is refused", async () => {
    const { svc, tx } = build();
    const err = await refusal(svc.set({ ...base, value: "replace", actorKind: "customer" }));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      statusCode: 403,
      code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
    });
    expect(tx.policyValue.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("a customer clear of an only-we row is refused", async () => {
    const { svc, tx } = build();
    const err = await refusal(svc.clear({ ...base, actorKind: "customer" }));
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
    });
    expect(tx.policyValue.updateMany).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
  });

  it("a write that names no actor kind is refused", async () => {
    const { svc, tx } = build();
    const set = await refusal(svc.set({ ...base, value: "replace" } as never));
    const clear = await refusal(svc.clear({ ...base } as never));
    for (const err of [set, clear]) {
      expect(err).toBeInstanceOf(ForbiddenException);
      expect((err as ForbiddenException).getResponse()).toMatchObject({
        code: API_ERROR_CODES.SETTING_PLATFORM_ONLY,
      });
    }
    expect(tx.policyValue.create).not.toHaveBeenCalled();
  });

  it("a platform write of an only-we row goes through", async () => {
    const { svc, tx } = build();
    await svc.set({ ...base, value: "replace", actorKind: "platform" });
    expect(tx.policyValue.create).toHaveBeenCalledTimes(1);
  });
});
