import { OperatorPermissionGroup } from "@prisma/client";
/**
 * SA-138 §3.1 — POLICY_REGISTRY pins.
 *
 * P1a every `…resolve(<tenant>, "<key>"` literal in apps/api/src is a registry key; P1b every key
 * without `pilotPending` has ≥ 1 production call site; P1c each default validates against its own
 * schema; P1d keys are unique and `<area>.<name>`-shaped. P2a–P2c are the §1 "policy ≠ entitlement"
 * pins. P3 keeps `pilotPending` shrink-only.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import {
  CREDIT_LIMIT_MODE_VALUES as SHARED_CREDIT_LIMIT_MODE_VALUES,
  SETTINGS_REGISTRY,
} from "@routeflow/types";
import { FEATURE_REGISTRY } from "../billing/feature-registry";
import { FLAG_KEYS } from "../billing/plan-catalog.constants";
import {
  POLICY_PILOT_PENDING_ALLOWLIST,
  BUYER_BACKORDER_VISIBILITY_MODES,
  STAFF_ORDER_EMAIL_POLICY_MODES,
  BUYER_OVERSELL_MODES,
  CREDIT_LIMIT_MODE_VALUES,
  CREDIT_LIMIT_MODE_WRITABLE,
  POLICY_REGISTRY,
  policyJsonSchema,
  type PolicyEntry,
} from "./policy-registry";

const SRC_ROOT = path.resolve(__dirname, "..");
const ENTRIES = POLICY_REGISTRY as readonly PolicyEntry<unknown>[];
const KEYS = ENTRIES.map((e) => e.key);

/** The three phase-1 pilots — the CEILING of the pilotPending allow-list (P3). Never add here. */
const PHASE1_PILOTS = [
  "orders.driverAtDoorEdit",
  "credit.approvalThreshold",
  "invoicing.priceDisclosure",
];

function sourceFiles(filter: (rel: string) => boolean): string[] {
  return (fs.readdirSync(SRC_ROOT, { recursive: true }) as string[])
    .map(String)
    .filter((f) => f.endsWith(".ts") && filter(f))
    .map((f) => path.join(SRC_ROOT, f));
}

const isSpec = (f: string) => /\.spec\.ts$/.test(f);

/**
 * key -> production files that resolve it. A call site is a `policy`/`policies`/`policyService`
 * receiver calling `.resolve(<tenant expr>, "<key>"` (or `.get(` — reserved for a future alias).
 */
