// node --test .claude/hooks/routines-register.spec.mjs
// Items 1 and 2: every register row has a real enforcer that actually runs (a hook command under the row's
// declared event, or a workflow with an automatic trigger); rows with mode none or off are printed (the owner's list).
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./lib/rf.mjs";

const read = (p) => JSON.parse(readFileSync(join(REPO_ROOT, p), "utf8"));
const register = read(".claude/routines/register.json").routines;
const modes = read(".claude/routines/modes.json");
const settings = read(".claude/settings.json");
const KINDS = ["hook", "script", "git-hook", "ci", "job", "none"];
const MODES = ["enforce", "warn", "record", "none"];
const EVENTS = Object.keys(settings.hooks ?? {});

/** Effective mode: a modeKey row reads modes.json (warn, enforce or off; anything else = warn, as lib/rf.mjs does). */
const modeOfRow = (r, m = modes) =>
  r.modeKey ? (["enforce", "off"].includes(m[r.modeKey]) ? m[r.modeKey] : "warn") : r.mode;

/** Every command string registered under one hook event. */
const commandsFor = (event, s = settings) =>
  (s.hooks?.[event] ?? []).flatMap((row) => (row.hooks ?? []).map((h) => String(h.command ?? "")));

/** The trigger names under a workflow's top-level `on:` block (block form or one-line list form). */
function workflowTriggers(text) {
  const lines = text.split(/\r?\n/);
  const i = lines.findIndex((l) => /^(on|"on"|'on'):/.test(l));
  if (i < 0) return [];
  const inline = lines[i].replace(/^[^:]+:\s*/, "").trim();
  if (inline)
    return inline
      .replace(/[[\]]/g, "")
      .split(",")
      .map((x) => x.trim())
      .filter(Boolean);
  const out = [];
  for (const l of lines.slice(i + 1)) {
    if (/^\S/.test(l)) break;
    const m = l.match(/^ {2}([A-Za-z_]+):/);
    if (m) out.push(m[1]);
  }
  return out;
}

test("every row is well formed and its enforcer exists", () => {
  const ids = new Set();
  for (const r of register) {
    assert.ok(!ids.has(r.id), `duplicate id ${r.id}`);
    ids.add(r.id);
    assert.ok(KINDS.includes(r.kind), `${r.id}: kind ${r.kind}`);
    if (!r.modeKey) assert.ok(MODES.includes(r.mode), `${r.id}: mode ${r.mode}`);
    assert.equal(
      r.kind === "none",
      modeOfRow(r) === "none",
      `${r.id}: kind none and mode none go together`,
    );
    if (["hook", "script", "git-hook", "ci"].includes(r.kind))
      assert.ok(
        existsSync(join(REPO_ROOT, r.ref)),
        `${r.id}: enforcer file ${r.ref} does not exist`,
      );
    if (r.kind === "job") assert.ok(r.ref, `${r.id}: job needs an id`);
  }
});

test("every hook or settings-registered row runs: its ref is in a command under its declared event", () => {
  for (const r of register) {
    if (r.kind !== "hook" && !r.settingsRegistered) continue;
    assert.ok(
      EVENTS.includes(r.event),
      `${r.id}: event ${r.event} is not a settings.json hook event`,
    );
    assert.ok(
      commandsFor(r.event).some((c) => c.includes(r.ref)),
      `${r.id}: ${r.ref} is not run by any ${r.event} command in .claude/settings.json`,
    );
  }
});

test("an enforce ci row names a workflow with an automatic trigger, not only workflow_dispatch", () => {
  for (const r of register.filter((x) => x.kind === "ci" && modeOfRow(x) === "enforce")) {
    const t = workflowTriggers(readFileSync(join(REPO_ROOT, r.ref), "utf8"));
    assert.ok(t.length, `${r.id}: ${r.ref} has no on: triggers`);
    assert.ok(
      t.some((x) => x !== "workflow_dispatch"),
      `${r.id}: ${r.ref} only runs on workflow_dispatch, so it enforces nothing`,
    );
  }
});

test("workflowTriggers reads block and inline forms; post-deploy.yml reads as dispatch only", () => {
  assert.deepEqual(
    workflowTriggers("name: x\non:\n  workflow_dispatch:\n    inputs: {}\njobs:\n"),
    ["workflow_dispatch"],
  );
  assert.deepEqual(workflowTriggers("on: [push, pull_request]\n"), ["push", "pull_request"]);
  assert.deepEqual(
    workflowTriggers("on:\n  pull_request:\n    types: [opened]\n  deployment_status:\njobs:\n"),
    ["pull_request", "deployment_status"],
  );
  const pd = readFileSync(join(REPO_ROOT, ".github/workflows/post-deploy.yml"), "utf8");
  assert.deepEqual(workflowTriggers(pd), ["workflow_dispatch"]);
});

test("modeOfRow: off prints as off, unknown as warn", () => {
  const r = { modeKey: "k" };
  assert.equal(modeOfRow(r, { k: "off" }), "off");
  assert.equal(modeOfRow(r, { k: "enforce" }), "enforce");
  assert.equal(modeOfRow(r, { k: "bogus" }), "warn");
});

test("modes.json is the one switch: modeKey rows carry no mode of their own, every key has a row", () => {
  for (const r of register.filter((x) => x.modeKey)) {
    assert.equal(r.mode, undefined, `${r.id}: drop its mode field, modes.json decides`);
    assert.equal(r.kind, "hook", `${r.id}: only a hook reads modes.json`);
    assert.ok(
      ["warn", "enforce", "off"].includes(modes[r.modeKey]),
      `${r.id}: modes.json lacks ${r.modeKey}`,
    );
  }
  for (const k of Object.keys(modes))
    assert.ok(
      register.some((r) => r.modeKey === k),
      `modes.json key ${k} has no register row`,
    );
});

test("every hook file registered in settings.json exists", () => {
  for (const ev of EVENTS)
    for (const c of commandsFor(ev))
      for (const m of c.matchAll(/node (\.claude\/hooks\/[\w.-]+\.mjs)/g))
        assert.ok(existsSync(join(REPO_ROOT, m[1])), `${m[1]} is registered but missing`);
});

test("the owner's list: the register by mode", () => {
  console.log("ROUTINES REGISTER (id | routine | enforcer | mode):");
  for (const r of register)
    console.log(
      `  ${r.id} | ${r.routine} | ${r.ref || "-"} | ${modeOfRow(r)}${r.modeKey ? " (modes.json)" : ""}`,
    );
  const rec = register.filter((r) => modeOfRow(r) === "record");
  console.log(`ROUTINES THAT ONLY RECORD (${rec.length}):`);
  for (const r of rec) console.log(`  ${r.id}  ${r.routine}`);
  const none = register.filter((r) => ["none", "off"].includes(modeOfRow(r)));
  console.log(`ROUTINES WITH NO ENFORCER OR SWITCHED OFF (${none.length} of ${register.length}):`);
  for (const r of none)
    console.log(`  ${r.id}  ${r.routine} [${modeOfRow(r)}]${r.note ? ` (${r.note})` : ""}`);
  assert.ok(register.length > 0);
});
