import { scanFailureCopy } from "./scan-failure-copy";
import { SCAN_FAILED_COPY } from "./reason-copy";
import { SCAN_LOCK_BODY, SCAN_LOCK_TITLE } from "./scan-po-lock";
import {
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_PLAN_LIMIT_WEB_BODY,
  SCAN_REFUSAL_COPY,
  SCAN_UNREADABLE_COPY,
  scanRefusalKind,
} from "@routeflow/types/scan-refusal-copy";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";

const http = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

describe("scanFailureCopy (SA-1102 A-4 M1-1)", () => {
  it("a monthly-cap refusal is a pause with the server's date, never 'clearer photo'", () => {
    const err = http(403, { code: "AI_MONTHLY_CAP_REACHED", resetsAt: "2026-12-01T00:00:00.000Z" });
    const c = scanFailureCopy(err, false);
    expect(c.title).toBe("Scanning is paused");
    expect(c.description).toBe(
      "AI scans are paused until December 1. You can still enter the bill by hand.",
    );
    expect(c.rowError).toBe(c.description);
    expect(JSON.stringify(c)).not.toMatch(/clearer photo/i);
  });

  it("a cap refusal without a date still reads as a pause", () => {
    const c = scanFailureCopy(http(403, { code: "AI_MONTHLY_CAP_REACHED" }), false);
    expect(c.description).toBe(
      "AI scans are paused until the 1st of next month. You can still enter the bill by hand.",
    );
  });

  it("a closed plan gate wins over everything", () => {
    const err = http(403, { code: "AI_MONTHLY_CAP_REACHED", resetsAt: "2026-12-01T00:00:00.000Z" });
    expect(scanFailureCopy(err, true)).toEqual({
      title: SCAN_LOCK_TITLE,
      description: SCAN_LOCK_BODY,
      rowError: SCAN_LOCK_BODY,
    });
  });

  // F-1102-T: only a business's OWN refused key is the business's to fix (AI_KEY_INVALID); it is "refused", not "not
  // configured", and the words come from the code, never from sniffing the server's message.
  it("a refused business key reads as 'refused' with the Settings pointer", () => {
    const c = scanFailureCopy(http(400, { code: "AI_KEY_INVALID", message: "x" }), false);
    expect(c).toEqual({
      title: "Your Claude key was refused",
      description: "Update or remove it in Settings → AI & Integrations.",
      rowError: "Your Claude key was refused. Update or remove it in Settings → AI & Integrations.",
    });
    expect(JSON.stringify(c)).not.toMatch(/not configured/i);
  });

  it("no key behind the scan (AI_UNAVAILABLE) reads as not available, never a key to configure", () => {
    const c = scanFailureCopy(http(503, { code: "AI_UNAVAILABLE", message: "x" }), false);
    expect(c).toEqual({
      title: "Scanning isn't available right now",
      description: "Please try again later. You can still enter the bill by hand.",
      rowError: "Scanning isn't available right now. You can still enter the bill by hand.",
    });
    expect(JSON.stringify(c)).not.toMatch(/key|Settings/i);
  });

  it("the words 'api key' or 'anthropic' in a server message no longer change the copy", () => {
    const c = scanFailureCopy(http(500, { message: "Anthropic API key not configured" }), false);
    expect(c.title).toBe("Failed to scan invoice");
    expect(JSON.stringify(c)).not.toMatch(/not configured/i);
  });

  it("anything else is the closed retry copy, never the server's text", () => {
    const c = scanFailureCopy(http(500, { message: "boom: internal detail" }), false);
    expect(c).toEqual({
      title: "Failed to scan invoice",
      description: SCAN_FAILED_COPY,
      rowError: SCAN_FAILED_COPY,
    });
    expect(JSON.stringify(c)).not.toMatch(/boom/);
  });

  // W-1568: a bill scan refused by the plan (the ocr add-on gate or the AP-bills plan flag) is a plan limit, never a
  // bad photo. The upgrade line points at Settings → Billing on web.
  it.each([
    ["the ocr add-on gate", { code: "ADDON_GATE", message: "x" }],
    ["the bills plan flag", { code: "PLAN_GATE", message: "x" }],
  ])("a bill-scan 403 from %s reads as a plan limit with the web upgrade step", (_label, body) => {
    const c = scanFailureCopy(http(403, body), false);
    expect(c).toEqual({
      title: SCAN_PLAN_LIMIT_TITLE,
      description: SCAN_PLAN_LIMIT_WEB_BODY,
      rowError: SCAN_PLAN_LIMIT_WEB_BODY,
    });
    expect(c.description).toMatch(/Settings → Billing/);
    expect(JSON.stringify(c)).not.toMatch(/clearer photo/i);
  });

  it("a PO-intent plan lock still shows the purchase-order lock copy", () => {
    expect(scanFailureCopy(http(403, { code: "PLAN_GATE" }), true).title).toBe(SCAN_LOCK_TITLE);
  });

  // R-525 M1 (class, not instance): every refusal the bill-scan route can send has its own row in the ONE shared table,
  // and none of them falls through to the bad-photo sentence.
  it.each([
    ["READ_ONLY (an expired trial)", http(403, { code: "READ_ONLY", message: "x" }), "read-only"],
    [
      "PLAN_GATE_UNAVAILABLE (retryable)",
      http(403, { code: "PLAN_GATE_UNAVAILABLE" }),
      "unavailable",
    ],
    [
      "PERMISSION_DENIED (a role without the permission)",
      http(403, { code: "PERMISSION_DENIED" }),
      "not-allowed",
    ],
    [
      "a 403 with no code (a suspended workspace)",
      http(403, { message: "Tenant account is suspended." }),
      "refused",
    ],
  ] as const)(
    "%s reads as its own copy from the shared table, never the photo",
    (_l, err, kind) => {
      const row = SCAN_REFUSAL_COPY[kind];
      expect(scanFailureCopy(err, false)).toEqual({
        title: row.title,
        description: row.web,
        rowError: row.web,
      });
      expect(JSON.stringify(scanFailureCopy(err, false))).not.toMatch(/clearer photo|suspended\./i);
    },
  );

  it("READ_ONLY uses the shared read-only sentence", () => {
    expect(scanFailureCopy(http(403, { code: "READ_ONLY" }), false).description).toBe(
      READ_ONLY_SENTENCE,
    );
  });

  // R-525 L2: an admin override DENY is a PLAN_GATE with every upgrade field null. It is not a plan problem, so no
  // upgrade sentence; a PLAN_GATE that names an upgrade target stays the plan limit.
  it("an override-denied PLAN_GATE (no upgrade target) gets no upgrade sentence", () => {
    const upgrade = {
      planKey: null,
      planMonthlyPrice: null,
      addonSku: null,
      addonMonthlyPrice: null,
    };
    const c = scanFailureCopy(http(403, { code: "PLAN_GATE", upgrade }), false);
    expect(c.title).toBe(SCAN_REFUSAL_COPY["plan-denied"].title);
    expect(JSON.stringify(c)).not.toMatch(/upgrade|Settings → Billing|clearer photo/i);
    expect(c.description).toMatch(/enter the bill by hand/);
    const named = { ...upgrade, planKey: "GROWTH" };
    expect(scanFailureCopy(http(403, { code: "PLAN_GATE", upgrade: named }), false).title).toBe(
      SCAN_PLAN_LIMIT_TITLE,
    );
  });

  it("AI_PARSE_FAILED (422) is the unreadable-page copy, not the server's text", () => {
    const c = scanFailureCopy(http(422, { code: "AI_PARSE_FAILED", message: "raw parse" }), false);
    expect(c.description).toBe(SCAN_UNREADABLE_COPY);
    expect(JSON.stringify(c)).not.toMatch(/raw parse/);
  });

  it("only the unreadable row talks about the photo", () => {
    for (const [kind, row] of Object.entries(SCAN_REFUSAL_COPY)) {
      for (const text of [row.title, row.web, row.mobile]) expect(text.trim()).not.toBe("");
      if (kind !== "unreadable") expect(JSON.stringify(row)).not.toMatch(/photo/i);
    }
  });

  it("a 403 without a gate code (a role denial) is not a plan limit", () => {
    expect(scanFailureCopy(http(403, { message: "Forbidden" }), false).title).not.toBe(
      SCAN_PLAN_LIMIT_TITLE,
    );
  });

  it("an unreadable page keeps the photo copy, from the one shared sentence", () => {
    expect(SCAN_FAILED_COPY).toBe(SCAN_UNREADABLE_COPY);
    const c = scanFailureCopy(http(422, { code: "AI_SCAN_REJECTED", message: "x" }), false);
    expect(c.description).toBe(SCAN_UNREADABLE_COPY);
  });
});

