import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./lib.mjs";
import { main as protect, payload } from "./protect-master.mjs";

function fake(visibility) {
  const calls = [];
  const out = [];
  const gh = (a) => (
    calls.push(a.join(" ")),
    a[0] === "repo" ? JSON.stringify({ visibility }) : ""
  );
  return { calls, out, gh, log: { log: (s) => out.push(s) } };
}

test("private repo: says plainly protection is not enforced; dry run only reads visibility", () => {
  const f = fake("PRIVATE");
  protect([], { gh: f.gh, config: loadConfig(), log: f.log });
  assert.deepEqual(f.calls, ["repo view najathakram/routeflow --json visibility"]);
  assert.match(f.out.join("\n"), /does not ENFORCE/);
});
test("public repo: no warning; --apply PUTs the protection", () => {
  const f = fake("PUBLIC");
  protect(["--apply"], { gh: f.gh, config: loadConfig(), log: f.log });
  assert.doesNotMatch(f.out.join("\n"), /does not ENFORCE/);
  assert.ok(f.calls.some((c) => c.includes("-X PUT") && c.includes("branches/master/protection")));
});
test("payload: no force push, no deletion, admins bound, checks only from requiredAlways", () => {
  const c = loadConfig();
  const empty = payload({ ...c, requiredAlways: [] });
  assert.equal(empty.required_status_checks, null);
  assert.equal(empty.allow_force_pushes, false);
  assert.equal(empty.allow_deletions, false);
  assert.equal(empty.enforce_admins, true);
  const p = payload({ ...c, requiredAlways: ["light-check", "pr-form"] });
  assert.deepEqual(p.required_status_checks, {
    strict: false,
    contexts: ["light-check", "pr-form"],
  });
});
test("--remove: dry run prints the exact DELETE and calls nothing; --apply sends it", () => {
  const f = fake("PUBLIC");
  protect(["--remove"], { gh: f.gh, config: loadConfig(), log: f.log });
  assert.deepEqual(f.calls, []);
  assert.match(
    f.out.join("\n"),
    /gh api -X DELETE repos\/najathakram\/routeflow\/branches\/master\/protection/,
  );
  protect(["--remove", "--apply"], { gh: f.gh, config: loadConfig(), log: f.log });
  assert.deepEqual(f.calls, [
    "api -X DELETE repos/najathakram/routeflow/branches/master/protection",
  ]);
});
