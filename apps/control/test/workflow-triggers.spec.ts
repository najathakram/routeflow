/**
 * T57 (R28) — no GitHub Actions workflow fires on a push to `ctl/state` or `ctl/archive`.
 *
 * spec.md R28: control's git-backed state lives on branches `ctl/state`/`ctl/archive`, pushed by
 * every `ctl` write and by compaction. No workflow may declare a `push:` trigger that would catch
 * those branches (CI/db-migrations/deploy would run needlessly, or worse, treat state-branch
 * commits as application changes).
 *
 * R28 has TWO accepted forms (widened 2026-11-30, #4628, when ci.yml / light-check / tool-tests got a
 * `push: branches: [master]` trigger; GitHub forbids `branches` and `branches-ignore` together):
 *   1. `push.branches-ignore` with a glob that matches `ctl/state` or `ctl/archive`;
 *   2. `push.branches`, an allow-list where NO entry starts with `!` (a negation re-includes) and NO
 *      entry matches `ctl/state` or `ctl/archive` under GitHub's filter globs (`*` stops at `/`,
 *      `**` crosses it). An entry using `?`, `+` or `[` is not modelled here and fails closed.
 * A workflow with no `push` key at all passes trivially.
 */

import * as fs from "fs";
import * as path from "path";
import * as yaml from "js-yaml";

const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const WORKFLOWS_DIR = path.join(REPO_ROOT, ".github", "workflows");
const CTL_BRANCHES = ["ctl/state", "ctl/archive"];

type WorkflowOn = Record<string, unknown> | string | string[] | null | undefined;

function listWorkflowFiles(): string[] {
  if (!fs.existsSync(WORKFLOWS_DIR)) return [];
  return fs
    .readdirSync(WORKFLOWS_DIR)
    .filter((name) => name.endsWith(".yml") || name.endsWith(".yaml"))
    .map((name) => path.join(WORKFLOWS_DIR, name));
}

/** GitHub branch-filter glob (`*` = any run of non-`/`, `**` = anything) as a RegExp on the full name. */
function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  const withGlobs = escaped
    .replace(/\*\*/g, "\u0000")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0000/g, ".*");
  return new RegExp(`^${withGlobs}$`);
}

/** Glob syntax this matcher does not model (`?`, `+`, `[...]`): never trusted in the safe direction. */
const UNMODELLED = /[?+[]/;

/** True when `glob` would select ctl/state or ctl/archive. Unmodelled syntax counts as a match (so an
 *  allow-list entry using it fails closed). */
function matchesCtlState(glob: string): boolean {
  if (UNMODELLED.test(glob)) return true;
  return CTL_BRANCHES.some((b) => globToRegExp(glob).test(b));
}

/** True when an ignore glob PROVABLY matches `branch`. Unmodelled syntax never counts as matching
 *  (R-442: the opposite direction to matchesCtlState, so branches-ignore fails closed too). */
function ignoreCovers(glob: string, branch: string): boolean {
  if (UNMODELLED.test(glob)) return false;
  return globToRegExp(glob).test(branch);
}

/** R28 for one workflow's `on.push` value (undefined = no push trigger). */
function pushAllowed(pushTrigger: unknown): boolean {
  if (pushTrigger === undefined) return true;
  const p = (pushTrigger ?? {}) as { branches?: unknown; "branches-ignore"?: unknown };
  const ignore = p["branches-ignore"];
  // A `!` entry in branches-ignore re-includes branches, so any negation fails closed.
  if (Array.isArray(ignore))
    return (
      ignore.every((g) => typeof g === "string" && !g.startsWith("!")) &&
      CTL_BRANCHES.every((b) => ignore.some((g) => typeof g === "string" && ignoreCovers(g, b)))
    );
  const allow = p.branches;
  if (Array.isArray(allow) && allow.length > 0)
    return allow.every((g) => typeof g === "string" && !g.startsWith("!") && !matchesCtlState(g));
  return false; // a bare `push:` (or tags-only, or an empty list) fires on every branch push
}

describe("the R28 matcher (GitHub filter globs)", () => {
  it.each([
    ["ctl/**", true],
    ["**", true],
    ["ctl/*", true],
    ["c*/**", true],
    ["ctl/state", true],
    ["ctl/s?ate", true], // unmodelled syntax fails closed
    ["*", false], // `*` never crosses `/`
    ["master", false],
    ["ctl", false],
    ["ctl/state/x", false],
  ])("%s matches a ctl branch: %s", (glob, want) => {
    expect(matchesCtlState(glob)).toBe(want);
  });

  it.each([
    ["branches: [ctl/**]", { branches: ["ctl/**"] }],
    ["branches: [**]", { branches: ["**"] }],
    ["branches: [ctl/*]", { branches: ["ctl/*"] }],
    ["branches: [c*/**]", { branches: ["c*/**"] }],
    ["branches: [master, ctl/state]", { branches: ["master", "ctl/state"] }],
    ["branches: [!foo]", { branches: ["!foo"] }],
    ["a bare push:", null],
    ["branches-ignore that misses ctl", { "branches-ignore": ["release/*"] }],
    [
      "branches-ignore: [release?] (unmodelled, never covering)",
      { "branches-ignore": ["release?"] },
    ],
    ["branches-ignore: [v[0-9]*] (unmodelled, never covering)", { "branches-ignore": ["v[0-9]*"] }],
    ["branches-ignore: [ctl/state] (misses ctl/archive)", { "branches-ignore": ["ctl/state"] }],
    [
      "branches-ignore: [ctl/**, !ctl/state] (negation re-includes)",
      { "branches-ignore": ["ctl/**", "!ctl/state"] },
    ],
  ])("RED: %s", (_name, push) => {
    expect(pushAllowed(push)).toBe(false);
  });

  it.each([
    ["no push trigger", undefined],
    ["branches: [master]", { branches: ["master"] }],
    ["branches-ignore: [ctl/**]", { "branches-ignore": ["ctl/**"] }],
    ["branches-ignore: [ctl/*, release/*]", { "branches-ignore": ["ctl/*", "release/*"] }],
    [
      "branches-ignore: [ctl/state, ctl/archive]",
      { "branches-ignore": ["ctl/state", "ctl/archive"] },
    ],
  ])("GREEN: %s", (_name, push) => {
    expect(pushAllowed(push)).toBe(true);
  });
});

describe("no GitHub Actions push trigger fires on ctl/state or ctl/archive (T57, R28)", () => {
  const files = listWorkflowFiles();

  it("finds at least one workflow file to check", () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files.map((file) => [path.basename(file), file] as const))(
    "%s has no push trigger, a branches allow-list that misses ctl/**, or branches-ignore covering it",
    (_name, file) => {
      const doc = yaml.load(fs.readFileSync(file, "utf8")) as { on?: WorkflowOn } | undefined;
      const onBlock = doc?.on;

      if (onBlock == null || typeof onBlock === "string" || Array.isArray(onBlock)) {
        // No structured `on.push` key possible in either shape.
        if (Array.isArray(onBlock)) {
          expect(onBlock).not.toContain("push");
        }
        if (typeof onBlock === "string") {
          expect(onBlock).not.toBe("push");
        }
        return;
      }

      expect(pushAllowed((onBlock as Record<string, unknown>).push)).toBe(true);
    },
  );
});
