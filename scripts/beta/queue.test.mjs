import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { touchesUi, shouldMark, carryDecision, pickNext, claimWon } from "./queue.mjs";

const Q = path.join(path.dirname(fileURLToPath(import.meta.url)), "queue.mjs");
const min = (m) => new Date(Date.UTC(2026, 11, 5, 12, 0) - m * 60000).toISOString();
const NOW = Date.UTC(2026, 11, 5, 12, 0);

test("5 carry rule follows UI_GLOBS", () => {
  assert.equal(carryDecision(["apps/api/src/x.ts"]), "carry");
  assert.equal(carryDecision(["apps/web/app/x/page.tsx"]), "rerun");
  assert.equal(touchesUi(["apps/web/lib/a.tsx"]), true);
  assert.equal(touchesUi(["apps/web/lib/a.ts"]), false);
  assert.equal(touchesUi(["packages/ui/src/b.ts", "x.css"]), true);
});
test("6 mark threshold", () => {
  const ui = ["apps/web/app/a/page.tsx"];
  assert.equal(shouldMark({ v: 1, ciGreen: true, files: ui }), false);
  assert.equal(shouldMark({ v: 2, ciGreen: true, files: ui }), true);
  assert.equal(shouldMark({ v: 2, ciGreen: false, files: ui }), false);
  assert.equal(shouldMark({ v: 2, ciGreen: true, files: ["apps/api/a.ts"] }), false);
});
test("7 host policy", () => {
  assert.equal(spawnSync("node", [Q, "next", "--host", "macbook"]).status, 2);
  assert.equal(spawnSync("node", [Q, "next", "--host", "nobody"]).status, 2);
  const prs = [{ number: 9, labelAt: min(10), labels: ["needs-beta"] }];
  assert.equal(pickNext("r2-a", prs, NOW), null);
  assert.equal(
    pickNext("r2-a", [{ number: 9, labelAt: min(31), labels: ["needs-beta"] }], NOW).number,
    9,
  );
  assert.equal(pickNext("mac-mini", prs, NOW).number, 9);
  assert.equal(
    pickNext(
      "mac-mini",
      [
        { number: 3, labelAt: min(5), labels: ["needs-beta"] },
        { number: 4, labelAt: min(50), labels: ["needs-beta"] },
      ],
      NOW,
    ).number,
    4,
  );
});
test("8 claim race: a held PR is skipped, a stale claim returns to the queue", () => {
  const held = [{ number: 9, labelAt: min(10), labels: ["beta-running:mac-mini"] }];
  assert.equal(pickNext("r2-a", held, NOW), null);
  const stale = [{ number: 9, labelAt: min(95), labels: ["beta-running:mac-mini"] }];
  assert.equal(pickNext("mac-mini", stale, NOW).number, 9);
  assert.equal(claimWon(["beta-running:r2-a", "beta-running:mac-mini"], "mac-mini"), false);
  assert.equal(claimWon(["beta-running:mac-mini"], "mac-mini"), true);
});