describe("scanRefusalKind (W-1568, shared by web and mobile)", () => {
  it.each([
    [http(403, { code: "ADDON_GATE" }), "plan-limit"],
    [http(403, { code: "PLAN_GATE" }), "plan-limit"],
    [http(422, { code: "AI_SCAN_REJECTED" }), "unreadable"],
    [http(400, { code: "AI_SCAN_REJECTED" }), "unreadable"],
    [http(422, { code: "AI_PARSE_FAILED" }), "unreadable"],
    [http(403, { code: "READ_ONLY" }), "read-only"],
    [http(403, { code: "PLAN_GATE_UNAVAILABLE" }), "unavailable"],
    [http(403, { code: "PERMISSION_DENIED" }), "not-allowed"],
    [http(403, { code: "PLAN_GATE", upgrade: { planKey: null, addonSku: null } }), "plan-denied"],
    [http(403, { message: "Forbidden" }), "refused"],
    [http(403, { code: "AI_MONTHLY_CAP_REACHED" }), "ai"],
    [http(403, { code: "toString" }), "refused"],
    [http(500, { message: "boom" }), "other"],
    [http(200, { code: "PLAN_GATE" }), "other"],
    [new Error("Network Error"), "other"],
    [null, "other"],
  ])("%j -> %s", (err, kind) => {
    expect(scanRefusalKind(err)).toBe(kind);
  });
});