function callSites(): Map<string, string[]> {
  const re =
    /\b(?:policy|policies|policyService)\s*\.\s*(?:resolve|get)\s*(?:<[^>]*>)?\(\s*[^,()]+,\s*["'`]([^"'`]+)["'`]/g;
  const sites = new Map<string, string[]>();
  for (const file of sourceFiles((f) => !isSpec(f))) {
    const text = fs.readFileSync(file, "utf8");
    for (const m of text.matchAll(re)) {
      const list = sites.get(m[1]) ?? [];
      list.push(path.relative(SRC_ROOT, file));
      sites.set(m[1], list);
    }
  }
  return sites;
}

/** Keys with no API-side resolve, each with its reason. */
const P1B_EXEMPT = new Set([
  // display-only; read by the web through effectiveForClient, never resolved by the API (W-2207)
  "pricing.costDisplay",
]);

describe("POLICY_REGISTRY pins (SA-138 §3.1)", () => {
  const sites = callSites();

  it("P1a: every policy key literal resolved in apps/api/src is a registry key", () => {
    const unknown = [...sites.keys()].filter((k) => !KEYS.includes(k));
    expect(unknown).toEqual([]);
  });

  it("P1a (self-test): the call-site scanner recognises the resolve shape it pins", () => {
    const re =
      /\b(?:policy|policies|policyService)\s*\.\s*(?:resolve|get)\s*(?:<[^>]*>)?\(\s*[^,()]+,\s*["'`]([^"'`]+)["'`]/g;
    const sample = `await this.policies.resolve(tenantId, "credit.approvalThreshold", { customerId })`;
    expect([...sample.matchAll(re)].map((m) => m[1])).toEqual(["credit.approvalThreshold"]);
  });

  it("P1b: every key without pilotPending has at least one production call site", () => {
    const stale = ENTRIES.filter((e) => !e.pilotPending && !P1B_EXEMPT.has(e.key))
      .map((e) => e.key)
      .filter((k) => (sites.get(k)?.length ?? 0) === 0);
    expect(stale).toEqual([]);
  });

  it("P1c: each default validates against its own schema", () => {
    const bad = ENTRIES.filter((e) => !e.schema.safeParse(e.default).success).map((e) => e.key);
    expect(bad).toEqual([]);
  });

  it("P1c: each schema renders to a JSON-schema for the admin UI", () => {
    for (const e of ENTRIES) expect(typeof policyJsonSchema(e)).toBe("object");
  });

  it("P1d: keys are unique and `<area>.<name>`-shaped, with the prefix equal to `area`", () => {
    expect(new Set(KEYS).size).toBe(KEYS.length);
    const malformed = ENTRIES.filter(
      (e) => !/^[a-z]+\.[a-zA-Z][a-zA-Z0-9]*$/.test(e.key) || e.key.split(".")[0] !== e.area,
    ).map((e) => e.key);
    expect(malformed).toEqual([]);
  });

  it("P1d: every entry has a real `added` date, a description, and a non-empty scope list", () => {
    const bad = ENTRIES.filter(
      (e) =>
        !/^\d{4}-\d{2}-\d{2}$/.test(e.added) ||
        Number.isNaN(Date.parse(`${e.added}T00:00:00Z`)) ||
        e.description.trim().length === 0 ||
        e.scopes.length === 0 ||
        new Set(e.scopes).size !== e.scopes.length ||
        e.scopes.some((s) => !["TENANT", "CATEGORY", "CUSTOMER"].includes(s)),
    ).map((e) => e.key);
    expect(bad).toEqual([]);
  });

  it("P2a: no key lives in the entitlement namespace — no `flag.` prefix, no FEATURE_REGISTRY or plan-flag key", () => {
    const featureKeys = new Set<string>([...FEATURE_REGISTRY.map((f) => f.key), ...FLAG_KEYS]);
    expect(KEYS.filter((k) => k.startsWith("flag."))).toEqual([]);
    expect(KEYS.filter((k) => featureKeys.has(k))).toEqual([]);
  });

  it("P2b: no entry is a boolean capability switch, and none carries a per-key failMode", () => {
    const boolish = ENTRIES.filter(
      (e) =>
        typeof e.default === "boolean" ||
        e.schema.safeParse(true).success ||
        e.schema.safeParse(false).success,
    ).map((e) => e.key);
    expect(boolish).toEqual([]);
    // §2: one failure rule (default = today), so no entry may declare its own.
    expect(ENTRIES.filter((e) => Object.hasOwn(e, "failMode")).map((e) => e.key)).toEqual([]);
    expect(ENTRIES.every((e) => ["enum", "money", "set"].includes(e.kind))).toBe(true);
  });

  it("P2d: the credit approval band is server-only — never carried to clients through `modes`", () => {
    const credit = ENTRIES.find((e) => e.key === "credit.approvalThreshold");
    expect(credit?.clientVisible).toBe(false);
  });

  it("P2c: PolicyService / the policy registry is never imported by a *.guard.ts", () => {
    const offenders = sourceFiles((f) => f.endsWith(".guard.ts"))
      .filter((file) => {
        const text = fs.readFileSync(file, "utf8");
        return /policy\/policy(\.service|-registry)|\bPolicyService\b/.test(text);
      })
      .map((f) => path.relative(SRC_ROOT, f));
    expect(offenders).toEqual([]);
  });

  it("P3: pilotPending is shrink-only — every flagged key is allow-listed, the list never grows past the phase-1 pilots, and every listed key is still flagged", () => {
    const flagged = ENTRIES.filter((e) => e.pilotPending).map((e) => e.key);
    expect(flagged.filter((k) => !POLICY_PILOT_PENDING_ALLOWLIST.includes(k))).toEqual([]);
    expect(POLICY_PILOT_PENDING_ALLOWLIST.filter((k) => !PHASE1_PILOTS.includes(k))).toEqual([]);
    expect(POLICY_PILOT_PENDING_ALLOWLIST.filter((k) => !flagged.includes(k))).toEqual([]);
  });
});

