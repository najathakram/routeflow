/**
 * W-1504 PR-5b (R11, SA-Q5): what a `settings.changed` row may copy. Values only for a key the settings registry lists
 * that is not a secret; the key alone otherwise; no row for an unchanged value or for a key whose own writer records it.
 * The API's key list is a literal copy of the shared registry's SystemConfig rows, pinned equal here (L-072).
 */
import { SETTINGS_REGISTRY } from "@routeflow/types";
import type { AuditTx } from "../audit/audit-event";
import {
  SETTINGS_AUDIT_VALUE_KEYS,
  SETTINGS_KEYS_WITH_OWN_AUDIT_ROW,
  auditSettingChange,
  settingKeyRegistered,
} from "./settings-audit";
import { SECRET_KEYS } from "./system-config.service";
import { credentialViolations, namesCredential } from "../testing/audit-credential-scan";

const actor = { userId: "u-1", impersonatedBy: null, via: "STAFF" as const };

function fakeTx() {
  const create = jest.fn().mockResolvedValue({});
  return { tx: { auditLog: { create } } as AuditTx, create };
}

const write = (tx: AuditTx, key: string, before: string | null, after: string) =>
  auditSettingChange(tx, {
    tenantId: "t-1",
    key,
    before,
    after,
    secret: SECRET_KEYS.has(key),
    actor,
  });

describe("settings-audit (W-1504 PR-5b, R11)", () => {
  it("the value-key list is exactly the shared registry's SystemConfig keys", () => {
    const shared = SETTINGS_REGISTRY.filter((r) => r.home === "systemConfig")
      .map((r) => r.key)
      .sort();
    expect([...SETTINGS_AUDIT_VALUE_KEYS].sort()).toEqual(shared);
  });

  it("every secret key and every own-row key is a registry key (so the exclusions below are what keep them out)", () => {
    for (const k of [...SECRET_KEYS].filter((k) => !k.startsWith("zoho.")))
      expect(settingKeyRegistered(k)).toBe(true);
    for (const k of SETTINGS_KEYS_WITH_OWN_AUDIT_ROW) expect(settingKeyRegistered(k)).toBe(true);
  });

  it("matches exact keys and `prefix.*` rows, and nothing else", () => {
    expect(settingKeyRegistered("invoice.defaultTerms")).toBe(true);
    expect(settingKeyRegistered("margin.floor.category.beverages")).toBe(true);
    expect(settingKeyRegistered("margin.floor.category.")).toBe(false);
    expect(settingKeyRegistered("margin.floor")).toBe(false);
    expect(settingKeyRegistered("invoice.defaultTermsX")).toBe(false);
    expect(settingKeyRegistered("qa.unlisted")).toBe(false);
  });

  it("a registry key records before and after", async () => {
    const { tx, create } = fakeTx();
    await write(tx, "invoice.defaultTerms", "Net 15", "Net 30");
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0][0].data).toMatchObject({
      tenantId: "t-1",
      userId: "u-1",
      action: "settings.changed",
      entityType: "SystemConfig",
      entityId: "invoice.defaultTerms",
      meta: {
        v: 1,
        via: "STAFF",
        before: { value: "Net 15" },
        after: { value: "Net 30" },
        extra: { key: "invoice.defaultTerms", values: true },
      },
    });
  });

  it("a new registry key has no before", async () => {
    const { tx, create } = fakeTx();
    await write(tx, "settings.taxRate", null, "8.25");
    expect(create.mock.calls[0][0].data.meta).toMatchObject({
      before: null,
      after: { value: "8.25" },
    });
  });

  it("an unlisted key and a secret key record the key only", async () => {
    for (const [key, before, after] of [
      ["qa.unlisted", "qa-old-value", "qa-new-value"],
      ["email.smtpPassword", "old-secret", "new-secret"],
      ["zoho.refreshToken", null, "qa-refresh-token"],
    ] as const) {
      const { tx, create } = fakeTx();
      await write(tx, key, before, after);
      const meta = create.mock.calls[0][0].data.meta;
      expect(meta).toMatchObject({ before: null, after: null });
      expect(meta.extra).toEqual({ key }); // the key alone: nothing beside it
      expect(JSON.stringify(meta)).not.toContain(after);
    }
  });

  it("an unchanged value and an own-row key write nothing", async () => {
    const { tx, create } = fakeTx();
    await write(tx, "invoice.defaultTerms", "Net 30", "Net 30");
    await write(tx, "settings.navLayout", "{}", '{"pinned":[]}');
    await write(tx, "anthropic.apiKey", null, "sk-ant-qa");
    expect(create).not.toHaveBeenCalled();
  });

  it("R-565: every row passes #4697's credential scan (a secret, an unlisted, a credential-named and a value key)", async () => {
    for (const [key, before, after] of [
      ["email.smtpPassword", "old-secret", "new-secret"],
      ["zoho.clientSecret", null, "qa-client-secret"],
      ["zoho.refreshToken", null, "qa-refresh-token"],
      ["qa.unlistedAccessToken", null, "qa-token-value"],
      ["qa.unlisted", "a", "b"],
      ["invoice.defaultTerms", "Net 15", "Net 30"],
      ["invoice.hideBarcodes", "false", "true"],
    ] as const) {
      const { tx, create } = fakeTx();
      await write(tx, key, before, after);
      expect([key, credentialViolations(create.mock.calls[0][0].data.meta)]).toEqual([key, []]);
    }
  });

  it("R-565: no key whose values are copied names a credential (so a values row never carries one)", () => {
    const copied = SETTINGS_AUDIT_VALUE_KEYS.filter(
      (k) => !SECRET_KEYS.has(k) && !SETTINGS_KEYS_WITH_OWN_AUDIT_ROW.has(k),
    );
    expect(copied.filter(namesCredential)).toEqual([]);
  });

  it("a failed insert is thrown to the writer (the value rolls back with it), never swallowed", async () => {
    const tx = { auditLog: { create: jest.fn().mockRejectedValue(new Error("insert failed")) } };
    await expect(write(tx, "invoice.defaultTerms", "a", "b")).rejects.toThrow("insert failed");
  });
});
