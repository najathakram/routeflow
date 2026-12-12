/**
 * W-1954 A1: one save clears every per-process cache a feature read can come from. Before, a committed save cleared
 * the override and resolver caches only; EntitlementsService (`caps`, `hasFlag`) stayed up to 30 s stale on the
 * replica that wrote. The helper is `EntitlementAuthority.invalidate`; this drives a whole `apply` through the REAL
 * service and authority over a faked transaction and counts the three clears.
 */
import "reflect-metadata";
import { FeatureChangeService } from "./feature-change.service";
import { EntitlementAuthority } from "../billing/entitlement-authority.service";

const TENANT = "t-acme";

function build() {
  const entitlements = { invalidate: jest.fn() };
  const overrides = {
    invalidate: jest.fn(),
    create: jest.fn(async (p: { featureKey: string; effect: "GRANT" | "DENY" }) => ({
      id: "o1",
      effect: p.effect,
      kind: "COMP",
      reason: "r",
      expiresAt: null,
    })),
    revoke: jest.fn(),
  };
  const resolver = { invalidate: jest.fn() };
  const authority = new EntitlementAuthority(
    entitlements as never,
    overrides as never,
    resolver as never,
    {} as never,
    {} as never,
    {} as never,
  );
  const db = {
    tenant: {
      findUnique: jest.fn(async () => ({ id: TENANT, plan: "STARTER", planVersionId: "v" })),
    },
    tenantAddon: { findMany: jest.fn(async () => []) },
    tenantFeatureOverride: { findMany: jest.fn(async () => []) },
    tenantFeatureConfig: { findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(async () => ({ id: "a1" })) },
    $queryRaw: jest.fn(async () => [{ id: TENANT }]),
  };
  const prisma = {
    ...db,
    $transaction: jest.fn(async (fn: (tx: typeof db) => unknown) => fn(db)),
  };
  const svc = new FeatureChangeService(prisma as never, overrides as never, authority);
  return { svc, entitlements, overrides, resolver, prisma };
}

describe("W-1954 A1: a feature save invalidates every cache once, after the commit", () => {
  it("a save clears EntitlementsService, resolver and override caches", async () => {
    const { svc, entitlements, overrides, resolver } = build();
    const expected = await svc.inputsHash(TENANT);
    await svc.apply(TENANT, "admin-1", {
      expected,
      reason: "acme fixture",
      changes: [{ key: "ocr", action: "GRANT", expiresAt: null }],
    } as never);
    // Row 4: each cache is cleared exactly once, for this tenant only.
    for (const cache of [entitlements, resolver, overrides]) {
      expect(cache.invalidate).toHaveBeenCalledTimes(1);
      expect(cache.invalidate).toHaveBeenCalledWith(TENANT);
    }
  });

  it("nothing is cleared when the save is refused (stale hash)", async () => {
    const { svc, entitlements, overrides, resolver } = build();
    await expect(
      svc.apply(TENANT, "admin-1", {
        expected: "not-the-hash",
        reason: "acme fixture",
        changes: [{ key: "ocr", action: "GRANT", expiresAt: null }],
      } as never),
    ).rejects.toMatchObject({ status: 409 });
    expect(entitlements.invalidate).not.toHaveBeenCalled();
    expect(resolver.invalidate).not.toHaveBeenCalled();
    expect(overrides.invalidate).not.toHaveBeenCalled();
  });
});