describe("settings registry coverage (W-1962 W1a)", () => {
  it("every policy key has a settings row", () => {
    const rows = new Set(SETTINGS_REGISTRY.filter((r) => r.home === "policy").map((r) => r.key));
    expect(KEYS.filter((k) => !rows.has(k))).toEqual([]);
  });
});

describe("operator access group (SA-976 §8, spec T3.6)", () => {
  it("every key names a permission group or ADMIN, and the keys map as ruled", () => {
    const valid = new Set<string>([...Object.values(OperatorPermissionGroup), "ADMIN"]);
    for (const e of POLICY_REGISTRY) expect([e.key, valid.has(e.group)]).toEqual([e.key, true]);
    expect(Object.fromEntries(POLICY_REGISTRY.map((e) => [e.key, e.group]))).toEqual({
      "orders.driverAtDoorEdit": "DISPATCH",
      "credit.approvalThreshold": "ADMIN",
      "credit.limitMode": "ADMIN",
      "invoicing.priceDisclosure": "FINANCE",
      "orders.buyerOversell": "ORDERS",
      "orders.buyerBackorderVisibility": "ORDERS",
      "orders.packingSlipAllPaths": "ORDERS",
      "orders.packingSlipNotes": "ORDERS",
      "notifications.staffOrderEmail": "ADMIN",
      "invoicing.paymentMethods": "FINANCE",
      "invoicing.defaultPaymentMethod": "FINANCE",
      "invoicing.issuedEditBy": "ADMIN",
      "invoicing.followUpDailyBatch": "FINANCE",
      "invoicing.dueAlertOffsets": "FINANCE",
      "invoicing.statementGrouping": "FINANCE",
      "pricing.costDisplay": "ADMIN",
    });
  });
});

describe("orders.buyerBackorderVisibility (OOS PR2)", () => {
  const e = ENTRIES.find((x) => x.key === "orders.buyerBackorderVisibility");

  it('is registered as an internal enum defaulting to "show" (today\'s truthful behaviour)', () => {
    expect(e).toBeDefined();
    expect(e?.area).toBe("orders");
    expect(e?.kind).toBe("enum");
    expect(e?.default).toBe("show");
    expect(BUYER_BACKORDER_VISIBILITY_MODES).toEqual(["show", "hide"]);
  });

  it("allows the TENANT scope only (a CUSTOMER or CATEGORY write is refused)", () => {
    expect([...(e?.scopes ?? [])]).toEqual(["TENANT"]);
  });

  it("is server-side only: clientVisible is false so it never reaches `modes`", () => {
    expect(e?.clientVisible).toBe(false);
  });

  it("accepts show/hide and rejects everything else", () => {
    for (const ok of ["show", "hide"]) expect(e?.schema.safeParse(ok).success).toBe(true);
    for (const bad of ["Show", "HIDE", "yes", "on", null, 1, true, undefined, ""])
      expect(e?.schema.safeParse(bad).success).toBe(false);
  });

  it("is not pilotPending (the buyer catalog reads it)", () => {
    expect(e?.pilotPending).toBeUndefined();
    expect(POLICY_PILOT_PENDING_ALLOWLIST).not.toContain("orders.buyerBackorderVisibility");
  });
});

