import { Logger } from "@nestjs/common";
import {
  AUTO_LOCK_KINDS,
  AUTO_LOCK_SKIP_AUDIT_ACTION,
  autoLockAllowed,
  autoLockKindOfMilestone,
  lockAllowedSince,
  recordAutoLockSkip,
  type AutoLockKind,
} from "./auto-lock-gate";
import { AutoLockSwitchService } from "./auto-lock-switch.service";

const sw = (paused: boolean) => ({ isPaused: jest.fn().mockResolvedValue(paused) });

describe("autoLockAllowed: the class x paused matrix (fails CLOSED on an unknown class)", () => {
  const classes = ["PRODUCTION", "DEMO", "TEST", "INTERNAL"] as const;
  it.each(AUTO_LOCK_KINDS.flatMap((k) => classes.map((c) => [k, c] as const)))(
    "%s / %s",
    async (kind: AutoLockKind, cls) => {
      // paused: only an explicit non-production class locks
      expect(await autoLockAllowed(sw(true), { id: "t", class: cls }, kind)).toBe(
        cls !== "PRODUCTION",
      );
      // unpaused: everything locks as today
      expect(await autoLockAllowed(sw(false), { id: "t", class: cls }, kind)).toBe(true);
    },
  );

  it.each([[undefined], [null], ["WEIRD"], [""], ["production"], ["test"]])(
    "paused + class %j is PROTECTED (held), unpaused it locks as today",
    async (cls) => {
      expect(await autoLockAllowed(sw(true), { id: "t", class: cls }, "trial_expired")).toBe(false);
      expect(await autoLockAllowed(sw(false), { id: "t", class: cls }, "trial_expired")).toBe(true);
    },
  );

  it("an unwired switch (a bare unit spec) allows", async () => {
    expect(
      await autoLockAllowed(undefined, { id: "t", class: "PRODUCTION" }, "trial_expired"),
    ).toBe(true);
    expect(await autoLockAllowed(null, { id: "t", class: undefined }, "trial_expired")).toBe(true);
  });
});

describe("autoLockKindOfMilestone", () => {
  it("round-trips every kind and rejects foreign milestones", () => {
    for (const k of AUTO_LOCK_KINDS) {
      expect(autoLockKindOfMilestone(`AUTO_LOCK_PAUSED:${k}`)).toBe(k);
    }
    expect(autoLockKindOfMilestone("TRIAL_ENDING_7D")).toBeNull();
    expect(autoLockKindOfMilestone("AUTO_LOCK_PAUSED:nope")).toBeNull();
  });
});

/** A tiny in-memory stand-in for the two tables the recorder touches (ON CONFLICT DO NOTHING semantics). */
function memoryClient() {
  const claims = new Set<string>();
  const audits: any[] = [];
  const tx: any = {
    billingNotificationLog: {
      createMany: jest.fn(async ({ data }: any) => {
        let count = 0;
        for (const d of data) {
          const k = `${d.tenantId}|${d.milestone}|${d.key}`;
          if (!claims.has(k)) {
            claims.add(k);
            count++;
          }
        }
        return { count };
      }),
    },
    auditLog: { create: jest.fn(async ({ data }: any) => void audits.push(data)) },
  };
  const client: any = { ...tx, $transaction: jest.fn(async (fn: any) => fn(tx)) };
  return { client, tx, claims, audits };
}

