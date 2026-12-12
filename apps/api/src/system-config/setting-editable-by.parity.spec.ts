/**
 * W-1962 W1a: the server's copies of "who can change it" equal the shared rows (L-151: the API owns its
 * copies, the shared list is the page's; this spec pins them equal so neither can drift).
 */
import { API_ERROR_CODES as SHARED_CODES, SETTINGS_REGISTRY } from "@routeflow/types";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { FEATURE_REGISTRY } from "../billing/feature-registry";
import { POLICY_REGISTRY } from "../policy/policy-registry";
import { PLATFORM_ONLY_SETTING_KEYS } from "./setting-editable-by";

const rowFor = (key: string) => SETTINGS_REGISTRY.find((r) => r.key === key);

describe("setting editableBy: the server copies equal the shared rows", () => {
  it("the server copies equal the shared rows", () => {
    const policyDiffs = POLICY_REGISTRY.filter(
      (e) => rowFor(e.key)?.editableBy !== e.editableBy,
    ).map((e) => e.key);
    const modeDiffs = FEATURE_REGISTRY.filter(
      (f) => f.config && rowFor(f.key)?.editableBy !== f.config.editableBy,
    ).map((f) => f.key);
    const sharedPlatformOnly = SETTINGS_REGISTRY.filter(
      (r) =>
        (r.home === "systemConfig" || r.home === "tenantConfig") && r.editableBy === "platform",
    )
      .map((r) => r.key)
      .sort();
    expect({
      policyDiffs,
      modeDiffs,
      platformOnly: [...PLATFORM_ONLY_SETTING_KEYS].sort(),
    }).toEqual({ policyDiffs: [], modeDiffs: [], platformOnly: sharedPlatformOnly });
  });

  it("every copy holds one of the two values, on all policy keys and all mode features", () => {
    const values = [
      ...POLICY_REGISTRY.map((e) => e.editableBy),
      ...FEATURE_REGISTRY.filter((f) => f.config).map((f) => f.config!.editableBy),
    ];
    expect(values.length).toBeGreaterThanOrEqual(22);
    expect(values.filter((v) => v !== "tenant" && v !== "platform")).toEqual([]);
  });

  it("the platform-only set names only rows that exist in the two homes it covers", () => {
    const homes = (k: string) => rowFor(k)?.home;
    expect(
      [...PLATFORM_ONLY_SETTING_KEYS].filter(
        (k) => homes(k) !== "systemConfig" && homes(k) !== "tenantConfig",
      ),
    ).toEqual([]);
  });

  it("the refusal code is the shared one", () => {
    expect(API_ERROR_CODES.SETTING_PLATFORM_ONLY).toBe(SHARED_CODES.SETTING_PLATFORM_ONLY);
  });
});
