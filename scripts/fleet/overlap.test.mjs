// Overlap-aware staleness of a PR's tested base (lead, 2026-12-02). Red-first fixtures; pure functions, no git, no gh.
// Rule: fresh when behind <= 20; or behind <= 60 AND nothing changed since the tested base touches the PR's files or
// their radius (same module, one import hop either way); never past 20 for migrations, prisma schema or packages/pricing.
import assert from "node:assert/strict";
import test from "node:test";
import { importCandidates, overlapList, staleVerdict, unitOf } from "./overlap.mjs";

const config = {
  maxBehindBy: 20,
  overlapRuleOn: true,
  maxBehindNoOverlap: 60,
  strictFreshPrefixes: [
    "apps/api/prisma/",
    "packages/pricing/",
    ".github/workflows/",
    "packages/eslint-config/",
    "packages/typescript-config/",
  ],
  strictFreshFiles: ["packages/types/api/enums.ts"],
  strictFreshNames: [
    "package.json",
    "package-lock.json",
    "turbo.json",
    "tsconfig*.json",
    "eslint.config.*",
    "jest.config.*",
    "babel.config.*",
  ],
  dbPrefixes: ["apps/api/prisma/", "apps/api/prisma.config.ts", "apps/api/src/prisma/"],
};
const delta = (...names) => names.map((filename) => ({ filename, status: "modified" }));
const src = (map) => (p) => (p in map ? map[p] : "");
const verdict = (o) =>
  staleVerdict({
    config,
    readPr: src({}),
    readMaster: src({}),
    nonDeskCommits: [],
    ...o,
  });

test("PLANTED 43 behind, nothing in the delta touches the PR: allowed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta(
      "apps/api/src/orders/orders.service.ts",
      "apps/mobile/app/(tabs)/home.tsx",
      "docs/runbooks/x.md",
    ),
  });
  assert.equal(v.ok, true, v.detail);
  assert.deepEqual(v.overlaps, []);
  assert.match(v.detail, /43 behind/);
});

test("PLANTED 43 behind, the delta touches the same service: refused, and the overlap list is printed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/orders/order-items.service.ts", "docs/x.md"),
  });
  assert.equal(v.ok, false);
  assert.equal(v.overlaps.length, 1);
  assert.match(v.detail, /apps\/api\/src\/orders\/order-items\.service\.ts/);
  assert.match(v.detail, /apps\/api\/src\/orders\/orders\.service\.ts/);
  assert.match(v.detail, /same module apps\/api\/src\/orders/);
});

test("PLANTED a migration PR 25 behind: refused even with no overlap (strict, <= 20)", () => {
  const v = verdict({
    lag: 25,
    paths: ["apps/api/prisma/migrations/20261202_x/migration.sql"],
    delta: delta("apps/web/components/a.tsx"),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /migrations, prisma schema or packages\/pricing/);
});

test("strict: prisma schema folder, packages/pricing and the db prefixes each need <= 20", () => {
  for (const p of [
    "apps/api/prisma/schema/finance.prisma",
    "packages/pricing/src/line.ts",
    "apps/api/src/prisma/prisma.service.ts",
    "apps/api/prisma.config.ts",
  ]) {
    assert.equal(verdict({ lag: 21, paths: [p], delta: delta("docs/x.md") }).ok, false, p);
    assert.equal(verdict({ lag: 20, paths: [p], delta: delta("docs/x.md") }).ok, true, p);
  }
});

test("<= 20 behind is fresh whatever the delta holds (unchanged rule)", () => {
  const v = verdict({
    lag: 20,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/orders/orders.service.ts"),
  });
  assert.equal(v.ok, true);
});

test("more than 60 behind is refused even with no overlap; an unknown lag is refused", () => {
  assert.equal(
    verdict({ lag: 61, paths: ["apps/web/lib/a.ts"], delta: delta("docs/x.md") }).ok,
    false,
  );
  assert.equal(
    verdict({ lag: 60, paths: ["apps/web/lib/a.ts"], delta: delta("docs/x.md") }).ok,
    true,
  );
  assert.equal(verdict({ lag: null, paths: ["apps/web/lib/a.ts"], delta: [] }).ok, false);
});

test("fail closed: an unknown or truncated delta, or an unreadable PR file, is never 'no overlap'", () => {
  const paths = ["apps/web/lib/a.ts"];
  assert.equal(verdict({ lag: 30, paths, delta: null }).ok, false);
  const big = delta(...Array.from({ length: 300 }, (_, i) => `docs/f${i}.md`));
  const t = verdict({ lag: 30, paths, delta: big });
  assert.equal(t.ok, false);
  assert.match(t.detail, /delta/i);
  const unreadable = verdict({ lag: 30, paths, delta: delta("docs/x.md"), readPr: () => null });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.detail, /unknown|unreadable/i);
});