describe("recordAutoLockSkip", () => {
  const skip = {
    tenantId: "t1",
    kind: "trial_expired" as const,
    key: "2026-10-01T00:00:00.000Z",
    wouldHaveSet: { status: "READ_ONLY", readOnlyReason: "trial_expired" },
  };

  it("one claim and ONE audit row, however many hourly passes meet the same case (x3)", async () => {
    const { client, claims, audits } = memoryClient();
    const results = [
      await recordAutoLockSkip(client, skip),
      await recordAutoLockSkip(client, skip),
      await recordAutoLockSkip(client, skip),
    ];
    expect(results).toEqual([true, false, false]);
    expect([...claims]).toEqual(["t1|AUTO_LOCK_PAUSED:trial_expired|2026-10-01T00:00:00.000Z"]);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      tenantId: "t1",
      action: AUTO_LOCK_SKIP_AUDIT_ACTION,
      entityType: "Tenant",
      entityId: "t1",
      userId: null,
    });
    expect(audits[0].meta).toMatchObject({
      kind: "trial_expired",
      wouldHaveSet: skip.wouldHaveSet,
      reason: "paused by rollout switch",
    });
  });

  it("a new key (an EXTENDED trial) or a new kind is a new case", async () => {
    const { client, audits } = memoryClient();
    await recordAutoLockSkip(client, skip);
    await recordAutoLockSkip(client, { ...skip, key: "2026-11-01T00:00:00.000Z" });
    await recordAutoLockSkip(client, { ...skip, kind: "trial_cancelled" });
    expect(audits).toHaveLength(3);
  });

  it("writes the actor's user id for a held tenant click, and nothing else about people", async () => {
    const { client, audits } = memoryClient();
    await recordAutoLockSkip(client, { ...skip, kind: "trial_cancelled", actorId: "u9" });
    expect(audits[0].userId).toBe("u9");
    expect(JSON.stringify(audits[0].meta)).not.toMatch(/email|name/i);
  });

  it("joins an open transaction client (no nested $transaction)", async () => {
    const { tx, audits } = memoryClient();
    expect(await recordAutoLockSkip(tx, skip)).toBe(true);
    expect(audits).toHaveLength(1);
  });

  it("never throws: a failing write is logged and reported as not recorded", async () => {
    const { client, tx } = memoryClient();
    tx.billingNotificationLog.createMany.mockRejectedValueOnce(new Error("boom"));
    const warn = jest.fn();
    expect(await recordAutoLockSkip(client, skip, { warn })).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("skip_record_failed"));
  });
});

/**
 * AUTOPAY-1 PR-D (SA amendment 6): a per-kind release while the switch is paused. The releases live under ONE
 * PlatformConfig key as `{"<kind>":"<ISO instant>"}` (missing = nothing released, so this ships dark); a kind released at
 * or before `now` locks for every class, any other kind stays held.
 */
