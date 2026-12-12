/**
 * W-1954 A1b: `FeatureOverrideService.recentlyEnded`, the overrides that stopped applying in the last 30 days, for the
 * Setup list's "ended" rows. An override ends when its date passes or when it is cleared, whichever came first.
 * Boundary: exactly 30 days ago is still listed; one millisecond older is not.
 */
import { FeatureOverrideService, RECENTLY_ENDED_DAYS } from "./feature-override.service";

const NOW = new Date("2026-12-12T12:00:00.000Z");
const DAY = 86_400_000;

function row(over: Record<string, unknown>) {
  return {
    featureKey: "flag.reports",
    effect: "GRANT",
    kind: "COMP",
    reason: "acme trial",
    expiresAt: null,
    revokedAt: null,
    ...over,
  };
}

function service(rows: unknown[]) {
  const findMany = jest.fn(async () => rows);
  const svc = new FeatureOverrideService({ tenantFeatureOverride: { findMany } } as never);
  return { svc, findMany };
}

describe("W-1954 A1b: recentlyEnded", () => {
  it("the window is 30 days", () => {
    expect(RECENTLY_ENDED_DAYS).toBe(30);
  });

  it("an override that ended exactly 30 days ago is listed, one millisecond older is not", async () => {
    const edge = new Date(NOW.getTime() - 30 * DAY);
    const { svc } = service([
      row({ featureKey: "a", expiresAt: edge, revokedAt: edge }),
      row({
        featureKey: "b",
        expiresAt: new Date(edge.getTime() - 1),
        revokedAt: new Date(edge.getTime() - 1),
      }),
    ]);
    const out = await svc.recentlyEnded("t1", NOW);
    expect(out.map((r) => r.featureKey)).toEqual(["a"]);
  });

  it("an expired-then-swept row ends at its date, not at the later sweep", async () => {
    const expiry = new Date(NOW.getTime() - 40 * DAY);
    const sweep = new Date(NOW.getTime() - 1 * DAY);
    const { svc } = service([row({ expiresAt: expiry, revokedAt: sweep })]);
    expect(await svc.recentlyEnded("t1", NOW)).toEqual([]);
  });

  it("says how it ended: expired, or cleared by a person", async () => {
    const day = new Date(NOW.getTime() - 2 * DAY);
    const { svc } = service([
      row({ featureKey: "x", expiresAt: day, revokedAt: day }),
      row({ featureKey: "y", expiresAt: null, revokedAt: day }),
    ]);
    const out = await svc.recentlyEnded("t1", NOW);
    expect(out.map((r) => [r.featureKey, r.how])).toEqual([
      ["x", "expired"],
      ["y", "cleared"],
    ]);
    expect(out[0].endedAt).toBe(day.toISOString());
  });

  it("a row that still applies (a future date, not cleared) is never listed", async () => {
    const { svc } = service([row({ expiresAt: new Date(NOW.getTime() + DAY) })]);
    expect(await svc.recentlyEnded("t1", NOW)).toEqual([]);
  });

  it("reads one tenant only", async () => {
    const { svc, findMany } = service([]);
    await svc.recentlyEnded("t-acme", NOW);
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expect.objectContaining({ tenantId: "t-acme" }) }),
    );
  });

  it("a failed read is an empty list, never a thrown error", async () => {
    const svc = new FeatureOverrideService({
      tenantFeatureOverride: { findMany: jest.fn().mockRejectedValue(new Error("db down")) },
    } as never);
    expect(await svc.recentlyEnded("t1", NOW)).toEqual([]);
  });
});