test("the same file, and a renamed-from path, are overlaps", () => {
  const same = overlapList({
    paths: ["apps/web/lib/a.ts"],
    delta: delta("apps/web/lib/a.ts"),
    readPr: src({}),
    readMaster: src({}),
  });
  assert.equal(same.overlaps[0].why, "same file");
  const renamed = overlapList({
    paths: ["apps/web/lib/new.ts", "apps/web/lib/old.ts"],
    delta: [{ filename: "apps/web/lib/old.ts", status: "removed" }],
    readPr: src({}),
    readMaster: src({}),
  });
  assert.equal(renamed.overlaps[0].why, "same file");
});

test("one import hop: the PR imports a file the delta changed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/common/db-locks.ts"),
    readPr: src({
      "apps/api/src/orders/orders.service.ts": `import { withAdvisoryLock } from "../common/db-locks";`,
    }),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /db-locks\.ts/);
  assert.match(v.detail, /imports/);
});

test("one import hop: a delta file imports a file the PR changed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/common/db-locks.ts"],
    delta: delta("apps/api/src/invoices/invoices.service.ts"),
    readMaster: src({
      "apps/api/src/invoices/invoices.service.ts": `import { withAdvisoryLock } from "../common/db-locks";`,
    }),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /invoices\.service\.ts/);
});

test("bare workspace package and @/ alias imports resolve to repo paths", () => {
  const pkg = verdict({
    lag: 43,
    paths: ["apps/web/app/(dashboard)/orders/page.tsx"],
    delta: delta("packages/pricing/src/line.ts"),
    readPr: src({
      "apps/web/app/(dashboard)/orders/page.tsx": `import { computeLineSubtotal } from "@routeflow/pricing";`,
    }),
  });
  assert.equal(pkg.ok, false);
  const alias = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta("apps/web/lib/format.ts"),
    readPr: src({
      "apps/web/components/list-kit/ListShell.tsx": `import { fmt } from "@/lib/format";`,
    }),
  });
  assert.equal(alias.ok, false);
  const unrelated = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta("apps/web/lib/other.ts"),
    readPr: src({
      "apps/web/components/list-kit/ListShell.tsx": `import { fmt } from "@/lib/format";`,
    }),
  });
  assert.equal(unrelated.ok, true, unrelated.detail);
});

test("the overlap list names at most 8 pairs and says how many more", () => {
  const files = Array.from({ length: 12 }, (_, i) => `apps/api/src/orders/f${i}.ts`);
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta(...files),
  });
  assert.equal(v.ok, false);
  assert.equal(v.overlaps.length, 12);
  assert.match(v.detail, /\+4 more/);
});

