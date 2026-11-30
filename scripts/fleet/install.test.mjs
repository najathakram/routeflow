import assert from "node:assert/strict";
import test from "node:test";
import { main as install, plan } from "./install-scheduler.mjs";

const win = { platform: "win32", node: "C:/n/node.exe", script: "C:/r/jobs.mjs", home: "C:/h" };

test("windows plan: one schtasks entry every 5 minutes through a hidden launcher", () => {
  const p = plan(win);
  assert.equal(p.commands.length, 1);
  const c = p.commands[0];
  assert.deepEqual(c.slice(0, 8), [
    "schtasks",
    "/Create",
    "/TN",
    "RouteFlowFleetJobs",
    "/SC",
    "MINUTE",
    "/MO",
    "5",
  ]);
  const tr = c[c.indexOf("/TR") + 1];
  assert.match(tr, /^wscript\.exe \/\/B \/\/Nologo ".*run-jobs-hidden\.vbs"$/);
  assert.ok(tr.length < 261);
  assert.equal(p.files.length, 1);
  assert.match(p.files[0].content, /""C:\/n\/node\.exe"" ""C:\/r\/jobs\.mjs"" run", 0, True/);
});
test("windows remove plan deletes the one entry", () => {
  assert.deepEqual(plan({ ...win, remove: true }).commands, [
    ["schtasks", "/Delete", "/TN", "RouteFlowFleetJobs", "/F"],
  ]);
});
test("mac plan: one launchd plist with a 300 second interval", () => {
  const p = plan({
    platform: "darwin",
    node: "/n/node",
    script: "/r/jobs.mjs",
    home: "/Users/x",
    uid: 502,
  });
  assert.equal(p.files.length, 1);
  assert.match(p.files[0].content, /<integer>300<\/integer>/);
  assert.match(p.files[0].content, /<string>\/r\/jobs\.mjs<\/string><string>run<\/string>/);
  assert.deepEqual(p.commands[0], ["launchctl", "bootstrap", "gui/502", p.files[0].path]);
});
test("other platforms are refused", () => {
  assert.throws(() => plan({ ...win, platform: "linux" }), /unsupported/);
});
test("without --apply nothing is run or written; with --apply one write and one command", () => {
  const calls = [];
  const deps = {
    platform: "win32",
    home: "C:/h",
    run: (c) => calls.push(c),
    write: (f) => calls.push(f),
    log: { log() {} },
  };
  install([], deps);
  assert.equal(calls.length, 0);
  install(["--apply"], deps);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /run-jobs-hidden\.vbs$/);
  assert.equal(calls[1][0], "schtasks");
});
