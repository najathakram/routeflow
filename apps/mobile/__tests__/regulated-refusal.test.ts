/**
 * B149 / B186 (SA-1418 R6): when completing a stop is refused with 400 REGULATED_POD_REQUIRED, the mobile payment screen
 * refetches the stop and sends the driver to the stop screen, which renders the Age & identity block from the refetched
 * payload; the photos and the signature already captured survive.
 *
 * The plan is pure (lib/regulated-refusal.ts) and tested for real. The screen composition (the catch branch in
 * payment.tsx, the block in index.tsx) cannot be imported by pure-logic tests (React Native / expo-router), so it is
 * pinned as source text, comment-stripped, in the style of b762-fallback-delivery-lines.pins.test.ts.
 */
import { readFileSync } from "fs";
import { join } from "path";
import { regulatedRefusalPlan } from "../lib/regulated-refusal";

const refusal = (
  reason?: string,
  code = "REGULATED_POD_REQUIRED",
  message = "raw server text",
) => ({
  response: { status: 400, data: { code, reason, message } },
});

describe("regulatedRefusalPlan (R6)", () => {
  it.each([
    [
      "AGE_CHECK_REQUIRED",
      "This stop needs an age check. Confirm it below, then complete the stop.",
    ],
    [
      "ID_CHECK_REQUIRED",
      "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
    ],
    [
      "ID_TYPE_REQUIRED",
      "This stop needs an ID check. Check the ID and choose its type below, then complete the stop.",
    ],
    ["SIGNATURE_REQUIRED", "This stop needs a signature. Get it below, then complete the stop."],
    [
      "SAFE_DROP_FORBIDDEN",
      "This delivery has to be handed to the customer. It can't be left at the door.",
    ],
  ])(
    "%s: says the SA-C line, refetches the run and the active run, goes to the stop screen",
    (reason, line) => {
      const plan = regulatedRefusalPlan(refusal(reason), "stop-1", "run-1");
      expect(plan).toEqual({
        line,
        invalidate: [
          ["route-runs", "run-1"],
          ["route-runs", "active"],
        ],
        stopPath: "/route/stop/stop-1",
      });
    },
  );

  it("never reads the server's own message", () => {
    const plan = regulatedRefusalPlan(refusal("AGE_CHECK_REQUIRED"), "s", "r");
    expect(plan?.line).not.toContain("raw server text");
  });

  it("with no run id it still refetches the active run", () => {
    expect(regulatedRefusalPlan(refusal("SIGNATURE_REQUIRED"), "s", undefined)?.invalidate).toEqual(
      [["route-runs", "active"]],
    );
  });

  it.each([
    ["a regulated refusal with no reason", refusal(undefined)],
    ["a regulated refusal with an unknown reason", refusal("SOMETHING_NEW")],
    ["another 400 code", refusal("AGE_CHECK_REQUIRED", "STOP_ALREADY_COMPLETED")],
    ["a lost answer", {}],
    ["null", null],
  ])("%s keeps the generic path (null)", (_l, e) => {
    expect(regulatedRefusalPlan(e, "s", "r")).toBeNull();
  });
});

const strip = (src: string) =>
  src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
const paymentSrc = strip(
  readFileSync(
    join(__dirname, "..", "app", "(driver)", "route", "stop", "[stopId]", "payment.tsx"),
    "utf8",
  ),
);
const stopSrc = strip(
  readFileSync(
    join(__dirname, "..", "app", "(driver)", "route", "stop", "[stopId]", "index.tsx"),
    "utf8",
  ),
);

describe("pin (R6): the payment screen's regulated-refusal branch", () => {
  const start = paymentSrc.indexOf("regulatedRefusalPlan(e, stopId, runId)");
  const branch = start < 0 ? "" : paymentSrc.slice(start, paymentSrc.indexOf("return;", start) + 7);

  it("exists, and sits before the generic refusal path", () => {
    expect(start).toBeGreaterThan(-1);
    expect(start).toBeLessThan(paymentSrc.indexOf("keepsStopCompletionKey(e)"));
  });

  it("releases the key, refetches, shows the line and goes to the stop screen", () => {
    expect(branch).toContain("releaseStopCompletionKey(stopId)");
    expect(branch).toContain("qc.invalidateQueries");
    expect(branch).toContain("showToast(regulatedPlan.line)");
    expect(branch).toContain("router.replace(regulatedPlan.stopPath");
  });

  it("keeps the captured photos and signature: the branch never clears or rewrites the POD store", () => {
    expect(branch).not.toMatch(/clearPod|setPhotos|setSignature|setRegulated|clearPlan/);
  });
});

describe("pin (R6): the stop screen renders the Age & identity block from the stop payload", () => {
  it("shows the block when the payload says age or ID is required, keyed on the payload and not on local state", () => {
    expect(stopSrc).toContain("stop.ageCheckRequired || stop.identityCheckRequired");
    expect(stopSrc).toContain("Age & identity");
  });
});