test("unitOf: api module, web route (groups skipped), components, packages, plain directory", () => {
  assert.equal(unitOf("apps/api/src/orders/orders.service.ts"), "apps/api/src/orders");
  assert.equal(unitOf("apps/api/src/orders/counter-sale/x.ts"), "apps/api/src/orders");
  assert.equal(unitOf("apps/api/src/main.ts"), "apps/api/src");
  assert.equal(
    unitOf("apps/web/app/(dashboard)/invoices/[id]/page.tsx"),
    "apps/web/app/(dashboard)/invoices",
  );
  assert.equal(
    unitOf("apps/web/components/list-kit/ListShell.tsx"),
    "apps/web/components/list-kit",
  );
  assert.equal(unitOf("apps/web/lib/format.ts"), "apps/web/lib");
  assert.equal(unitOf("packages/pricing/src/line.ts"), "packages/pricing");
  assert.equal(unitOf("scripts/fleet/merge-desk.mjs"), "scripts/fleet");
  assert.equal(unitOf("README.md"), ".");
});

test("importCandidates: relative, index, alias and package forms; comments and strings do not matter", () => {
  const c = importCandidates(
    "apps/api/src/orders/orders.service.ts",
    `import a from "../common/db-locks";\nconst b = require("./helper");\nawait import("./lazy");\nimport "@routeflow/types";\nimport x from "react";`,
  );
  assert.ok(c.some((s) => s.includes("apps/api/src/common/db-locks")));
  assert.ok(c.some((s) => s.includes("apps/api/src/orders/helper")));
  assert.ok(c.some((s) => s.includes("apps/api/src/orders/lazy")));
  assert.ok(c.some((s) => s.startsWith("packages/types/")));
  assert.ok(!c.some((s) => s.includes("react")));
});

// ---- the git-backed sources, against a real throwaway repo (an origin and a clone of it) ----------------------------
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { batchRead, gitSources } from "./overlap.mjs";

const { scrubbedGitEnv } = createRequire(import.meta.url)("../lib/scrubbed-git-env.cjs");
const sh = (cwd, ...a) =>
  execFileSync(
    "git",
    ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...a],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: scrubbedGitEnv() },
  ).trim();
function twoRepos() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ov-git-"));
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  const clone = path.join(root, "clone");
  sh(root, "init", "-q", "--bare", "-b", "master", origin);
  sh(root, "clone", "-q", origin, work);
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(work, rel)), { recursive: true });
    fs.writeFileSync(path.join(work, rel), text);
  };
  return { root, origin, work, clone, put };
}

