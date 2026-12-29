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
import { SECRET_KEYS } from "./secret-keys";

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

  it("an unlisted key and a secret key record the key only (a secret as { key } -> { key, changed }, #4697)", async () => {
    for (const [key, before, after, snap] of [
      ["qa.unlisted", "qa-old-value", "qa-new-value", { before: null, after: null }],
      [
        "email.smtpPassword",
        "old-secret",
        "new-secret",
        {
          before: { key: "email.smtpPassword" },
          after: { key: "email.smtpPassword", changed: true },
        },
      ],
      [
        "zoho.refreshToken",
        null,
        "qa-refresh-token",
        {
          before: { key: "zoho.refreshToken" },
          after: { key: "zoho.refreshToken", changed: true },
        },
      ],
    ] as const) {
      const { tx, create } = fakeTx();
      await write(tx, key, before, after);
      const meta = create.mock.calls[0][0].data.meta;
      expect(meta).toMatchObject(snap);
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

  it("R-565: every row passes #4697's real scanner (a secret, an unlisted, a credential-named and a value key)", async () => {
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
      // writeAuditEvent scans the exact stored meta and throws on a credential: a resolved write passed it
      await expect(write(tx, key, before, after)).resolves.toBeUndefined();
      expect([key, create.mock.calls.length]).toEqual([key, 1]);
    }
  });

  it("R-565: every key whose values are copied passes the real scanner with its values", async () => {
    const copied = SETTINGS_AUDIT_VALUE_KEYS.filter(
      (k) => !SECRET_KEYS.has(k) && !SETTINGS_KEYS_WITH_OWN_AUDIT_ROW.has(k),
    );
    expect(copied.length).toBeGreaterThan(0);
    for (const row of copied) {
      const wildcard = row.endsWith(".*");
      const key = wildcard ? `${row.slice(0, -1)}qa-item` : row;
      const [a, b] =
        key === "remittance.config"
          ? ['{"bankName":"QA A"}', '{"bankName":"QA B"}']
          : ["qa-a", "qa-b"];
      const { tx, create } = fakeTx();
      await expect(write(tx, key, a, b)).resolves.toBeUndefined();
      const extra = create.mock.calls[0][0].data.meta.extra;
      if (wildcard) expect(extra).toEqual({ key: row, item: "qa-item", values: true });
      else if (key === "remittance.config")
        expect(extra).toEqual({ key, values: true, changed: ["bankName"] });
      else expect(extra).toEqual({ key, values: true });
    }
  });

  it("W-2719: a change to the product lines records what was added and taken off, not the whole list twice", async () => {
    const of = (name: string, ...products: string[]) => ({ name, products });
    const before = [of("Acme Kit", "Mint", "Lime"), of("Acme Pod", "Fig")];
    const after = [of("Acme Kit", "Lime", "Kiwi"), of("Acme Pod", "Fig"), of("Acme Bar", "Mint")];
    const { tx, create } = fakeTx();
    await write(tx, "invoice.productLines", JSON.stringify(before), JSON.stringify(after));
    await write(tx, "invoice.productLines", null, JSON.stringify(before));
    const [change, first] = create.mock.calls.map((c) => c[0].data.meta);
    expect(JSON.parse(change.before.value)).toEqual([of("Acme Kit", "Mint")]);
    expect(JSON.parse(change.after.value)).toEqual([
      of("Acme Kit", "Kiwi"),
      of("Acme Bar", "Mint"),
    ]);
    expect([first.before, JSON.parse(first.after.value)]).toEqual([null, before]);
  });

  it("R-597 F1: a margin category an admin names with a credential word saves (key is the registry row, the name is item)", async () => {
    for (const category of ["Game Tokens", "Secret Menu", "password reset kits"]) {
      const key = `margin.floor.category.${category}`;
      const { tx, create } = fakeTx();
      // the real scanner (#4697) refuses a { key: <credential name>, ... } that carries anything else
      await expect(write(tx, key, "0.1", "0.2")).resolves.toBeUndefined();
      expect(create.mock.calls[0][0].data).toMatchObject({
        entityId: key, // the row still names the exact setting
        meta: {
          before: { value: "0.1" },
          after: { value: "0.2" },
          extra: { key: "margin.floor.category.*", item: category, values: true },
        },
      });
    }
  });

  it("R-597 F3: a secret key's save always writes its key-only row, even when the caller cannot compare values", async () => {
    const { tx, create } = fakeTx();
    await write(tx, "email.smtpPassword", null, "qa-new");
    await auditSettingChange(tx, {
      tenantId: "t-1",
      key: "zoho.clientSecret",
      before: "qa-same", // a same-value re-save of a secret is still recorded (no compare for secrets)
      after: "qa-same",
      secret: true,
      actor,
    });
    expect(create.mock.calls.map((c) => c[0].data.meta.extra)).toEqual([
      { key: "email.smtpPassword" },
      { key: "zoho.clientSecret" },
    ]);
  });

  it("R-597 F6: remittance bank account and routing numbers are kept to their last 4, the changed fields named", async () => {
    const before = {
      bankName: "QA Bank",
      accountNumber: "000123456789",
      routingNumber: "021000021",
    };
    const after = { ...before, accountNumber: "000987654321", notes: "pay by the 5th" };
    const { tx, create } = fakeTx();
    await write(tx, "remittance.config", JSON.stringify(before), JSON.stringify(after));
    const meta = create.mock.calls[0][0].data.meta;
    expect(JSON.parse(meta.before.value)).toEqual({
      bankName: "QA Bank",
      accountNumber: "••••6789",
      routingNumber: "••••0021",
    });
    expect(JSON.parse(meta.after.value)).toEqual({
      bankName: "QA Bank",
      accountNumber: "••••4321",
      routingNumber: "••••0021",
      notes: "pay by the 5th",
    });
    expect(meta.extra).toEqual({
      key: "remittance.config",
      values: true,
      changed: ["accountNumber", "notes"],
    });
    for (const full of ["000123456789", "000987654321", "021000021"])
      expect(JSON.stringify(meta)).not.toContain(full);
  });

  it("R-597 F6: a remittance change whose numbers share their last 4 still names the field; an unreadable blob copies nothing", async () => {
    const { tx, create } = fakeTx();
    await write(
      tx,
      "remittance.config",
      '{"accountNumber":"111100001234"}',
      '{"accountNumber":"999900001234"}',
    );
    expect(create.mock.calls[0][0].data.meta.extra).toEqual({
      key: "remittance.config",
      values: true,
      changed: ["accountNumber"],
    });
    const bad = fakeTx();
    await write(bad.tx, "remittance.config", "not json 000123456789", '{"bankName":"QA"}');
    const meta = bad.create.mock.calls[0][0].data.meta;
    expect(meta).toMatchObject({ before: null, after: null, extra: { key: "remittance.config" } });
    expect(JSON.stringify(meta)).not.toContain("000123456789");
  });

  it("a failed insert is thrown to the writer (the value rolls back with it), never swallowed", async () => {
    const tx = { auditLog: { create: jest.fn().mockRejectedValue(new Error("insert failed")) } };
    await expect(write(tx, "invoice.defaultTerms", "a", "b")).rejects.toThrow("insert failed");
  });
});
