import { readFileSync } from "fs";
import { join } from "path";
import {
  SCAN_PLAN_LIMIT_MOBILE_BODY,
  SCAN_PLAN_LIMIT_TITLE,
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
    ["ADDON_GATE", "the ocr add-on gate"],
    ["PLAN_GATE", "the bills plan flag"],
  ])("a 403 %s (%s) is the plan-limit copy with the web-dashboard step", (code) => {
    const msg = scanFailureMessage(
      http(403, { code, message: "Upgrade required: raw server text" }),
    );
    expect(msg).toBe(`${SCAN_PLAN_LIMIT_TITLE}. ${SCAN_PLAN_LIMIT_MOBILE_BODY}`);
    expect(msg).toMatch(/web dashboard/);
    expect(msg).not.toMatch(/clearer photo|raw server text|Settings → Billing/i);
  });

  it("an unreadable page is the shared photo copy, not the server's text", () => {
    expect(scanFailureMessage(http(422, { code: "AI_SCAN_REJECTED", message: "raw" }))).toBe(
      SCAN_UNREADABLE_COPY,
    );
  });

  it("anything else keeps today's behaviour: the server's message, else the photo fallback", () => {
    expect(scanFailureMessage(http(500, { message: "Scan service busy" }))).toBe(
      "Scan service busy",
    );
    expect(scanFailureMessage(new Error("Network Error"))).toBe("Network Error");
    expect(scanFailureMessage(undefined)).toBe("Could not read invoice. Try a clearer photo.");
  });
});

describe("vendor-bill scan screen wiring (W-1568)", () => {
  const src = readFileSync(join(__dirname, "..", "app/(operator)/vendor-bills/scan.tsx"), "utf8");

  it("the scan error toast goes through scanFailureMessage", () => {
    expect(src).toMatch(/showToast\(\s*scanFailureMessage\(e\)\s*\)/);
  });

  it("the scan toast no longer reads the server's message itself (the bill-save toast is out of scope)", () => {
    // The scan fallback sentence now lives only in lib/scan-refusal-copy.ts.
    expect(src).not.toMatch(/Could not read invoice/);
  });
});