describe("orders.buyerOversell (WS9)", () => {
  const e = ENTRIES.find((x) => x.key === "orders.buyerOversell");

  it("is registered as an internal enum defaulting to today's hard block", () => {
    expect(e).toBeDefined();
    expect(e?.area).toBe("orders");
    expect(e?.kind).toBe("enum");
    expect(e?.default).toBe("off");
    expect(e?.added).toBe("2026-09-30");
    expect(BUYER_OVERSELL_MODES).toEqual(["off", "backorder"]);
  });

  it("allows exactly the TENANT and CUSTOMER scopes (a CATEGORY write is refused)", () => {
    expect([...(e?.scopes ?? [])].sort()).toEqual(["CUSTOMER", "TENANT"]);
  });

  it("is server-side only: clientVisible is false so it never reaches `modes`", () => {
    expect(e?.clientVisible).toBe(false);
  });

  it("accepts off/backorder and rejects everything else", () => {
    for (const ok of ["off", "backorder"]) expect(e?.schema.safeParse(ok).success).toBe(true);
    for (const bad of ["yes", "allow", "BACKORDER", "Off", null, 1, true, undefined, ""])
      expect(e?.schema.safeParse(bad).success).toBe(false);
  });

  it("is NOT pilotPending: PolicyOversellReader is its production call site (P1b), and the shrink-only allow-list never grew", () => {
    expect(e?.pilotPending).toBeUndefined();
    expect(POLICY_PILOT_PENDING_ALLOWLIST).not.toContain("orders.buyerOversell");
  });
});

describe("notifications.staffOrderEmail (SA-1063)", () => {
  const e = ENTRIES.find((x) => x.key === "notifications.staffOrderEmail");

  it("is registered as an internal enum defaulting to dark (today: record, never send)", () => {
    expect(e).toBeDefined();
    expect(e?.area).toBe("notifications");
    expect(e?.kind).toBe("enum");
    expect(e?.default).toBe("dark");
    expect(STAFF_ORDER_EMAIL_POLICY_MODES).toEqual(["off", "dark", "on"]);
  });

  it("allows the TENANT scope only and never reaches a buyer client", () => {
    expect([...(e?.scopes ?? [])]).toEqual(["TENANT"]);
    expect(e?.clientVisible).toBe(false);
  });

  it("accepts off, dark and on, and rejects everything else", () => {
    for (const ok of STAFF_ORDER_EMAIL_POLICY_MODES)
      expect(e?.schema.safeParse(ok).success).toBe(true);
    for (const bad of ["On", "true", "enabled", null, 1, true, undefined, ""])
      expect(e?.schema.safeParse(bad).success).toBe(false);
  });
});

describe("W-1474 R3: invoicing.paymentMethods and invoicing.defaultPaymentMethod", () => {
  const methods = ENTRIES.find((x) => x.key === "invoicing.paymentMethods");
  const dflt = ENTRIES.find((x) => x.key === "invoicing.defaultPaymentMethod");
  const SIX = ["CASH", "CHECK", "ZELLE", "ACH", "CREDIT_CARD", "OTHER"];

  it("invoicing.paymentMethods is a non-empty unique set of the six, default all six, OTHER always present", () => {
    expect(methods).toMatchObject({ area: "invoicing", kind: "set", group: "FINANCE" });
    expect(methods?.default).toEqual(SIX);
    expect([...(methods?.scopes ?? [])]).toEqual(["TENANT"]);
    expect(methods?.pilotPending).toBeUndefined();
    const ok = (v: unknown) => methods?.schema.safeParse(v).success;
    expect(ok(SIX)).toBe(true);
    expect(ok(["OTHER"])).toBe(true);
    expect(ok(["CASH", "OTHER"])).toBe(true);
    expect(ok([])).toBe(false);
    expect(ok(["CASH"])).toBe(false); // Other is always on
    expect(ok(["CASH", "CASH", "OTHER"])).toBe(false);
    expect(ok(["CREDIT_NOTE", "OTHER"])).toBe(false);
    expect(ok(["cash", "OTHER"])).toBe(false);
  });

  it("invoicing.defaultPaymentMethod is one of the six or none, default none (every form as today)", () => {
    expect(dflt).toMatchObject({
      area: "invoicing",
      kind: "enum",
      group: "FINANCE",
      default: "none",
    });
    expect([...(dflt?.scopes ?? [])]).toEqual(["TENANT"]);
    for (const v of [...SIX, "none"]) expect(dflt?.schema.safeParse(v).success).toBe(true);
    for (const v of ["ADVANCE", "CREDIT_NOTE", "cash", "", null, true])
      expect(dflt?.schema.safeParse(v).success).toBe(false);
  });

  it("both keys stay client-visible (a list of method names) and both have a production reader", () => {
    expect(methods?.clientVisible).toBeUndefined();
    expect(dflt?.clientVisible).toBeUndefined();
  });
});

