import assert from "node:assert/strict";
import test from "node:test";
import { checkCheckout, main as install, plan } from "./install-scheduler.mjs";

const win = {
  platform: "win32",
  node: "C:/n/node.exe",
  checkout: "C:/ClaudeCode/wt/fleet-master",
  launcherSource: "// launcher",
  home: "C:/h",
};
const mac = {
  ...win,
  platform: "darwin",
  node: "/n/node",
  checkout: "/r/co&x",
  home: "/Users/x",
  uid: 502,
};

test("windows plan: launcher copy + hidden .vbs running it with the checkout; one schtasks entry", () => {
  const p = plan(win);
  assert.equal(p.commands.length, 1);
  const c = p.commands[0].argv;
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
  assert.equal(p.files[0].path, "C:\\h\\.routeflow\\fleet\\launcher.mjs");
  assert.equal(p.files[0].content, "// launcher");
  assert.match(
    p.files[1].content,
    /""C:\/n\/node\.exe"" ""C:\\h\\\.routeflow\\fleet\\launcher\.mjs"" ""C:\/ClaudeCode\/wt\/fleet-master""", 0, True/,
  );
});
test("windows --remove: deletes the task, the .vbs and the launcher copy", () => {
  const p = plan({ ...win, remove: true });
  assert.deepEqual(p.commands[0].argv, ["schtasks", "/Delete", "/TN", "RouteFlowFleetJobs", "/F"]);
  assert.equal(p.deletes.length, 2);
  assert.ok(p.deletes.some((f) => f.endsWith("run-jobs-hidden.vbs")));
  assert.ok(p.deletes.some((f) => f.endsWith("launcher.mjs")));
});
test("mac plan: bootout (error ignored) then bootstrap; plist runs the launcher; values XML-escaped", () => {
  const p = plan(mac);
  assert.deepEqual(p.commands[0], {
    argv: ["launchctl", "bootout", "gui/502/io.routeflow.fleet-jobs"],
    ignoreError: true,
  });
  assert.deepEqual(p.commands[1].argv, ["launchctl", "bootstrap", "gui/502", p.files[1].path]);
  const x = p.files[1].content;
  assert.match(x, /<integer>300<\/integer>/);
  assert.match(
    x,
    /<string>\/Users\/x\/\.routeflow\/fleet\/launcher\.mjs<\/string><string>\/r\/co&amp;x<\/string>/,
  );
  assert.doesNotMatch(x, /co&x/);
});
test("mac --remove: bootout and delete the plist and launcher", () => {
  const p = plan({ ...mac, remove: true });
  assert.equal(p.commands.length, 1);
  assert.ok(p.deletes.some((f) => f.endsWith("io.routeflow.fleet-jobs.plist")));
});
test("other platforms are refused", () => {
  assert.throws(() => plan({ ...win, platform: "linux" }), /unsupported/);
});

const git = (branch) => (args) =>
  args.includes("--abbrev-ref") ? `${branch}\n` : "f".repeat(40) + "\n";
test("checkCheckout: required, must hold jobs.mjs, must be on master", () => {
  assert.match(
    checkCheckout(undefined, { exists: () => true, git: git("master") }).why,
    /--checkout <path> is required/,
  );
  assert.match(
    checkCheckout("C:/x", { exists: () => false, git: git("master") }).why,
    /no scripts\/fleet\/jobs\.mjs/,
  );
  assert.match(
    checkCheckout("C:/x", { exists: () => true, git: git("chore/x") }).why,
    /on chore\/x, not master/,
  );
  assert.deepEqual(checkCheckout("C:/x", { exists: () => true, git: git("master") }), {
    ok: true,
    head: "f".repeat(40),
  });
});
function deps(extra = {}) {
  const calls = [];
  const out = [];
  return {
    calls,
    out,
    d: {
      platform: "win32",
      home: "C:/h",
      launcherSource: "// l",
      exists: () => true,
      git: git("master"),
      run: (c) => calls.push(["run", ...c]),
      write: (f) => calls.push(["write", f]),
      remove: (f) => calls.push(["delete", f]),
      log: { log: (s) => out.push(s), error: (s) => out.push(s) },
      ...extra,
    },
  };
}
test("--apply without --checkout, or on a non-master checkout, refuses and changes nothing", () => {
  const a = deps();
  assert.equal(install(["--apply"], a.d), 2);
  assert.equal(a.calls.length, 0);
  assert.match(a.out.join("\n"), /--checkout <path> is required/);
  const b = deps({ git: git("feat/x") });
  assert.equal(install(["--apply", "--checkout", "C:/co"], b.d), 2);
  assert.equal(b.calls.length, 0);
});
test("dry run changes nothing; --apply --checkout writes launcher + vbs and creates one task, printing path and head", () => {
  const a = deps();
  install(["--checkout", "C:/co"], a.d);
  assert.equal(a.calls.length, 0);
  const b = deps();
  assert.equal(install(["--apply", "--checkout", "C:/co"], b.d), 0);
  assert.deepEqual(
    b.calls.map((c) => c[0]),
    ["write", "write", "run"],
  );
  assert.match(b.out.join("\n"), new RegExp(`checkout C:/co on master @ ${"f".repeat(40)}`));
});
test("--remove --apply deletes files and ignores a missing task", () => {
  const a = deps({
    run: () => {
      throw new Error("task not found");
    },
  });
  assert.equal(install(["--remove", "--apply"], a.d), 0);
  assert.equal(a.calls.filter((c) => c[0] === "delete").length, 2);
});
