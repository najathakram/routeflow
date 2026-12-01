import { readFileSync } from "fs";
import { join } from "path";
import {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_PLAN_UPGRADE_MOBILE_BODY,
  SCAN_REFUSAL_COPY,
  SCAN_UNREADABLE_COPY,
  scanFailureMessage,
} from "../lib/scan-refusal-copy";

/**
 * W-1568: a bill scan the plan refuses (403 ADDON_GATE for the ocr add-on, or PLAN_GATE for the AP-bills flag) must
 * not read as a bad photo, and must not show the server's raw text. Mobile never sells a plan (App Store 3.1.1), so
 * its next step is the web dashboard, not Settings → Billing. Same classifier and sentences as web
 * (@routeflow/types/scan-refusal-copy).
 */
const http = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

describe("scanFailureMessage (mobile bill scan)", () => {
  it.each([
    ["ADDON_GATE", "the ocr add-on gate", SCAN_PLAN_LIMIT_MOBILE_BODY],
    ["PLAN_GATE", "the bills plan flag", SCAN_PLAN_UPGRADE_MOBILE_BODY],
  ])("a 403 %s (%s) is the plan-limit copy with the web-dashboard step", (code, _label, body) => {
    const msg = scanFailureMessage(
      http(403, { code, message: "Upgrade required: raw server text" }),
      true,
    );
    expect(msg).toBe(`${SCAN_PLAN_LIMIT_TITLE}. ${body}`);
    expect(msg).toMatch(/web dashboard/);
    expect(msg).not.toMatch(/clearer photo|raw server text|Settings → Billing/i);
  });

  // W-1568 r3 (R-532 MEDIUM-1): manual entry sits behind the same plan flag, permission, role and tenant-status guards
  // as the scan; only the ocr add-on gates the scan alone, so only ADDON_GATE promises the manual path.
  it.each([
    [http(403, { code: "ADDON_GATE" }), true],
    [http(403, { code: "PLAN_GATE", upgrade: { planKey: "GROWTH", addonSku: null } }), false],
    [http(403, { code: "PLAN_GATE", upgrade: { planKey: null, addonSku: null } }), false],
    [http(403, { code: "PLAN_GATE_UNAVAILABLE" }), false],
    [http(403, { code: "READ_ONLY" }), false],
    [http(403, { code: "PERMISSION_DENIED" }), false],
    [http(403, { message: "Forbidden" }), false],
    [http(422, { code: "AI_SCAN_REJECTED" }), false],
  ] as const)("%j promises the manual path: %s", (err, byHand) => {
    expect(scanFailureMessage(err, true).includes("You can still enter the bill by hand.")).toBe(
      byHand,
    );
  });

  it("an unreadable page is the shared photo copy, not the server's text", () => {
    expect(scanFailureMessage(http(422, { code: "AI_SCAN_REJECTED", message: "raw" }), true)).toBe(
      SCAN_UNREADABLE_COPY,
    );
  });

  // R-525 M1/L2/L3: mobile reads the same shared table as web.
  it.each([
    [http(403, { code: "READ_ONLY", message: "raw" }), "read-only"],
    [http(403, { code: "PLAN_GATE_UNAVAILABLE", message: "raw" }), "unavailable"],
    [http(403, { code: "PERMISSION_DENIED", message: "raw" }), "not-allowed"],
    [http(403, { message: "raw" }), "refused"],
    [
      http(403, { code: "PLAN_GATE", message: "raw", upgrade: { planKey: null, addonSku: null } }),
      "plan-denied",
    ],
  ] as const)("%j is the shared table's mobile line for %s", (err, kind) => {
    expect(scanFailureMessage(err, true)).toBe(SCAN_REFUSAL_COPY[kind].mobile);
    expect(scanFailureMessage(err, true)).not.toMatch(/raw|clearer photo/);
  });

  it("AI_PARSE_FAILED (422) is the shared unreadable copy, not the server's text (R-525 L3)", () => {
    expect(scanFailureMessage(http(422, { code: "AI_PARSE_FAILED", message: "raw" }), true)).toBe(
      SCAN_UNREADABLE_COPY,
    );
  });

  it("anything else keeps the server's message, and the fallback is the shared sentence (R-525 L3)", () => {
    expect(scanFailureMessage(http(500, { message: "Scan service busy" }), true)).toBe(
      "Scan service busy",
    );
    expect(scanFailureMessage(new Error("Network Error"), true)).toBe("Network Error");
    expect(scanFailureMessage(undefined, true)).toBe(SCAN_UNREADABLE_COPY);
    const lib = readFileSync(join(__dirname, "..", "lib", "scan-refusal-copy.ts"), "utf8");
    expect(lib).not.toMatch(/Could not read invoice/);
  });
});