describe("invoicing.followUpDailyBatch (W-1490 PR-A1)", () => {
  const e = ENTRIES.find((x) => x.key === "invoicing.followUpDailyBatch");

  it("accepts 5/10/20/50 and defaults to 10", () => {
    expect(e?.kind).toBe("enum");
    expect(e?.default).toBe(10);
    for (const ok of [5, 10, 20, 50]) expect(e?.schema.safeParse(ok).success).toBe(true);
    for (const bad of [0, 7, 100, "10", null]) expect(e?.schema.safeParse(bad).success).toBe(false);
  });

  it("is the TENANT office rule: one scope, never shown to a buyer or driver client", () => {
    expect([...(e?.scopes ?? [])]).toEqual(["TENANT"]);
    expect(e?.clientVisible).toBe(false);
  });
});

describe("credit.limitMode (W-1963 C1a)", () => {
  const e = ENTRIES.find((x) => x.key === "credit.limitMode");

  it("credit.limitMode exists with default null", () => {
    expect(e).toBeDefined();
    expect(e).toMatchObject({
      area: "credit",
      kind: "enum",
      group: "ADMIN",
      editableBy: "platform",
      default: null,
    });
    // Unset is null, never "off": every failed read resolves to the default, and the default is today.
    expect(e?.schema.safeParse(e?.default).success).toBe(true);
    for (const v of ["off", "watch", "block", null])
      expect(e?.schema.safeParse(v).success).toBe(true);
    for (const v of ["dark", "true", "", "Block", true, 0])
      expect(e?.schema.safeParse(v).success).toBe(false);
    expect([...(e?.scopes ?? [])]).toEqual(["TENANT"]);
  });

  it("credit.limitMode is not client visible", () => {
    expect(e?.clientVisible).toBe(false);
  });

  it("the value list is the shared one (the API keeps a literal copy: it cannot import @routeflow/types at runtime)", () => {
    expect([...CREDIT_LIMIT_MODE_VALUES]).toEqual([...SHARED_CREDIT_LIMIT_MODE_VALUES]);
    expect([...CREDIT_LIMIT_MODE_VALUES]).toEqual(["off", "watch", "block"]);
    // block is not writable until C4 closes every unjudged path.
    expect([...CREDIT_LIMIT_MODE_WRITABLE]).toEqual(["off", "watch"]);
  });
});

describe("pricing.costDisplay (W-2207 PR 4a)", () => {
  const e = ENTRIES.find((x) => x.key === "pricing.costDisplay");

  it("is an admin enum standard|off|hidden|shown, default standard (no choice made, W-3689), TENANT scope only", () => {
    expect(e).toMatchObject({
      area: "pricing",
      kind: "enum",
      group: "ADMIN",
      editableBy: "tenant",
      default: "standard",
    });
    expect([...(e?.scopes ?? [])]).toEqual(["TENANT"]);
    for (const ok of ["standard", "off", "hidden", "shown"])
      expect(e?.schema.safeParse(ok).success).toBe(true);
    for (const bad of ["visible", "", true, null, 1])
      expect(e?.schema.safeParse(bad).success).toBe(false);
  });

  it("an invalid stored value does not validate, so a read falls back to the default", () => {
    expect(e?.schema.safeParse(true).success).toBe(false);
    expect(e?.default).toBe("standard");
  });
});
