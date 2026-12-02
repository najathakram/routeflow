import { ConflictException, ServiceUnavailableException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { CardFirstFlagService } from "./card-first-flag.service";
import { SubscriptionMutationService } from "./subscription-mutation.service";

// The tenant-price lock is a DB advisory lock; here it just runs the locked body.
jest.mock("./price-lock", () => ({
  ...jest.requireActual("./price-lock"),
  underTenantPriceLock: jest.fn((_t: string, fn: () => Promise<unknown>) => fn()),
}));

/**
 * AUTOPAY-1 PR-G (decision ruling 4): the card-first flag read is tri-state. When the flag cannot be read, the
 * gate still runs, and only the op it would send to Checkout (the one that makes a card-less business ACTIVE
 * for free) is refused with a retryable 503. Everything else answers as the flag off does. The flag service is
 * the real one over a `$queryRaw` that throws; the locked writers are stubs that record they were reached.
 */
function service(opts: {
  flag: "on" | "off" | "error";
  tenant: { status: string; readOnlyReason?: string | null };
  sub?: { stripeSubId: string | null; externalPayment: boolean } | null;
}) {
  const prisma = {
    $queryRaw: jest.fn(async () => {
      if (opts.flag === "error") throw new Error("connection reset");
      return [{ value: opts.flag }];
    }),
    tenant: { findUnique: jest.fn(async () => opts.tenant) },
    tenantSubscription: { findUnique: jest.fn(async () => opts.sub ?? null) },
    auditLog: { findFirst: jest.fn(async () => null) },
  };
  const svc = Object.create(SubscriptionMutationService.prototype) as Record<string, any>;
  svc.prisma = prisma;
  svc.cardFirst = new CardFirstFlagService(prisma as never);
  const logger = { error: jest.fn(), warn: jest.fn(), log: jest.fn() };
  svc.logger = logger;
  svc.assertNotOverdue = jest.fn(async () => undefined);
  // The writers: reaching one means the plan (and, for a trial, ACTIVE) would be written.
  const written = {
    subscribeLocked: jest.fn(),
    upgradeLocked: jest.fn(),
    downgradeLocked: jest.fn(),
  };
  for (const [k, fn] of Object.entries(written)) {
    fn.mockResolvedValue({ status: "ACTIVE" });
    svc[k] = fn;
  }
  const s = svc as unknown as SubscriptionMutationService;
  return {
    subscribe: () => s.subscribe("t1", { planKey: "STARTER", cycle: "MONTHLY" } as never, "u1"),
    upgrade: () => s.upgrade("t1", "TEAM", "u1"),
    downgrade: () => s.downgrade("t1", "STARTER", [], "u1"),
    written,
    logger,
  };
}

async function errorOf(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => "resolved",
    (e: unknown) => e,
  );
}

const CARD_PAYER = { stripeSubId: "sub_acme", externalPayment: false };

