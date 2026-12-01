import { SubscriptionService } from "./subscription.service";

/**
 * SA-775 rollout: the web banners cannot call `autoLockAllowed`, so the subscription view carries ONE server-computed
 * boolean, `autoLockHeld`: true when the rollout pause holds every automatic lock a banner threatens (the unpaid-invoice
 * pause and the trial expiry). It is computed through the SAME gate the writers use; absent = today's behaviour.
 */
function viewWith(opts: {
  cls?: string | null;
  paused?: boolean | "throw";
  noSwitch?: boolean;
  released?: string[];
}) {
  const catalog = {
    getVersionForTenant: jest.fn().mockResolvedValue({ definitions: [], addonSkus: [] }),
  } as any;
  const prisma = {
    tenantSubscription: { findUnique: jest.fn().mockResolvedValue(null) },
    tenantAddon: { findMany: jest.fn().mockResolvedValue([]) },
    tenant: {
      findUnique: jest
        .fn()
        .mockResolvedValue({ class: opts.cls === undefined ? "PRODUCTION" : opts.cls }),
    },
  } as any;
  const isPaused = jest.fn(async () => {
    if (opts.paused === "throw") throw new Error("switch read failed");
    return opts.paused !== false;
  });
  const releasedKinds = jest.fn(async () => new Set(opts.released ?? []));
  const svc = new SubscriptionService(
    prisma,
    catalog,
    {
      resolve: jest
        .fn()
        .mockResolvedValue({ planKey: "TEAM", status: "ACTIVE", planVersionId: "v7" }),
    } as any,
    {} as any,
    undefined,
    undefined,
    opts.noSwitch ? undefined : ({ isPaused, releasedKinds } as any),
  );
  return { run: () => svc.getSubscription("t1"), isPaused, releasedKinds, prisma };
}

describe("SubscriptionService.getSubscription - autoLockHeld (SA-775 rollout)", () => {
  it("paused switch + PRODUCTION: true", async () => {
    const v = viewWith({ paused: true, cls: "PRODUCTION" });
    expect((await v.run()).autoLockHeld).toBe(true);
    expect(v.isPaused).toHaveBeenCalled();
  });

  it.each([null, "SOMETHING_NEW"])(
    "paused switch + class %p (unclassifiable): true (fail closed)",
    async (cls) => {
      expect((await viewWith({ paused: true, cls }).run()).autoLockHeld).toBe(true);
    },
  );

  it.each(["TEST", "DEMO", "INTERNAL"])(
    "paused switch + %s class: false (QA still locks)",
    async (cls) => {
      expect((await viewWith({ paused: true, cls }).run()).autoLockHeld).toBe(false);
    },
  );

  it("switch not paused: false at the cost of ONE switch read - no tenant read, no second gate call", async () => {
    const v = viewWith({ paused: false });
    expect((await v.run()).autoLockHeld).toBe(false);
    expect(v.isPaused).toHaveBeenCalledTimes(1);
    expect(v.prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  it("switch paused: the tenant class is read once", async () => {
    const v = viewWith({ paused: true });
    await v.run();
    expect(v.prisma.tenant.findUnique).toHaveBeenCalledTimes(1);
  });

  it("no switch injected (a bare unit spec): false, and the tenant row is never read", async () => {
    const v = viewWith({ noSwitch: true });
    expect((await v.run()).autoLockHeld).toBe(false);
    expect(v.prisma.tenant.findUnique).not.toHaveBeenCalled();
  });

  // AUTOPAY-1 PR-D (D.5): autoLockHeld itself is unchanged; a released payment_overdue settles it on the first ask.
  it("D.5: switch paused, payment_overdue released: false, and only payment_overdue is asked", async () => {
    const v = viewWith({ paused: true, cls: "PRODUCTION", released: ["payment_overdue"] });
    expect((await v.run()).autoLockHeld).toBe(false);
    expect(v.releasedKinds).toHaveBeenCalledTimes(1);
  });
});
