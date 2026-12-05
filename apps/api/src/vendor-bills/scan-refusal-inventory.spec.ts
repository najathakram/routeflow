import * as fs from "fs";
import * as path from "path";

/**
 * W-1568 / R-525 M1: every refusal code the bill-scan route (POST /vendor-bills/scan-invoice) can send has a row in the
 * ONE shared table, `packages/types/scan-refusal-copy.ts` (SCAN_REFUSAL_KIND_BY_CODE), so no code falls through to the
 * bad-photo sentence on web or to raw server text on mobile. The codes are harvested from the route's guards and the
 * scan path's source, so a new refusal code there turns this red until it gets a row.
 */
const API = path.resolve(__dirname, "..");
const read = (rel: string) => fs.readFileSync(path.join(API, rel), "utf8");
const codesIn = (text: string) =>
  new Set([...text.matchAll(/API_ERROR_CODES\.([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]));
/** The body of class method `name` (two-space indent) up to the next class member. */
function methodBody(text: string, name: string): string {
  const m = new RegExp(`\\n {2}(?:(?:private|public|protected) )?(?:async )?${name}\\(`).exec(text);
  if (!m) throw new Error(`method ${name} not found`);
  const rest = text.slice(m.index + m[0].length);
  const end = rest.search(/\n {2}(?:(?:private|public|protected) )?(?:async )?[a-zA-Z_]+\(/);
  return end < 0 ? rest : rest.slice(0, end);
}
/** The method's codes, and those of every `this.x(...)` it calls in the same file (one level). */
function methodCodes(text: string, name: string): Set<string> {
  const body = methodBody(text, name);
  const out = codesIn(body);
  for (const callee of new Set([...body.matchAll(/this\.([a-zA-Z_]+)\(/g)].map((m) => m[1]))) {
    try {
      for (const c of codesIn(methodBody(text, callee))) out.add(c);
    } catch {
      // a callee on another service (this.prisma.x(...)) is not a method of this file
    }
  }
  return out;
}

/** Codes a source on the scan path can send that never reach this route, each with why. */
const NOT_ON_THIS_ROUTE: Record<string, string> = {
  SELLER_UNAVAILABLE: "tenant-status guard, CUSTOMER-role JWT only; the scan route is OPERATOR",
  PERMISSIONS_VERSION_CONFLICT: "the permissions editor's write conflict, not a guard refusal",
  TENANT_CONTEXT_REQUIRED:
    "an OPERATOR JWT always carries a business; only a platform session lacks one",
};

describe("bill-scan refusal inventory (W-1568, R-525 M1)", () => {
  const harvested = new Set<string>();
  for (const rel of [
    "billing/addon.guard.ts", // @RequireAddon("ocr")
    "billing/plan-gate.ts", // @RequirePlanFlag("flag.ap_bills") body
    "billing/plan-flag-denial.ts", // the plan-flag guard's denial
    "tenant/tenant-status.guard.ts", // global: READ_ONLY
    "auth/permissions/permission-errors.ts", // the permission guard's refusal
    "common/ai-key-failure.ts", // AI_KEY_INVALID / AI_UNAVAILABLE
  ])
    for (const c of codesIn(read(rel))) harvested.add(c);
  // R-532 LOW-2: the controller handler too, not only the service method it calls.
  for (const c of methodCodes(read("vendor-bills/vendor-bills.controller.ts"), "scanInvoice"))
    harvested.add(c);
  for (const c of methodCodes(read("vendor-bills/vendor-bills.service.ts"), "scanInvoice"))
    harvested.add(c);
  for (const c of methodCodes(read("platform-admin/platform-config.service.ts"), "prepareAiCall"))
    harvested.add(c);
  for (const c of Object.keys(NOT_ON_THIS_ROUTE)) harvested.delete(c);

  const shared = fs.readFileSync(
    path.resolve(API, "../../../packages/types/scan-refusal-copy.ts"),
    "utf8",
  );
  const table = /SCAN_REFUSAL_KIND_BY_CODE[^=]*=\s*\{([\s\S]*?)\n\}/.exec(shared)?.[1] ?? "";
  const rows = new Set([...table.matchAll(/^\s*([A-Z][A-Z0-9_]*):/gm)].map((m) => m[1]));

  it("the harvest is not vacuous: it finds the known gate, read-only, permission and AI codes", () => {
    for (const c of [
      "ADDON_GATE",
      "PLAN_GATE",
      "PLAN_GATE_UNAVAILABLE",
      "READ_ONLY",
      "PERMISSION_DENIED",
      "AI_SCAN_REJECTED",
      "AI_PARSE_FAILED",
      "AI_KEY_INVALID",
      "AI_UNAVAILABLE",
      "AI_MONTHLY_CAP_REACHED",
    ])
      expect(harvested).toContain(c);
  });

  it("every refusal code on the scan route has a row in the shared table", () => {
    expect([...harvested].filter((c) => !rows.has(c)).sort()).toEqual([]);
  });
});
