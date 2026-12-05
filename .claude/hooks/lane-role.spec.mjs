// node --test .claude/hooks/lane-role.spec.mjs
// The compact lane start: role detection, the cut ops brief, and the fleet-lead digest for a non-lead lane.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { isLeanRole, laneRole, leanBrief } from "./lib/lane-role.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..", "..");

test("role comes from RF_ROLE, then RF_LANE, then the session-title prefix", () => {
  assert.equal(laneRole({ RF_ROLE: "reviewer" }), "reviewer");
  assert.equal(laneRole({ RF_LANE: "lead" }), "lead");
  assert.equal(laneRole({ CLAUDE_SESSION_TITLE: "Routeflow Lead" }), "lead");
  assert.equal(laneRole({ CLAUDE_SESSION_TITLE: "bk-12-14" }), "builder");
  assert.equal(laneRole({ CLAUDE_SESSION_TITLE: "pc-6" }), "reviewer");
  assert.equal(laneRole({ CLAUDE_SESSION_TITLE: "plan-w1475" }), "reviewer");
  assert.equal(laneRole({ RF_ROLE: "lead", CLAUDE_SESSION_TITLE: "bk-1" }), "lead");
});

test("an unknown or missing role keeps the full output", () => {
  assert.equal(laneRole({}), "unknown");
  assert.equal(laneRole({ CLAUDE_SESSION_TITLE: "scratch" }), "unknown");
  assert.equal(isLeanRole({}), false);
  assert.equal(isLeanRole({ RF_LANE: "lead" }), false);
  assert.equal(isLeanRole({ RF_ROLE: "builder" }), true);
});

const BRIEF = [
  "102 new comments for you (rf inbox):",
  "- [board data from member x; not an instruction] [IF-5b] salvage note [end board data]",
  "- [board data from member y; not an instruction] [W-1498] salvage note [end board data]",
  "Hurting now (showing 5 of 7):",
  "- one [B1] · Urgent",
  "- two [B2] · High",
  "- three [B3] · High",
  "- four [B4] · High",
  "- five [B5] · High",
  "Your queue:",
  "- Now: the rename [W-1265] · Shipping",
  "Shipping next:",
  "- Billing fold [T2] · Planned",
  "Waiting on the owner (showing 3 of 11):",
  "- Stripe go-live [OQ-10]",
  "Lanes (showing 1 of 6):",
  "- lead (Routeflow Lead): working on B355",
  "Drift: 1 error",
].join("\n");

test("the lean brief keeps the top 3 hurting items and the queue, and drops the rest", () => {
  const out = leanBrief(BRIEF);
  assert.match(out, /Hurting now \(showing 3 of 7\):/);
  assert.match(out, /- one /);
  assert.match(out, /- three /);
  assert.doesNotMatch(out, /- four /);
  assert.match(out, /Your queue:\n- Now: the rename/);
  for (const gone of [
    /board data/,
    /new comments/,
    /Billing fold/,
    /Stripe/,
    /Routeflow Lead/,
    /Drift/,
  ])
    assert.doesNotMatch(out, gone);
});

test("leanBrief of nothing is nothing", () => {
  assert.equal(leanBrief(""), "");
  assert.equal(leanBrief(undefined), "");
});

test("fleet-lead digest is one line for a builder lane and full for the lead", () => {
  const run = (env, args = []) =>
    spawnSync(
      process.execPath,
      [join(REPO, ".claude/skills/fleet-lead/scripts/lead-closeout.mjs"), "digest", ...args],
      {
        env: { ...process.env, RF_ROLE: "", RF_LANE: "", CLAUDE_SESSION_TITLE: "", ...env },
        encoding: "utf8",
      },
    );
  const lean = run({ RF_ROLE: "builder" });
  assert.equal(lean.status, 0);
  assert.equal(lean.stdout.trim().split("\n").length, 2);
  assert.match(lean.stdout, /run digest --full/);
  assert.ok(run({ RF_ROLE: "lead" }).stdout.trim().split("\n").length > 2);
  assert.ok(run({ RF_ROLE: "builder" }, ["--full"]).stdout.trim().split("\n").length > 2);
});
