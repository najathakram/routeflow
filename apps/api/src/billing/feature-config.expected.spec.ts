/**
 * W-1954 A1 fix round 1, row 1: the mode PUT accepts an optional `expected` hash (the Setup tab's compare-and-set).
 * Present and stale: 409 FEATURE_INPUTS_CHANGED and nothing written. Absent: unchanged, today's callers still work.
 */
import { ConflictException } from "@nestjs/common";
import { FeatureConfigController } from "./feature-config.controller";
import { API_ERROR_CODES } from "../common/api-error-codes";

const admin = { sub: "admin-1", tenantId: null, role: "SUPER_ADMIN" } as any;

function make(fresh: boolean) {
  const featureConfig = {
    getState: jest.fn(async () => ({ value: "standard" })),
    set: jest.fn(async () => undefined),
    clear: jest.fn(),
  } as any;
  const featureChanges = {
    assertFresh: jest.fn(async (_t: string, expected?: string) => {
      if (expected != null && !fresh) {
        throw new ConflictException({ code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED });
      }
    }),
  } as any;
  return {
    c: new FeatureConfigController(featureConfig, featureChanges),
    featureConfig,
    featureChanges,
  };
}

describe("W-1954 A1: mode PUT compare-and-set", () => {
  it("B's mode save with a stale hash is refused STALE and writes nothing", async () => {
    const { c, featureConfig } = make(false);
    await expect(
      c.setState(
        "t-acme",
        "orders_inline_returns",
        { mode: "standard", reason: "r", expected: "old" },
        admin,
      ),
    ).rejects.toMatchObject({ response: { code: API_ERROR_CODES.FEATURE_INPUTS_CHANGED } });
    expect(featureConfig.set).not.toHaveBeenCalled();
  });

  it("a mode save without expected still works (today's callers)", async () => {
    const { c, featureConfig } = make(false);
    await c.setState("t-acme", "orders_inline_returns", { mode: "standard", reason: "r" }, admin);
    expect(featureConfig.set).toHaveBeenCalledTimes(1);
  });

  it("a mode save at the current hash works", async () => {
    const { c, featureConfig } = make(true);
    await c.setState(
      "t-acme",
      "orders_inline_returns",
      { mode: "standard", reason: "r", expected: "now" },
      admin,
    );
    expect(featureConfig.set).toHaveBeenCalledTimes(1);
  });
});
