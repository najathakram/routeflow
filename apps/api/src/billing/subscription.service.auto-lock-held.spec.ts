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
  const releasedAt = new Date(Date.now() - 60_000);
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
  const releases = jest.fn(
    async () => new Map((opts.released ?? []).map((k) => [k, releasedAt] as const)),
  );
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
    opts.noSwitch ? undefined : ({ isPaused, releases } as any),
  );
  return { run: () => svc.getSubscription("t1"), isPaused, releases, prisma };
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

  // AUTOPAY-1 PR-D (SA 16:32Z): kinds release one at a time, so the view carries one flag per kind.
  const flags = async (v: ReturnType<typeof viewWith>) => {
    const view = await v.run();
    return { auto: view.autoLockHeld, trial: view.trialLockHeld };
  };

  it("D.5: only trial_expired released: autoLockHeld true, trialLockHeld false", async () => {
    expect(await flags(viewWith({ paused: true, released: ["trial_expired"] }))).toEqual({
      auto: true,
      trial: false,
    });
  });

  it("D.5b: only payment_overdue released: autoLockHeld false, trialLockHeld true", async () => {
    expect(await flags(viewWith({ paused: true, released: ["payment_overdue"] }))).toEqual({
      auto: false,
      trial: true,
    });
  });

  it("D.5c: none released - both held; both released - neither", async () => {
    expect(await flags(viewWith({ paused: true }))).toEqual({ auto: true, trial: true });
    expect(
      await flags(viewWith({ paused: true, released: ["payment_overdue", "trial_expired"] })),
    ).toEqual({ auto: false, trial: false });
  });

  it("D.5c: not paused - both false with no tenant or release read; an unprotected class - both false", async () => {
    const off = viewWith({ paused: false });
    expect(await flags(off)).toEqual({ auto: false, trial: false });
    expect(off.prisma.tenant.findUnique).not.toHaveBeenCalled();
    expect(off.releases).not.toHaveBeenCalled();
    expect(await flags(viewWith({ paused: true, cls: "TEST" }))).toEqual({
      auto: false,
      trial: false,
    });
  });

  it("D.5d: one switch read, one tenant read and one release read per view", async () => {
    const v = viewWith({ paused: true, released: ["trial_expired"] });
    await v.run();
    expect(v.isPaused).toHaveBeenCalledTimes(1);
    expect(v.prisma.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect(v.releases).toHaveBeenCalledTimes(1);
  });
});
