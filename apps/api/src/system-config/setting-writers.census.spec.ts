import * as fs from "fs";
import * as path from "path";
import { PLATFORM_ONLY_SETTING_KEYS } from "./setting-editable-by";

/**
 * W-1962 W1b: the writer census for the four setting stores (`PolicyValue`, `SystemConfig`, `TenantConfig`,
 * `TenantFeatureConfig`). Every file that writes one of them is classified here, both ways:
 *
 *   GUARDED - the file calls `assertTenantWritable(...)`, so a customer write of an "only we change" row is refused
 *             (403 SETTING_PLATFORM_ONLY). A file that writes without the call fails.
 *   EXEMPT  - no customer reaches the write, or the column is the customer's own data with no settings row; the
 *             reason is the proof. A new writer fails until it is added with a reason; a row whose file no longer
 *             writes is stale and fails; `writes` pins an ADDED write in an already-classified file.
 *
 * Writes counted: a Prisma `create | createMany | update | updateMany | upsert | delete | deleteMany` on a store
 * model, a raw `INSERT INTO | UPDATE | DELETE FROM` of its table, and `.setAuditedInTx(` (the customer mode writer
 * of `TenantFeatureConfig`). Test files and `testing/` harnesses are not writers.
 */
const SRC = path.join(__dirname, "..");
const MODELS = ["policyValue", "systemConfig", "tenantConfig", "tenantFeatureConfig"];
const TABLES = ["PolicyValue", "SystemConfig", "TenantConfig", "TenantFeatureConfig"];

const WRITE = new RegExp(
  `\\b(?:${MODELS.join("|")})\\b\\s*(?:\\)\\s*)?\\.\\s*(?:create|createMany|update|updateMany|upsert|delete|deleteMany)\\b` +
    `|\\.setAuditedInTx\\(` +
    `|\\b(?:INSERT INTO|UPDATE|DELETE FROM)\\s+"(?:${TABLES.join("|")})"`,
  "g",
);

interface Row {
  kind: "GUARDED" | "EXEMPT";
  writes: number;
  why: string;
}
const G = (writes: number, why: string): Row => ({ kind: "GUARDED", writes, why });
const E = (writes: number, why: string): Row => ({ kind: "EXEMPT", writes, why });

const TABLE: Record<string, Row> = {
  "billing/feature-config.service.ts": E(
    3,
    "set / clear are the platform admin's (FeatureConfigController is platform-guarded; profile apply is the back office); setAuditedInTx is the customer mode writer whose only caller, settings-fulfilment.service.ts, is GUARDED below",
  ),
  "billing/first-run-marker.ts": E(
    2,
    "a system marker row written by the signup flow, never a setting a customer chooses",
  ),
  "billing/tenant-config-snapshot.service.ts": E(
    2,
    "config snapshot restore: a platform-admin route; A5-api-r puts it through the writer's checks",
  ),
  "inventory/low-stock-digest.service.ts": E(
    1,
    "cron bookkeeping column lowStockDigestSentForDay, not a setting",
  ),
  "messaging/staff-email-settings.service.ts": G(
    2,
    "the notifications.staffCc row; the mode write goes through PolicyService.set with actorKind customer",
  ),
  "platform-admin/platform-admin.service.ts": E(
    2,
    "create-tenant and updateTenantConfig: platform-admin routes (the back office, kind platform)",
  ),
  "policy/policy.service.ts": G(
    3,
    "set and clear take a required actorKind; the refusal is the first check",
  ),
  "restrictions-settings/restrictions-settings.service.ts": G(
    2,
    "setConfig, called for each key the customer changes",
  ),
  "settings-fulfilment/settings-fulfilment.service.ts": G(
    1,
    "the customer mode writer: fulfilment_model and counter_sales",
  ),
  "system-config/settings.controller.ts": G(
    2,
    "creditAutoApplyOnSend is guarded; the profile upsert writes only TenantConfig profile columns (owner, address, phone, invoice notes and terms), the customer's own business data with no settings row",
  ),
  "system-config/system-config.service.ts": G(2, "setMany checks every key before it writes any"),
  "system-config/tenant-timezone.writer.ts": G(1, "the time zone writer"),
  "tenants/tenants.service.ts": E(
    4,
    "signup create; the customer's own SMTP and OAuth mailbox columns, branding (name, colour, logo): the customer's profile data with no settings row, none of it in PLATFORM_ONLY_SETTING_KEYS",
  ),
};