test("gitSources: delta is the uncapped git diff of base..origin/master; reads are batched; absent is ''", () => {
  const r = twoRepos();
  r.put("apps/api/src/a/a.ts", "export const a = 1;\n");
  r.put("apps/api/src/b/b.ts", `import { a } from "../a/a";\n`);
  sh(r.work, "add", ".");
  sh(r.work, "commit", "-q", "-m", "one");
  const base = sh(r.work, "rev-parse", "HEAD");
  for (let i = 0; i < 350; i++) r.put(`docs/f${i}.md`, `x${i}\n`);
  r.put("apps/api/src/b/b.ts", `import { a } from "../a/a";\nexport const b = 2;\n`);
  fs.rmSync(path.join(r.work, "apps/api/src/a/a.ts"));
  sh(r.work, "add", "-A");
  sh(r.work, "commit", "-q", "-m", "two");
  sh(r.work, "push", "-q", "origin", "master");
  sh(r.root, "clone", "-q", r.origin, r.clone);
  sh(r.clone, "reset", "-q", "--hard", base); // the clone has not seen "two" on its master tracking ref
  const src = gitSources({ repoDir: r.clone, pr: 1, sha: base });
  const delta = src.delta(base);
  assert.equal(delta.length, 352, "350 docs + b.ts modified + a.ts removed: no 300 cap");
  assert.deepEqual(
    delta
      .filter((f) => f.filename.startsWith("apps/"))
      .sort((x, y) => x.filename.localeCompare(y.filename)),
    [
      { filename: "apps/api/src/a/a.ts", status: "removed" },
      { filename: "apps/api/src/b/b.ts", status: "modified" },
    ],
  );
  assert.match(src.readMaster("apps/api/src/b/b.ts"), /export const b = 2/);
  assert.equal(src.readMaster("apps/api/src/a/a.ts"), "", "removed on master reads as ''");
  assert.match(src.readPr("apps/api/src/a/a.ts"), /export const a = 1/);
  assert.equal(src.delta("not-a-sha"), null);
  // a full verdict on those sources: 43 behind, the PR changed b.ts, which master also changed: refused
  const v = staleVerdict({
    lag: 43,
    paths: ["apps/api/src/b/b.ts"],
    delta,
    capped: false,
    nonDeskCommits: [],
    config,
    readPr: src.readPr,
    readMaster: src.readMaster,
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /same file/);
});

test("gitSources fails closed: an unfetchable master, an unknown PR head and a failing git read null, never ''", () => {
  const dead = (repoDir, args) => {
    throw new Error(`git ${args[0]} failed`);
  };
  const s = gitSources({
    repoDir: "/nowhere",
    pr: 1,
    sha: "a".repeat(40),
    git: dead,
    okFn: () => false,
  });
  assert.equal(s.readMaster("x.ts"), null);
  assert.equal(s.readPr("x.ts"), null);
  assert.equal(s.delta("b".repeat(40)), null);
  const flaky = gitSources({
    repoDir: "/x",
    pr: 1,
    sha: "a".repeat(40),
    git: (repoDir, args) => {
      if (args[0] === "cat-file" && args[1] === "--batch") throw new Error("timeout");
      return "";
    },
    okFn: () => true,
  });
  assert.equal(
    flaky.readMaster("x.ts"),
    null,
    "a git failure mid-read is unknown, not an empty file",
  );
  assert.throws(
    () => batchRead("/x", "ref", ["a"], () => Buffer.from("ref:a garbage\n")),
    /unexpected header/,
  );
  assert.throws(() => batchRead("/x", "ref", ["a"], () => Buffer.from("")), /ended early/);
});

// ---- F3 conditions of the hygiene panel (D1): the 60 rule is only as safe as these ------------------------------------
test("PLANTED (a) delta sales.prisma, PR at orders/x.ts 45 behind: refused (strictness is symmetric)", () => {
  const v = verdict({
    lag: 45,
    paths: ["apps/api/src/orders/x.ts"],
    delta: delta("apps/api/prisma/schema/sales.prisma"),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /sales.prisma/);
  assert.match(v.detail, /strict/i);
});

test("(a) a delta file under strictFreshPrefixes or dbPrefixes, or packages/types/api/enums.ts, forces 20", () => {
  for (const d of [
    "packages/pricing/src/line.ts",
    "apps/api/prisma/migrations/20261202_x/migration.sql",
    "apps/api/prisma.config.ts",
    "apps/api/src/prisma/prisma.service.ts",
    "packages/types/api/enums.ts",
  ]) {
    const v = verdict({ lag: 45, paths: ["apps/web/lib/a.ts"], delta: delta(d) });
    assert.equal(v.ok, false, d);
    assert.ok(v.detail.includes(d), d);
    assert.equal(
      verdict({ lag: 20, paths: ["apps/web/lib/a.ts"], delta: delta(d) }).ok,
      true,
      `${d} at 20`,
    );
  }
});

test("(a) a delta spec that reads source by readFileSync forces 20; other specs and sources do not", () => {
  const scan = "apps/api/src/common/no-bare-cron.spec.ts";
  const readsSource = { [scan]: 'const t = readFileSync(path.join(root, "x.ts"), "utf8");' };
  const refused = verdict({
    lag: 45,
    paths: ["apps/web/lib/a.ts"],
    delta: delta(scan),
    readMaster: src(readsSource),
  });
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /scans source files/);
  const plain = verdict({
    lag: 45,
    paths: ["apps/web/lib/a.ts"],
    delta: delta("apps/mobile/__tests__/other.test.ts"),
    readMaster: src({
      "apps/mobile/__tests__/other.test.ts": 'it("adds", () => expect(1 + 1).toBe(2));',
    }),
  });
  assert.equal(plain.ok, true, plain.detail);
  const notASpec = verdict({
    lag: 45,
    paths: ["apps/web/lib/a.ts"],
    delta: delta("apps/api/src/common/loader.ts"),
    readMaster: src({ "apps/api/src/common/loader.ts": "const t = readFileSync(p);" }),
  });
  assert.equal(notASpec.ok, true, notASpec.detail);
  const unreadable = verdict({
    lag: 45,
    paths: ["apps/web/lib/a.ts"],
    delta: delta(scan),
    readMaster: () => null,
  });
  assert.equal(unreadable.ok, false, "an unreadable spec is unknown, never 'does not scan'");
});

test("PLANTED (b) a non-desk commit since the tested base: the 20 rule", () => {
  const v = verdict({
    lag: 45,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta("docs/x.md"),
    nonDeskCommits: [{ sha: "e".repeat(40), subject: "docs: hand merge (#4999)" }],
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /not a desk merge/);
  assert.match(v.detail, /eeeeeee/);
  assert.equal(
    verdict({
      lag: 20,
      paths: ["a.ts"],
      delta: delta("docs/x.md"),
      nonDeskCommits: [{ sha: "e".repeat(40) }],
    }).ok,
    true,
    "at 20 or fewer the rule is unchanged",
  );
  assert.equal(
    verdict({ lag: 45, paths: ["a.ts"], delta: delta("docs/x.md"), nonDeskCommits: null }).ok,
    false,
    "unknown fails closed",
  );
});

test("the 60 rule is a switch: overlapRuleOn false (or absent) keeps the plain 20", () => {
  const args = { lag: 45, paths: ["apps/web/lib/a.ts"], delta: delta("docs/x.md") };
  assert.equal(
    staleVerdict({
      ...args,
      config: { ...config, overlapRuleOn: false },
      readPr: src({}),
      readMaster: src({}),
      nonDeskCommits: [],
    }).ok,
    false,
  );
  const { overlapRuleOn, ...absent } = config;
  const off = staleVerdict({
    ...args,
    config: absent,
    readPr: src({}),
    readMaster: src({}),
    nonDeskCommits: [],
  });
  assert.equal(off.ok, false);
  assert.match(off.detail, /45 behind master \(max 20\); needs a fresh Verify/);
  assert.equal(verdict({ ...args, lag: 20 }).ok, true);
});

// R-903 MAJOR: a failed master fetch used to fall back to whatever local origin/master happened to exist, so the delta
// was diffed against an old master and "no overlap" passed at 45 behind. Fetch failed => master is only usable when
// the local origin/master already contains the tip the lag was measured against; otherwise unknown, so the 20 rule.
function staleMasterRepos() {
  const r = twoRepos();
  r.put("docs/a.md", "1\n");
  sh(r.work, "add", ".");
  sh(r.work, "commit", "-q", "-m", "one");
  const base = sh(r.work, "rev-parse", "HEAD");
  r.put("apps/api/prisma/schema/sales.prisma", "model X {}\n");
  sh(r.work, "add", ".");
  sh(r.work, "commit", "-q", "-m", "two");
  const tip = sh(r.work, "rev-parse", "HEAD");
  sh(r.work, "push", "-q", "origin", "master");
  sh(r.root, "clone", "-q", r.origin, r.clone);
  const noFetch = (dir, args) => {
    if (args[0] === "fetch") throw new Error("network down");
    return sh(dir, ...args);
  };
  return { ...r, base, tip, noFetch };
}

test("PLANTED master fetch fails, a stale local origin/master, 45 behind: refused (R-903)", () => {
  const r = staleMasterRepos();
  sh(r.clone, "update-ref", "refs/remotes/origin/master", r.base); // the clone never saw "two"
  for (const masterTip of [undefined, () => r.tip, () => null]) {
    const s = gitSources({ repoDir: r.clone, pr: 1, sha: r.base, git: r.noFetch, masterTip });
    assert.equal(s.delta(r.base), null, "the stale ref is not a delta source");
    assert.equal(s.commits(r.base), null);
    assert.equal(s.readMaster("docs/a.md"), null);
  }
  // what the desk then does with it: no delta, no commit list => the plain 20 rule at 45 behind
  const v = staleVerdict({
    lag: 45,
    paths: ["apps/api/src/orders/x.ts"],
    delta: null,
    capped: true,
    nonDeskCommits: null,
    config,
    readPr: () => "",
    readMaster: () => null,
  });
  assert.equal(v.ok, false);
});

test("a failed fetch is fine when local origin/master already contains the tip the lag was measured against", () => {
  const r = staleMasterRepos(); // clone's origin/master is current (tip)
  const s = gitSources({
    repoDir: r.clone,
    pr: 1,
    sha: r.base,
    git: r.noFetch,
    masterTip: () => r.base, // measured against an older tip: local has it and more
  });
  assert.deepEqual(
    s.delta(r.base).map((f) => f.filename),
    ["apps/api/prisma/schema/sales.prisma"],
  );
  assert.equal(s.commits(r.base).length, 1);
  const unrelated = gitSources({
    repoDir: r.clone,
    pr: 1,
    sha: r.base,
    git: r.noFetch,
    masterTip: () => "f".repeat(40), // a tip the clone has never seen
  });
  assert.equal(unrelated.delta(r.base), null);
});

// R-907 MAJOR: strictness is symmetric on the PR side too. A PR that changes a spec reading source by readFileSync
// (a repo-scan tripwire) can be tripped by ANY file on master it never imports, so it takes the plain window.
test("PLANTED R-907: the PR is a spec that reads ci.yml, the delta is ci.yml, 45 behind: refused", () => {
  const spec = "scripts/ci/workflows.test.mjs";
  const v = verdict({
    lag: 45,
    paths: [spec],
    delta: delta("packages/types/api/new-file.ts"),
    readPr: src({ [spec]: 'const ci = readFileSync(".github/workflows/ci.yml", "utf8");' }),
  });
  assert.equal(v.ok, false, v.detail);
  assert.match(v.detail, /scans source files/);
  assert.match(v.detail, /workflows\.test\.mjs/);
});

test("R-907: a widened scan plus a new file in a package the PR never imports is refused the same way", () => {
  const spec = "apps/api/src/common/no-bare-cron.spec.ts";
  const v = verdict({
    lag: 45,
    paths: [spec],
    delta: delta("packages/types/api/new-thing.ts"),
    readPr: src({ [spec]: "for (const f of walk(root)) readFileSync(f, 'utf8');" }),
  });
  assert.equal(v.ok, false, v.detail);
});

test("R-907: a PR spec that does not read source, a PR source file that does, and a removed spec stay on the wide rule; an unreadable PR spec is unknown", () => {
  const other = verdict({
    lag: 45,
    paths: ["apps/mobile/__tests__/other.test.ts"],
    delta: delta("docs/x.md"),
    readPr: src({ "apps/mobile/__tests__/other.test.ts": "it('adds', () => {});" }),
  });
  assert.equal(other.ok, true, other.detail);
  const loader = verdict({
    lag: 45,
    paths: ["apps/api/src/common/loader.ts"],
    delta: delta("docs/x.md"),
    readPr: src({ "apps/api/src/common/loader.ts": "const t = readFileSync(p);" }),
  });
  assert.equal(loader.ok, true, loader.detail);
  const unreadable = verdict({
    lag: 45,
    paths: ["apps/api/src/common/no-bare-cron.spec.ts"],
    delta: delta("docs/x.md"),
    readPr: () => null,
  });
  // a removed spec reads as '' on the PR side, so it takes no strict path and stays on the wide rule
  const removed = verdict({
    lag: 45,
    paths: ["apps/api/src/common/old-scan.spec.ts"],
    delta: delta("docs/x.md"),
    readPr: src({}),
  });
  assert.equal(removed.ok, true, removed.detail);
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.detail, /unknown|unreadable/);
});

// R-1004 MAJOR 1: a repo-scan spec is recognised by its shape (it reads or walks files), not by one call.
const SCAN_SHAPES = {
  readdirRequire: "for (const f of fs.readdirSync(dir)) { require(path.join(dir, f)); }",
  promisesReadFile:
    "const files = await fs.promises.readdir(dir); await fs.promises.readFile(files[0]);",
  readFileSync: 'const t = fs.readFileSync(path.join(root, "x.ts"), "utf8");',
  gitLsFiles: 'listTracked(["ls-files", "apps/api/src"])',
};
test("PLANTED R-1004: a scan spec of any shape in the delta forces 20 (readdirSync+require, promises, git ls-files)", () => {
  for (const [shape, text] of Object.entries(SCAN_SHAPES)) {
    const spec = "apps/api/src/common/some-guard.spec.ts";
    const v = verdict({
      lag: 45,
      paths: ["apps/api/src/orders/orders-x.service.ts"],
      delta: delta(spec),
      readMaster: src({ [spec]: text }),
    });
    assert.equal(v.ok, false, `${shape}: ${v.detail}`);
  }
  const plain = verdict({
    lag: 45,
    paths: ["apps/api/src/orders/orders-x.service.ts"],
    delta: delta("apps/api/src/common/plain.spec.ts"),
    readMaster: src({
      "apps/api/src/common/plain.spec.ts": "it('adds', () => expect(1 + 1).toBe(2));",
    }),
  });
  assert.equal(plain.ok, true, plain.detail);
});

test("PLANTED R-1004: a PR that changes a scan spec of any shape forces 20 (readdirSync+require, promises, git ls-files)", () => {
  for (const [shape, text] of Object.entries(SCAN_SHAPES)) {
    const spec = "apps/api/src/common/some-guard.spec.ts";
    const v = verdict({
      lag: 45,
      paths: [spec],
      delta: delta("docs/x.md"),
      readPr: src({ [spec]: text }),
    });
    assert.equal(v.ok, false, `${shape}: ${v.detail}`);
  }
});

// R-1004 MAJOR 2: a dependency bump or a lint / TS / Jest / CI config change can fail a PR that imports none of it.
const TOOLCHAIN = [
  "package-lock.json",
  "package.json",
  "apps/api/package.json",
  "turbo.json",
  "apps/api/tsconfig.json",
  "apps/api/tsconfig.build.json",
  "apps/api/eslint.config.mjs",
  "apps/api/jest.config.ts",
  "apps/mobile/babel.config.js",
  "packages/eslint-config/index.js",
  "packages/typescript-config/base.json",
  ".github/workflows/ci.yml",
];
test("PLANTED R-1004: a dependency bump or a lint, TS, Jest or CI config change in the delta forces 20", () => {
  for (const d of TOOLCHAIN) {
    const v = verdict({
      lag: 45,
      paths: ["apps/api/src/orders/orders-x.service.ts"],
      delta: delta(d),
    });
    assert.equal(v.ok, false, `${d}: ${v.detail}`);
    assert.ok(v.detail.includes(d), d);
    assert.equal(
      verdict({ lag: 20, paths: ["apps/api/src/orders/orders-x.service.ts"], delta: delta(d) }).ok,
      true,
      `${d} at 20`,
    );
  }
  for (const near of [
    "docs/package.json.md",
    "apps/web/lib/package-notes.ts",
    "apps/web/lib/turbo-json.ts",
  ]) {
    const v = verdict({
      lag: 45,
      paths: ["apps/api/src/orders/orders-x.service.ts"],
      delta: delta(near),
    });
    assert.equal(v.ok, true, `${near}: ${v.detail}`);
  }
});

test("PLANTED R-1004: a PR that changes a lockfile or toolchain config also takes the plain 20", () => {
  for (const p of TOOLCHAIN) {
    const v = verdict({ lag: 45, paths: [p], delta: delta("docs/x.md") });
    assert.equal(v.ok, false, `${p}: ${v.detail}`);
  }
});
