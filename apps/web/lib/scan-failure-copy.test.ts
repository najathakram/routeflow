import { readFileSync } from "fs";
import { join } from "path";
import { scanFailureCopy } from "./scan-failure-copy";
import { SCAN_FAILED_COPY } from "./reason-copy";
import { SCAN_LOCK_BODY, SCAN_LOCK_TITLE } from "./scan-po-lock";
import {
  SCAN_PLAN_LIMIT_TITLE,
  SCAN_PLAN_LIMIT_WEB_BODY,
  SCAN_PLAN_UPGRADE_WEB_BODY,
  SCAN_REFUSAL_COPY,
  SCAN_UNREADABLE_COPY,
  scanRefusalCopy,
  scanRefusalKind,
} from "@routeflow/types/scan-refusal-copy";
import { READ_ONLY_SENTENCE } from "@routeflow/types/read-only-copy";

const http = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

describe("scanFailureCopy (SA-1102 A-4 M1-1)", () => {
  it("a monthly-cap refusal is a pause with the server's date, never 'clearer photo'", () => {
    const err = http(403, { code: "AI_MONTHLY_CAP_REACHED", resetsAt: "2026-12-01T00:00:00.000Z" });
    const c = scanFailureCopy(err, false, true);
    expect(c.title).toBe("Scanning is paused");
    expect(c.description).toBe(
      "AI scans are paused until December 1. You can still enter the bill by hand.",
    );
    expect(c.rowError).toBe(c.description);
    expect(JSON.stringify(c)).not.toMatch(/clearer photo/i);
  });

  it("a cap refusal without a date still reads as a pause", () => {
    const c = scanFailureCopy(http(403, { code: "AI_MONTHLY_CAP_REACHED" }), false, true);
    expect(c.description).toBe(
      "AI scans are paused until the 1st of next month. You can still enter the bill by hand.",
    );
  });

  it("a closed plan gate wins over everything", () => {
    const err = http(403, { code: "AI_MONTHLY_CAP_REACHED", resetsAt: "2026-12-01T00:00:00.000Z" });
    expect(scanFailureCopy(err, true, true)).toEqual({
      title: SCAN_LOCK_TITLE,
      description: SCAN_LOCK_BODY,
      rowError: SCAN_LOCK_BODY,
    });
  });

  // F-1102-T: only a business's OWN refused key is the business's to fix (AI_KEY_INVALID); it is "refused", not "not
  // configured", and the words come from the code, never from sniffing the server's message.
  it("a refused business key reads as 'refused' with the Settings pointer", () => {
    const c = scanFailureCopy(http(400, { code: "AI_KEY_INVALID", message: "x" }), false, true);
    expect(c).toEqual({
      title: "Your Claude key was refused",
      description: "Update or remove it in Settings → AI & Integrations.",
      rowError: "Your Claude key was refused. Update or remove it in Settings → AI & Integrations.",
    });
    expect(JSON.stringify(c)).not.toMatch(/not configured/i);
  });

  it("no key behind the scan (AI_UNAVAILABLE) reads as not available, never a key to configure", () => {
    const c = scanFailureCopy(http(503, { code: "AI_UNAVAILABLE", message: "x" }), false, true);
    expect(c).toEqual({
      title: "Scanning isn't available right now",
      description: "Please try again later. You can still enter the bill by hand.",
      rowError: "Scanning isn't available right now. You can still enter the bill by hand.",
    });
    expect(JSON.stringify(c)).not.toMatch(/key|Settings/i);
  });

  it("the words 'api key' or 'anthropic' in a server message no longer change the copy", () => {
    const c = scanFailureCopy(
      http(500, { message: "Anthropic API key not configured" }),
      false,
      true,
    );
    expect(c.title).toBe("Couldn't read this bill");
    expect(JSON.stringify(c)).not.toMatch(/not configured/i);
  });

  it("anything else is the closed retry copy, never the server's text", () => {
    const c = scanFailureCopy(http(500, { message: "boom: internal detail" }), false, true);
    expect(c).toEqual({
      title: "Couldn't read this bill",
      description: SCAN_FAILED_COPY,
      rowError: SCAN_FAILED_COPY,
    });
    expect(JSON.stringify(c)).not.toMatch(/boom/);
  });

  // W-1568: a bill scan refused by the plan (the ocr add-on gate or the AP-bills plan flag) is a plan limit, never a
  // bad photo. The upgrade line points at Settings → Billing on web. Only the add-on (which gates the scan alone)
  // adds the manual path; the bills flag gates manual entry too (R-532 MEDIUM-1).
  it.each([
    ["the ocr add-on gate", { code: "ADDON_GATE", message: "x" }, SCAN_PLAN_LIMIT_WEB_BODY],
    ["the bills plan flag", { code: "PLAN_GATE", message: "x" }, SCAN_PLAN_UPGRADE_WEB_BODY],
  ])(
    "a bill-scan 403 from %s reads as a plan limit with the web upgrade step",
    (_label, body, description) => {
      const c = scanFailureCopy(http(403, body), false, true);
      expect(c).toEqual({ title: SCAN_PLAN_LIMIT_TITLE, description, rowError: description });
      expect(c.description).toMatch(/Settings → Billing/);
      expect(JSON.stringify(c)).not.toMatch(/clearer photo/i);
    },
  );

  it("a PO-intent plan lock still shows the purchase-order lock copy", () => {
    expect(scanFailureCopy(http(403, { code: "PLAN_GATE" }), true, true).title).toBe(
      SCAN_LOCK_TITLE,
    );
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
      expect(scanFailureCopy(err, false, true)).toEqual({
        title: row.title,
        description: row.web,
        rowError: row.web,
      });
      expect(JSON.stringify(scanFailureCopy(err, false, true))).not.toMatch(
        /clearer photo|suspended\./i,
      );
    },
  );

  it("READ_ONLY uses the shared read-only sentence", () => {
    expect(scanFailureCopy(http(403, { code: "READ_ONLY" }), false, true).description).toBe(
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
    const c = scanFailureCopy(http(403, { code: "PLAN_GATE", upgrade }), false, true);
    expect(c.title).toBe(SCAN_REFUSAL_COPY["plan-denied"].title);
    expect(JSON.stringify(c)).not.toMatch(/upgrade|Settings → Billing|clearer photo/i);
    expect(c.description).not.toMatch(/enter the bill by hand/); // R-532 MEDIUM-1: the flag gates manual entry too
    const named = { ...upgrade, planKey: "GROWTH" };
    expect(
      scanFailureCopy(http(403, { code: "PLAN_GATE", upgrade: named }), false, true).title,
    ).toBe(SCAN_PLAN_LIMIT_TITLE);
  });

  it("AI_PARSE_FAILED (422) is the unreadable-page copy, not the server's text", () => {
    const c = scanFailureCopy(
      http(422, { code: "AI_PARSE_FAILED", message: "raw parse" }),
      false,
      true,
    );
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
    expect(scanFailureCopy(http(403, { message: "Forbidden" }), false, true).title).not.toBe(
      SCAN_PLAN_LIMIT_TITLE,
    );
  });

  it("an unreadable page keeps the photo copy, from the one shared sentence", () => {
    expect(SCAN_FAILED_COPY).toBe(SCAN_UNREADABLE_COPY);
    const c = scanFailureCopy(http(422, { code: "AI_SCAN_REJECTED", message: "x" }), false, true);
    expect(c.description).toBe(SCAN_UNREADABLE_COPY);
  });
});

describe("scanRefusalKind (W-1568, shared by web and mobile)", () => {
  it.each([
    [http(403, { code: "ADDON_GATE" }), "plan-limit"],
    [http(403, { code: "PLAN_GATE" }), "plan-upgrade"],
    [
      http(403, { code: "PLAN_GATE", upgrade: { planKey: "GROWTH", addonSku: null } }),
      "plan-upgrade",
    ],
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

// W-1568 r3 (R-532 MEDIUM-1): "You can still enter the bill by hand." only where manual entry really stays open.
// Manual entry (POST /vendor-bills) sits behind the same AP-bills plan flag, FINANCE permission, role and tenant-status
// guards as the scan; only the ocr add-on (ADDON_GATE) gates the scan alone. The literal pins the wording itself.
const BY_HAND = "You can still enter the bill by hand.";

describe("the by-hand sentence appears only where manual entry stays open (R-532 MEDIUM-1)", () => {
  const named = {
    planKey: "GROWTH",
    planMonthlyPrice: 99,
    addonSku: null,
    addonMonthlyPrice: null,
  };
  it.each([
    ["ADDON_GATE: the ocr add-on gates the scan alone", http(403, { code: "ADDON_GATE" }), true],
    [
      "PLAN_GATE with an upgrade target: the bills flag gates manual entry too",
      http(403, { code: "PLAN_GATE", upgrade: named }),
      false,
    ],
    ["PLAN_GATE with no upgrade field", http(403, { code: "PLAN_GATE" }), false],
    [
      "PLAN_GATE override DENY (plan-denied)",
      http(403, { code: "PLAN_GATE", upgrade: { planKey: null, addonSku: null } }),
      false,
    ],
    ["PLAN_GATE_UNAVAILABLE (unavailable)", http(403, { code: "PLAN_GATE_UNAVAILABLE" }), false],
    ["READ_ONLY (read-only)", http(403, { code: "READ_ONLY" }), false],
    ["PERMISSION_DENIED (not-allowed)", http(403, { code: "PERMISSION_DENIED" }), false],
    ["an uncoded 403 (refused)", http(403, { message: "Forbidden" }), false],
    ["AI_SCAN_REJECTED (unreadable)", http(422, { code: "AI_SCAN_REJECTED" }), false],
  ] as const)("%s", (_label, err, byHand) => {
    const c = scanFailureCopy(err, false, true);
    expect(c.description.includes(BY_HAND)).toBe(byHand);
    expect(c.rowError.includes(BY_HAND)).toBe(byHand);
  });

  it("every row of the shared table is decided, on web and on mobile", () => {
    const byHand: Record<string, boolean> = {
      "plan-limit": true,
      "plan-upgrade": false,
      "plan-denied": false,
      unavailable: false,
      "read-only": false,
      "not-allowed": false,
      refused: false,
      unreadable: false,
    };
    expect(Object.keys(SCAN_REFUSAL_COPY).sort()).toEqual(Object.keys(byHand).sort());
    for (const [kind, row] of Object.entries(SCAN_REFUSAL_COPY)) {
      expect([kind, "web", row.web.includes(BY_HAND)]).toEqual([kind, "web", byHand[kind]]);
      expect([kind, "mobile", row.mobile.includes(BY_HAND)]).toEqual([
        kind,
        "mobile",
        byHand[kind],
      ]);
    }
  });
});

// W-1568 r4 (SA-C words; closes R-533 LOW): every refusal row pinned word for word, for an account admin and for
// anyone else. A reader who isn't an admin can't open Settings → Billing, so the plan rows ask them to ask an admin.
// "By hand" only ever sits on the add-on row: the plan flag (PLAN_GATE) gates manual entry too (R-532 MEDIUM-1).
describe("each web refusal row, word for word, admin and non-admin (R-533)", () => {
  const named = {
    planKey: "GROWTH",
    planMonthlyPrice: 99,
    addonSku: null,
    addonMonthlyPrice: null,
  };
  const PLAN = "Bill scanning isn't on your plan";
  const UPGRADE = "Upgrade in Settings → Billing to scan bills.";
  const ASK = "Ask an admin to change your plan.";
  const flag = http(403, { code: "PLAN_GATE", upgrade: named });
  const deny = http(403, { code: "PLAN_GATE", upgrade: { planKey: null, addonSku: null } });
  type Row = { label: string; err: unknown; title: string; body: string; staffBody?: string };
  const rows: Row[] = [
    {
      label: "add-on",
      err: http(403, { code: "ADDON_GATE" }),
      title: PLAN,
      body: `${UPGRADE} ${BY_HAND}`,
      staffBody: `${ASK} ${BY_HAND}`,
    },
    { label: "plan flag", err: flag, title: PLAN, body: UPGRADE, staffBody: ASK },
    {
      label: "plan flag without an upgrade field",
      err: http(403, { code: "PLAN_GATE" }),
      title: PLAN,
      body: UPGRADE,
      staffBody: ASK,
    },
    {
      label: "override deny",
      err: deny,
      title: "Bill scanning is turned off for your business",
      body: "Contact us if you need it.",
    },
    {
      label: "unavailable",
      err: http(403, { code: "PLAN_GATE_UNAVAILABLE" }),
      title: "Scanning isn't available right now",
      body: "Try again in a moment.",
    },
    {
      label: "read-only",
      err: http(403, { code: "READ_ONLY" }),
      title: "Your workspace is read-only",
      body: READ_ONLY_SENTENCE,
    },
    {
      label: "no permission",
      err: http(403, { code: "PERMISSION_DENIED" }),
      title: "You can't scan bills",
      body: "Ask your business admin for access.",
    },
    {
      label: "uncoded 403",
      err: http(403, { message: "x" }),
      title: "You can't scan bills right now",
      body: "Ask your business admin or contact support.",
    },
    {
      label: "unreadable page",
      err: http(422, { code: "AI_SCAN_REJECTED" }),
      title: "Couldn't read this bill",
      body: "We couldn't read this page. Try a clearer photo.",
    },
    {
      label: "any other failure",
      err: http(500, { message: "x" }),
      title: "Couldn't read this bill",
      body: "We couldn't read this page. Try a clearer photo.",
    },
  ];

  it.each(rows)("$label", ({ err, title, body, staffBody }) => {
    expect(scanFailureCopy(err, false, true)).toEqual({ title, description: body, rowError: body });
    const sb = staffBody ?? body;
    expect(scanFailureCopy(err, false, false)).toEqual({ title, description: sb, rowError: sb });
  });

  it("the plan-flag row never promises the manual path, for anyone, on web or mobile", () => {
    for (const isAdmin of [true, false]) {
      for (const err of [flag, http(403, { code: "PLAN_GATE" })]) {
        expect(JSON.stringify(scanFailureCopy(err, false, isAdmin))).not.toMatch(/by hand/i);
      }
      expect(JSON.stringify(scanRefusalCopy("plan-upgrade", isAdmin))).not.toMatch(/by hand/i);
    }
  });

  it("the scan modal decides admin with the house helper", () => {
    const src = readFileSync(join(__dirname, "..", "components", "ScanInvoiceModal.tsx"), "utf8");
    expect(src).toMatch(/scanFailureCopy\(err, planLocked, isAccountAdmin\(user\)\)/);
  });
});