describe("vendor-bill scan screen wiring (W-1568)", () => {
  const src = readFileSync(join(__dirname, "..", "app/(operator)/vendor-bills/scan.tsx"), "utf8");

  it("the scan error toast goes through scanFailureMessage, with the house admin check (W-1568 r4)", () => {
    expect(src).toMatch(
      /showToast\(\s*scanFailureMessage\(e, isAccountAdmin\(user\?\.role\)\)\s*\)/,
    );
  });

  it("the scan toast no longer reads the server's message itself (the bill-save toast is out of scope)", () => {
    // The scan fallback sentence now lives only in lib/scan-refusal-copy.ts.
    expect(src).not.toMatch(/Could not read invoice/);
  });
});

// W-1568 r4 (SA-C words; closes R-533 LOW): every refusal line pinned word for word, for an account admin and for
// anyone else. A reader who isn't an admin can't change the plan, so the plan rows ask them to ask one. "By hand" only
// ever sits on the add-on row: the plan flag (PLAN_GATE) gates manual entry too (R-532 MEDIUM-1).
describe("each mobile refusal line, word for word, admin and non-admin (R-533)", () => {
  const named = {
    planKey: "GROWTH",
    planMonthlyPrice: 99,
    addonSku: null,
    addonMonthlyPrice: null,
  };
  const PLAN = "Bill scanning isn't on your plan.";
  const BY_HAND = "You can still enter the bill by hand.";
  it.each([
    [
      "add-on, admin",
      http(403, { code: "ADDON_GATE" }),
      true,
      `${PLAN} Manage your plan on the web dashboard. ${BY_HAND}`,
    ],
    [
      "add-on, non-admin",
      http(403, { code: "ADDON_GATE" }),
      false,
      `${PLAN} Ask an admin to change your plan. ${BY_HAND}`,
    ],
    [
      "plan flag, admin",
      http(403, { code: "PLAN_GATE", upgrade: named }),
      true,
      `${PLAN} Manage your plan on the web dashboard.`,
    ],
    [
      "plan flag, non-admin",
      http(403, { code: "PLAN_GATE", upgrade: named }),
      false,
      `${PLAN} Ask an admin to change your plan.`,
    ],
    [
      "plan flag without an upgrade field, non-admin",
      http(403, { code: "PLAN_GATE" }),
      false,
      `${PLAN} Ask an admin to change your plan.`,
    ],
    [
      "override deny, non-admin",
      http(403, { code: "PLAN_GATE", upgrade: { planKey: null, addonSku: null } }),
      false,
      "Bill scanning is turned off for your business. Contact us if you need it.",
    ],
    [
      "unavailable, non-admin",
      http(403, { code: "PLAN_GATE_UNAVAILABLE" }),
      false,
      "Scanning isn't available right now. Try again in a moment.",
    ],
    [
      "no permission, admin",
      http(403, { code: "PERMISSION_DENIED" }),
      true,
      "You can't scan bills. Ask your business admin for access.",
    ],
    [
      "uncoded 403, non-admin",
      http(403, { message: "x" }),
      false,
      "You can't scan bills right now. Ask your business admin or contact support.",
    ],
    [
      "unreadable page, non-admin",
      http(422, { code: "AI_SCAN_REJECTED" }),
      false,
      "We couldn't read this page. Try a clearer photo.",
    ],
  ] as const)("%s", (_label, err, isAdmin, line) => {
    expect(scanFailureMessage(err, isAdmin)).toBe(line);
  });

  it("the plan-flag line never promises the manual path, for anyone", () => {
    for (const isAdmin of [true, false]) {
      for (const err of [
        http(403, { code: "PLAN_GATE", upgrade: named }),
        http(403, { code: "PLAN_GATE" }),
      ]) {
        expect(scanFailureMessage(err, isAdmin)).not.toMatch(/by hand/i);
      }
    }
  });
});