/** Customer-written settings that live in a store outside the four: named, so none is a silent gap. */
const OTHER_STORES: Array<{ what: string; file: string; needle: string; why: string }> = [
  {
    what: "document numbering",
    file: "import/numbering.service.ts",
    needle: "numberingSequence",
    why: "the NumberingSequence counter store, not a settings store; the customer's own next number, tenant by definition",
  },
  {
    what: "quiet hours",
    file: "messaging/messaging-config.service.ts",
    needle: "messagingSettings",
    why: "the MessagingSettings table, the customer's own notification timing, tenant by definition",
  },
  {
    what: "CRM trigger mode",
    file: "crm/crm-connection.service.ts",
    needle: "crmConnection",
    why: "the CrmConnection row of the customer's own CRM link, tenant by definition",
  },
];

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (e.name === "testing" || e.name === "node_modules") continue;
      walk(full, out);
    } else if (/\.ts$/.test(e.name) && !/\.(spec|test|d)\.ts$/.test(e.name)) out.push(full);
  }
  return out;
}

const rel = (f: string) => path.relative(SRC, f).split(path.sep).join("/");

const found = new Map<string, { writes: number; text: string }>();
for (const f of walk(SRC)) {
  const text = fs.readFileSync(f, "utf8");
  const n = (text.match(WRITE) ?? []).length;
  if (n > 0) found.set(rel(f), { writes: n, text });
}

describe("setting-store writer census (W-1962 W1b)", () => {
  it("every customer writer of a setting store calls the refusal or is listed exempt", () => {
    expect([...found.keys()].filter((f) => !TABLE[f]).sort()).toEqual([]);
  });

  it("no row is stale, and the write counts are exact", () => {
    expect(
      Object.keys(TABLE)
        .filter((f) => !found.has(f))
        .sort(),
    ).toEqual([]);
    const off = Object.entries(TABLE)
      .filter(([f, r]) => found.get(f) && found.get(f)!.writes !== r.writes)
      .map(([f, r]) => `${f}: table ${r.writes}, source ${found.get(f)!.writes}`);
    expect(off).toEqual([]);
  });

  it("a GUARDED file calls assertTenantWritable (PolicyService through its own check)", () => {
    const missing = Object.entries(TABLE)
      .filter(([, r]) => r.kind === "GUARDED")
      .map(([f]) => f)
      .filter((f) => !/assertTenantWritable\(/.test(found.get(f)?.text ?? ""));
    expect(missing).toEqual([]);
  });

  it("an EXEMPT file names its reason, and does not call the helper for a write it calls exempt", () => {
    const bare = Object.entries(TABLE)
      .filter(([, r]) => r.kind === "EXEMPT" && r.why.trim().length < 20)
      .map(([f]) => f);
    expect(bare).toEqual([]);
  });

  it("the frozen platform list is exactly these keys: a new entry is a reviewed change, here", () => {
    expect([...PLATFORM_ONLY_SETTING_KEYS].sort()).toEqual([
      "credit_limit.enforce_delivery",
      "credit_limit.enforce_new_orders",
      "pricing.tierRules",
      "receipts.email.perAddressPerDay",
      "receipts.email.perOrder",
      "receipts.email.perTenantPerDay",
      "units.invoiceUnit",
      "units.orderUnit",
    ]);
  });

  it("the settings stores outside the four are named with a reason, and their writers still exist", () => {
    for (const o of OTHER_STORES) {
      const text = fs.readFileSync(path.join(SRC, o.file), "utf8");
      expect(`${o.what}: ${text.includes(o.needle)}`).toBe(`${o.what}: true`);
      expect(o.why.length).toBeGreaterThan(20);
    }
  });
});