describe("AUTOPAY-1 PR-G: the card-first flag cannot be read", () => {
  it("G.1 card-first flag read error refuses subscribe for a TRIAL (nothing written)", async () => {
    const m = service({ flag: "error", tenant: { status: "TRIAL" } });
    const err = await errorOf(m.subscribe());
    // wrong value (today): "resolved", the trial written ACTIVE with no card
    expect(err).toBeInstanceOf(ServiceUnavailableException);
    expect((err as ServiceUnavailableException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.CARD_FIRST_UNAVAILABLE,
    });
    expect(m.written.subscribeLocked).not.toHaveBeenCalled();
  });

  it("the 503 logs an error naming the op and the tenant id; a refusal-free path logs nothing", async () => {
    const m = service({ flag: "error", tenant: { status: "TRIAL" } });
    await errorOf(m.subscribe());
    // wrong value (before): no error line, so an unreadable flag refusing sign-ups went unseen
    expect(m.logger.error).toHaveBeenCalledTimes(1);
    expect(m.logger.error.mock.calls[0][0]).toBe(
      "card-first flag unreadable: refused subscribe for tenant t1 (would activate with no card)",
    );
    const payer = service({ flag: "error", tenant: { status: "ACTIVE" }, sub: CARD_PAYER });
    await payer.upgrade();
    expect(payer.logger.error).not.toHaveBeenCalled();
  });

  it("a trial whose trial ended (READ_ONLY trial_*) is refused the same way, on subscribe and upgrade", async () => {
    const tenant = { status: "READ_ONLY", readOnlyReason: "trial_expired" };
    for (const op of ["subscribe", "upgrade"] as const) {
      const m = service({ flag: "error", tenant });
      expect(await errorOf(m[op]())).toBeInstanceOf(ServiceUnavailableException);
      expect(m.written.subscribeLocked).not.toHaveBeenCalled();
      expect(m.written.upgradeLocked).not.toHaveBeenCalled();
    }
  });

  it("G.2 flag read error: a card payer's upgrade and a downgrade proceed", async () => {
    const payer = service({ flag: "error", tenant: { status: "ACTIVE" }, sub: CARD_PAYER });
    await expect(payer.upgrade()).resolves.toEqual({ status: "ACTIVE" });
    await expect(payer.downgrade()).resolves.toEqual({ status: "ACTIVE" });
    // a trial's downgrade is no Checkout op: it answers as the flag off does
    const trial = service({ flag: "error", tenant: { status: "TRIAL" } });
    await expect(trial.downgrade()).resolves.toEqual({ status: "ACTIVE" });
  });

  it("flag read error: a gate refusal that is not Checkout answers as the flag off (no 503, no 409)", async () => {
    const manual = service({
      flag: "error",
      tenant: { status: "ACTIVE" },
      sub: { stripeSubId: null, externalPayment: true },
    });
    await expect(manual.upgrade()).resolves.toEqual({ status: "ACTIVE" });
    const payerPick = service({ flag: "error", tenant: { status: "ACTIVE" }, sub: CARD_PAYER });
    await expect(payerPick.subscribe()).resolves.toEqual({ status: "ACTIVE" });
  });

  it("the read error is not cached: the next request reads again", async () => {
    const m = service({ flag: "error", tenant: { status: "TRIAL" } });
    await errorOf(m.subscribe());
    await errorOf(m.subscribe());
    expect(m.written.subscribeLocked).not.toHaveBeenCalled();
  });
});

describe("AUTOPAY-1 PR-G: the flag readable (guards, unchanged)", () => {
  it("off: a trial subscribes (inert while the flag is off)", async () => {
    const m = service({ flag: "off", tenant: { status: "TRIAL" } });
    await expect(m.subscribe()).resolves.toEqual({ status: "ACTIVE" });
  });

  it("on: a trial's subscribe is the coded 409 to Checkout, never the 503", async () => {
    const m = service({ flag: "on", tenant: { status: "TRIAL" } });
    const err = await errorOf(m.subscribe());
    expect(err).toBeInstanceOf(ConflictException);
    expect((err as ConflictException).getResponse()).toMatchObject({
      code: API_ERROR_CODES.CHOOSE_PLAN_AT_CHECKOUT,
    });
    expect(m.written.subscribeLocked).not.toHaveBeenCalled();
  });
});

describe("CardFirstFlagService.read (tri-state)", () => {
  const flag = (q: () => Promise<unknown>) =>
    new CardFirstFlagService({ $queryRaw: jest.fn(q) } as never);
  it.each<[string, () => Promise<unknown>, string, boolean]>([
    ["on", async () => [{ value: " On " }], "on", true],
    ["off", async () => [{ value: "off" }], "off", false],
    ["no row", async () => [], "off", false],
    ["an unrecognised value", async () => [{ value: "yes" }], "off", false],
    [
      "a read error",
      async () => {
        throw new Error("timeout");
      },
      "unknown",
      false,
    ],
  ])("%s", async (_name, q, state, enabled) => {
    expect(await flag(q).read()).toBe(state);
    expect(await flag(q).isEnabled()).toBe(enabled);
  });
});