describe("autoLockAllowed / lockAllowedSince: a kind released while the switch is paused (AUTOPAY-1 PR-D)", () => {
  const PROD = { id: "t", class: "PRODUCTION" };
  const NOW = new Date("2026-12-10T12:00:00.000Z");
  const R = new Date("2026-12-05T00:00:00.000Z");
  const U = new Date("2026-12-07T00:00:00.000Z");
  const sw = (o: { paused?: boolean; released?: Record<string, Date>; throws?: boolean }) => ({
    isPaused: jest.fn().mockResolvedValue(o.paused !== false),
    unpausedSince: jest.fn().mockResolvedValue(o.paused === false ? U : null),
    releases: jest.fn(async () => {
      if (o.throws) throw new Error("db down");
      return new Map(Object.entries(o.released ?? {}));
    }),
  });
  const service = (queryRaw: jest.Mock) =>
    new AutoLockSwitchService({ $queryRaw: queryRaw } as any) as unknown as {
      releases: () => Promise<ReadonlyMap<string, Date>>;
    };

  it("switch paused, payment_overdue released: a PRODUCTION dunning pause is allowed and trial_expired stays held", async () => {
    const s = sw({ released: { payment_overdue: R } });
    expect(await autoLockAllowed(s, PROD, "payment_overdue", NOW)).toBe(true);
    expect(await autoLockAllowed(s, PROD, "trial_expired", NOW)).toBe(false);
    expect(await lockAllowedSince(s, PROD, "payment_overdue", NOW)).toEqual(R);
    expect(await lockAllowedSince(s, PROD, "trial_expired", NOW)).toBeNull();
  });

  it("D.15: a release instant after now is not released yet", async () => {
    const s = sw({ released: { payment_overdue: new Date(NOW.getTime() + 1) } });
    expect(await autoLockAllowed(s, PROD, "payment_overdue", NOW)).toBe(false);
    expect(await lockAllowedSince(s, PROD, "payment_overdue", NOW)).toBeNull();
  });

  it("D.14: unpaused at U with R < U: the boundary is R; with R > U it is U", async () => {
    expect(
      await lockAllowedSince(
        sw({ paused: false, released: { payment_overdue: R } }),
        PROD,
        "payment_overdue",
        NOW,
      ),
    ).toEqual(R);
    const late = new Date("2026-12-08T00:00:00.000Z");
    expect(
      await lockAllowedSince(
        sw({ paused: false, released: { payment_overdue: late } }),
        PROD,
        "payment_overdue",
        NOW,
      ),
    ).toEqual(U);
  });

  it("an unprotected class or no switch has no boundary", async () => {
    expect(await lockAllowedSince(sw({}), { class: "TEST" }, "payment_overdue", NOW)).toBeNull();
    expect(await lockAllowedSince(undefined, PROD, "payment_overdue", NOW)).toBeNull();
  });

  it("D.15: the invariant - for a protected tenant autoLockAllowed === (lockAllowedSince !== null), across paused x released", async () => {
    const cases: Array<{ paused: boolean; released?: Record<string, Date>; throws?: boolean }> = [
      { paused: true },
      { paused: true, released: { payment_overdue: R } },
      { paused: true, released: { payment_overdue: new Date(NOW.getTime() + 60_000) } },
      { paused: true, released: { trial_expired: R } },
      { paused: true, throws: true },
      { paused: false },
      { paused: false, released: { payment_overdue: R } },
    ];
    for (const c of cases) {
      for (const cls of ["PRODUCTION", null, "SOMETHING_NEW"]) {
        const t = { id: "t", class: cls };
        expect([c, cls, await autoLockAllowed(sw(c), t, "payment_overdue", NOW)]).toEqual([
          c,
          cls,
          (await lockAllowedSince(sw(c), t, "payment_overdue", NOW)) !== null,
        ]);
      }
    }
  });

  it("release read error = nothing released", async () => {
    expect(await autoLockAllowed(sw({ throws: true }), PROD, "payment_overdue", NOW)).toBe(false);
    const logged = jest.spyOn(Logger.prototype, "error").mockImplementation(() => undefined);
    const svc = service(jest.fn().mockRejectedValue(new Error("db down")));
    expect(await svc.releases()).toEqual(new Map());
    logged.mockRestore();
  });

  it("D.15: releases() reads ONE PlatformConfig key as {kind: ISO}; each bad value releases nothing with ONE warning", async () => {
    const warned = jest.spyOn(Logger.prototype, "warn").mockImplementation(() => undefined);
    const read = (value: string | null) =>
      service(jest.fn().mockResolvedValue(value == null ? [] : [{ value }])).releases();
    expect(await read('{"payment_overdue":"2026-12-05T00:00:00.000Z"}')).toEqual(
      new Map([["payment_overdue", R]]),
    );
    expect(warned).not.toHaveBeenCalled();
    for (const v of [null, "", "  "]) expect(await read(v)).toEqual(new Map());
    expect(warned).not.toHaveBeenCalled(); // missing / blank = nothing set, silently
    for (const v of [
      '{"payment_overdue":"not-a-date"}',
      '["payment_overdue"]',
      '{"bogus":"2026-12-05T00:00:00.000Z"}',
      "payment_overdue",
      '{"payment_overdue":5}',
    ]) {
      warned.mockClear();
      expect(await read(v)).toEqual(new Map());
      expect(warned).toHaveBeenCalledTimes(1);
      expect(String(warned.mock.calls[0][0])).toContain("platform.autoLockReleasedKinds");
    }
    // a good entry beside a bad one still releases, and still warns once
    warned.mockClear();
    expect(await read('{"payment_overdue":"2026-12-05T00:00:00.000Z","bogus":"x"}')).toEqual(
      new Map([["payment_overdue", R]]),
    );
    expect(warned).toHaveBeenCalledTimes(1);
    // the echo is capped at 64 characters of the stored value
    warned.mockClear();
    await read(`{"${"x".repeat(200)}":1}`);
    expect(String(warned.mock.calls[0][0])).not.toContain("x".repeat(65));
    const q = jest.fn().mockResolvedValue([]);
    await service(q).releases();
    expect(q.mock.calls[0].slice(1)).toEqual(["platform.autoLockReleasedKinds"]);
    warned.mockRestore();
  });
});
