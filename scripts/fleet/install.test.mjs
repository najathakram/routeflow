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

const F = "f".repeat(40);
const E = "e".repeat(40);
/** Fake git: branch, HEAD, origin/master; records every call; a failing fetch on request. */
const git = (branch, head = F, master = F, o = {}) => {
  const fn = (args) => {
    fn.calls.push(args.slice(2).join(" "));
    if (args.includes("--abbrev-ref")) return `${branch}\n`;
    if (args.includes("fetch")) {
      if (o.fetchFails) throw new Error("could not read from remote");
      return "";
    }
    if (args.includes("origin/master")) return `${master}\n`;
    return `${head}\n`;
  };
  fn.calls = [];
  return fn;
};
test("checkCheckout: required, must hold jobs.mjs", () => {
  assert.match(
    checkCheckout(undefined, { exists: () => true, git: git("fleet/runner") }).why,
    /--checkout <path> is required/,
  );
  assert.match(
    checkCheckout("C:/x", { exists: () => false, git: git("fleet/runner") }).why,
    /no scripts\/fleet\/jobs\.mjs/,
  );
});
test("checkCheckout: master (the lead's checkout) and other branches are refused, naming fleet/runner", () => {
  for (const b of ["master", "chore/x"]) {
    const why = checkCheckout("C:/x", { exists: () => true, git: git(b) }).why;
    assert.match(why, new RegExp(`is on ${b.replace("/", "\\/")}; .*fleet\\/runner`));
    assert.match(why, /git worktree add -b fleet\/runner .* origin\/master/);
  }
});
test("checkCheckout: fleet/runner or detached at origin/master after a fetch is accepted", () => {
  for (const b of ["fleet/runner", "HEAD"]) {
    const g = git(b);
    assert.deepEqual(checkCheckout("C:/x", { exists: () => true, git: g }), {
      ok: true,
      head: F,
      branch: b,
    });
    const fetchAt = g.calls.indexOf("fetch origin");
    assert.ok(fetchAt >= 0 && fetchAt < g.calls.indexOf("rev-parse origin/master"), g.calls);
  }
});
test("checkCheckout: HEAD behind origin/master, or a failed fetch, is refused", () => {
  const behind = checkCheckout("C:/x", { exists: () => true, git: git("fleet/runner", E, F) });
  assert.equal(behind.ok, false);
  assert.match(behind.why, /HEAD eeeeeeeeee is not origin\/master ffffffffff/);
  const detached = checkCheckout("C:/x", { exists: () => true, git: git("HEAD", E, F) });
  assert.equal(detached.ok, false);
  const nofetch = checkCheckout("C:/x", {
    exists: () => true,
    git: git("fleet/runner", F, F, { fetchFails: true }),
  });
  assert.equal(nofetch.ok, false);
  assert.match(nofetch.why, /fetch\/rev-parse failed/);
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
      git: git("fleet/runner"),
      run: (c) => calls.push(["run", ...c]),
      write: (f) => calls.push(["write", f]),
      remove: (f) => calls.push(["delete", f]),
      log: { log: (s) => out.push(s), error: (s) => out.push(s) },
      ...extra,
    },
  };
}
test("--apply without --checkout, on master, or behind origin/master refuses and changes nothing", () => {
  const a = deps();
  assert.equal(install(["--apply"], a.d), 2);
  assert.equal(a.calls.length, 0);
  assert.match(a.out.join("\n"), /--checkout <path> is required/);
  for (const g of [git("feat/x"), git("master"), git("fleet/runner", E, F)]) {
    const b = deps({ git: g });
    assert.equal(install(["--apply", "--checkout", "C:/co"], b.d), 2);
    assert.equal(b.calls.length, 0);
    assert.match(b.out.join("\n"), /refused/);
  }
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
  assert.match(
    b.out.join("\n"),
    new RegExp(`checkout C:/co on fleet/runner @ ${F} \\(= origin/master\\)`),
  );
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
