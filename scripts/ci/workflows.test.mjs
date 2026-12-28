// workflows.test.mjs: pins on .github/workflows (infra-l2, 2026-11-29).
//   1. every third-party action is pinned to a full commit sha with its version in a comment;
//   2. light-check covers every path ci.yml's paths-ignore hides from Verify;
//   3. the new check names stay exactly as the merge script requires them;
//   4. (W-1547) every tracked *.test.mjs outside apps/, packages/ and tools/ is run by CI: a workflow's
//      `git ls-files '<glob>'` list or a verify-chain.txt row names it, or it is a known gap in KNOWN_UNRUN.
// Pure text checks, no YAML package, so this runs with plain `node --test` and no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { prFilter, triggers } from "./path-filters.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const wfDir = path.join(repoRoot, ".github", "workflows");
const workflows = fs
  .readdirSync(wfDir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({
    file: f,
    text: fs.readFileSync(path.join(wfDir, f), "utf8").replace(/\r\n/g, "\n"),
  }));

const USES_RE = /^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)["']?\s*(#.*)?$/;
const PINNED_RE = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;

// -> [{ file, line, ref, comment }] for every `uses:` line
export function usesRefs(files) {
  const out = [];
  for (const { file, text } of files) {
    text.split("\n").forEach((l, i) => {
      const m = USES_RE.exec(l);
      if (m) out.push({ file, line: i + 1, ref: m[1], comment: (m[2] || "").trim() });
    });
  }
  return out;
}

// -> list of offending refs (empty = every action pinned)
export function floatingRefs(refs) {
  return refs.filter(({ ref, comment }) => {
    if (ref.startsWith("./")) return false; // local action, versioned with the repo
    if (ref.startsWith("docker://")) return !/@sha256:[0-9a-f]{64}$/.test(ref);
    return !PINNED_RE.test(ref) || !/^#\s*v\d+(\.\d+){0,2}\b/.test(comment);
  });
}

// the list under `<key>:` inside the `pull_request:` block, as plain strings
export function pullRequestList(text, key) {
  const lines = text.split("\n");
  const pr = lines.findIndex((l) => /^\s{2}pull_request:\s*$/.test(l));
  if (pr < 0) return [];
  const out = [];
  let inKey = false;
  for (let i = pr + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s{0,2}\S/.test(l)) break; // next trigger or top-level key
    if (new RegExp(`^\\s{4}${key}:\\s*$`).test(l)) {
      inKey = true;
      continue;
    }
    if (inKey) {
      const m = /^\s{6}-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(l);
      if (m) out.push(m[1]);
      else if (/^\s{4}\S/.test(l)) inKey = false;
    }
  }
  return out;
}

test("every third-party action is pinned to a commit sha with its version in a comment", () => {
  const refs = usesRefs(workflows);
  assert.ok(refs.length > 0, "found no `uses:` lines at all; the parser is broken");
  const bad = floatingRefs(refs).map((r) => `${r.file}:${r.line} ${r.ref} ${r.comment}`);
  assert.deepEqual(bad, [], `floating action references:\n${bad.join("\n")}`);
});

test("the pin check rejects tags, branches, short shas and a missing version comment", () => {
  const mk = (ref, comment = "# v1.2.3") => ({ file: "x.yml", line: 1, ref, comment });
  const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
  assert.equal(floatingRefs([mk(`actions/checkout@${sha}`)]).length, 0);
  assert.equal(floatingRefs([mk("./.github/actions/local", "")]).length, 0);
  assert.equal(floatingRefs([mk("actions/checkout@v7")]).length, 1);
  assert.equal(floatingRefs([mk("actions/checkout@main")]).length, 1);
  assert.equal(floatingRefs([mk("actions/checkout@3d3c42e")]).length, 1);
  assert.equal(floatingRefs([mk(`actions/checkout@${sha}`, "")]).length, 1);
  assert.equal(floatingRefs([mk("docker://alpine:3")]).length, 1);
  assert.equal(
    usesRefs([{ file: "y.yml", text: `      - uses: a/b@v1\n        uses: "c/d@v2" # x` }]).length,
    2,
  );
});

test("light-check runs on every path ci.yml's paths-ignore hides from Verify", () => {
  const ci = workflows.find((w) => w.file === "ci.yml");
  const light = workflows.find((w) => w.file === "light-check.yml");
  assert.ok(ci && light, "ci.yml and light-check.yml must exist");
  const ignored = pullRequestList(ci.text, "paths-ignore");
  assert.ok(ignored.length > 0, "could not read ci.yml paths-ignore");
  const covered = new Set(pullRequestList(light.text, "paths"));
  // every ignored path, local-assets/** included: it is gitignored, but a force-added file can still be in a diff
  const missing = ignored.filter((p) => !covered.has(p));
  assert.deepEqual(missing, [], `light-check paths miss: ${missing.join(", ")}`);
});

test("check names are stable (the merge script requires them by name)", () => {
  const want = {
    "light-check.yml": "light-check",
    "pr-form.yml": "pr-form",
    "secrets-scan.yml": "secrets-scan",
    "tool-tests.yml": "tool-tests",
  };
  for (const [file, name] of Object.entries(want)) {
    const wf = workflows.find((w) => w.file === file);
    assert.ok(wf, `${file} missing`);
    assert.match(
      wf.text,
      new RegExp(`^  ${name}:\\n    name: ${name}$`, "m"),
      `${file}: job ${name}`,
    );
  }
});

test("light-check and tool-tests never install packages", () => {
  for (const f of ["light-check.yml", "tool-tests.yml"]) {
    const text = workflows
      .find((w) => w.file === f)
      .text.split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(text, /npm (ci|install)\b/, `${f} must not run npm ci/install`);
  }
});

test("the four PR checks cancel superseded runs, keyed on the PR number (minutes once private)", () => {
  // light-check and tool-tests also run on the master push, keyed on the branch ref there so a burst
  // of merges collapses to the newest (CI queue, 12-03); master-green reads a cancelled run as no verdict.
  const key = {
    "light-check.yml": "github\\.event\\.pull_request\\.number \\|\\| github\\.ref",
    "pr-form.yml": "github\\.event\\.pull_request\\.number",
    "secrets-scan.yml": "github\\.event\\.pull_request\\.number",
    "tool-tests.yml": "github\\.event\\.pull_request\\.number \\|\\| github\\.ref",
  };
  for (const [f, k] of Object.entries(key)) {
    const text = workflows.find((w) => w.file === f).text;
    assert.match(
      text,
      new RegExp(
        `^concurrency:\\n {2}group: [\\w-]+-\\$\\{\\{ ${k} \\}\\}\\n {2}cancel-in-progress: true$`,
        "m",
      ),
      `${f}: concurrency`,
    );
  }
});

test("Verify runs unless its run was cancelled, never always() (a superseded run must not hold the queue)", () => {
  // always() kept a superseded run's Verify queued, holding the replacement's Verify pending ~45 min (12-03).
  // !cancelled() still runs it after a failed or timed-out lane, so a red lane is a red Verify, not a skip.
  const text = workflows.find((w) => w.file === "ci.yml").text;
  const job = /^ {2}verify:\n((?: {4}.*\n|\s*#.*\n)*)/m.exec(text);
  assert.ok(job, "ci.yml: no verify job");
  const cond = /^ {4}if: >\n((?: {6}.*\n)+)/m.exec(job[1]);
  assert.ok(cond, "ci.yml: verify has no folded if:");
  assert.match(cond[1], /^ {6}!cancelled\(\) && \(/, "verify if: must start with !cancelled()");
  assert.doesNotMatch(cond[1], /always\(\)/, "verify if: must not use always()");
});

test("light-check, tool-tests and ci.yml run on every master push, unfiltered (rule 3, master-green)", () => {
  for (const f of ["light-check.yml", "tool-tests.yml", "ci.yml"]) {
    const text = workflows.find((w) => w.file === f).text;
    const push = /^ {2}push:\n((?: {4}.*\n|\s*#.*\n)*)/m.exec(text);
    assert.ok(push, `${f}: no push trigger`);
    assert.match(push[1], /^ {4}branches: \[master\]$/m, `${f}: push to master`);
    assert.doesNotMatch(
      push[1],
      /paths(-ignore)?:/,
      `${f}: the master push must not be path-filtered`,
    );
  }
});

test("db-migrations.yml runs on every master push, unfiltered, and a master run is never cancelled (W-1972)", () => {
  const text = workflows.find((w) => w.file === "db-migrations.yml").text;
  const push = /^ {2}push:\n((?: {4}.*\n|\s*#.*\n)*)/m.exec(text);
  assert.ok(push, "db-migrations.yml: no push trigger");
  assert.match(push[1], /^ {4}branches: \[master\]$/m, "push to master");
  assert.doesNotMatch(push[1], /paths(-ignore)?:/, "the master push must not be path-filtered");
  // A 25 min lane under cancel-in-progress:true would be cancelled by the next merge and never give a verdict.
  assert.match(
    text,
    /^concurrency:\n {2}group: migrations-\$\{\{ github\.event\.pull_request\.number \|\| github\.ref \}\}\n(?: {2}#.*\n)* {2}cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
  );
});

test("light-check and tool-tests set up Node 24 with the same setup-node pin as ci.yml", () => {
  const pin = /uses: (actions\/setup-node@[0-9a-f]{40}) # v[\d.]+/;
  const ciPin = pin.exec(workflows.find((w) => w.file === "ci.yml").text)?.[1];
  assert.ok(ciPin, "ci.yml setup-node pin");
  for (const f of ["light-check.yml", "tool-tests.yml"]) {
    const text = workflows.find((w) => w.file === f).text;
    assert.equal(pin.exec(text)?.[1], ciPin, `${f}: setup-node pin`);
    assert.match(text, /node-version: "24"/, `${f}: Node 24`);
  }
});

// ─── W-1547: every harness test file is run by CI ────────────────────────────────────────────────
// The brief generator's and the cost reader's tests landed green while no CI job ran them (R-458/R-459).
// A harness test is a tracked *.test.mjs outside apps/ and packages/ (their own runners) and tools/
// (tool-tests runs tools through run-all and run-self-tests). It counts as run when a workflow's
// `git ls-files '<glob>' ...` list matches it, or a verify-chain.txt row that is not local-only names it.

// Known gaps that predate this guard. Each entry is a follow-up; the guard fails when one is fixed (stale entry).
export const KNOWN_UNRUN = {
  ".claude/skills/bug-swarm/scripts/cluster.test.mjs": "bug-swarm skill tests: no CI home yet",
  ".claude/skills/bug-swarm/scripts/gate.test.mjs": "bug-swarm skill tests: no CI home yet",
  ".claude/skills/bug-swarm/scripts/workflow.dry-run.test.mjs":
    "bug-swarm skill tests: no CI home yet",
  ".claude/skills/bug-swarm/scripts/worktree.test.mjs": "bug-swarm skill tests: no CI home yet",
  "scripts/local-ci.test.mjs": "local-ci runner test: no CI home yet",
};

const HARNESS_EXCLUDED = /^(apps|packages|tools)\//;

// git pathspec globs (no :(glob) magic): `*` and `?` match across "/" too.
export function globToRegExp(glob) {
  let re = "";
  for (const ch of glob) {
    if (ch === "*") re += ".*";
    else if (ch === "?") re += ".";
    else re += ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${re}$`);
}

// -> [{ file, glob }] for every quoted glob after `git ls-files` on a non-comment workflow line
export function lsFilesGlobs(files) {
  const out = [];
  for (const { file, text } of files) {
    for (const l of text.split("\n")) {
      if (/^\s*#/.test(l)) continue;
      const m = /git ls-files((?:\s+'[^']+')+)/.exec(l);
      if (!m) continue;
      for (const g of m[1].matchAll(/'([^']+)'/g)) out.push({ file, glob: g[1] });
    }
  }
  return out;
}

// -> the commands of verify-chain.txt rows that also run in CI (local-only rows do not)
export function ciChainCommands(chainText) {
  const out = [];
  for (const l of chainText.replace(/\r\n/g, "\n").split("\n")) {
    if (!l.trim() || /^\s*#/.test(l)) continue;
    const cols = l.split(" | ");
    if (cols.length < 4) continue;
    if (cols[1].split(",").includes("local-only")) continue;
    out.push(cols.slice(3).join(" | "));
  }
  return out;
}

// -> the harness test files no CI step runs
// An `*.integration.mjs` file (needs an installed binary, so no light-check glob) counts as run only when a workflow
// step names its path.
export function unrunHarnessTests(testFiles, globs, chainCommands, workflowTexts = []) {
  const res = globs.map((g) => globToRegExp(g.glob));
  return testFiles
    .filter((f) => /\.(test|integration)\.mjs$/.test(f) && !HARNESS_EXCLUDED.test(f))
    .filter((f) => !(f.endsWith(".integration.mjs") && workflowTexts.some((t) => t.includes(f))))
    .filter((f) => !res.some((re) => re.test(f)))
    .filter((f) => !chainCommands.some((c) => c.split(/\s+/).includes(f)));
}

const trackedTests = () =>
  execFileSync("git", ["ls-files", "*.test.mjs", "*.integration.mjs"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split("\n")
    .filter(Boolean);
const chainText = () => fs.readFileSync(path.join(repoRoot, "scripts", "verify-chain.txt"), "utf8");

test("W-1547: every harness *.test.mjs is run by a CI glob or a CI verify-chain row", () => {
  const files = trackedTests();
  assert.ok(files.includes("scripts/ci/workflows.test.mjs"), "git ls-files found no tests; broken");
  const unrun = unrunHarnessTests(
    files,
    lsFilesGlobs(workflows),
    ciChainCommands(chainText()),
    workflows.map((w) => w.text),
  );
  const fresh = unrun.filter((f) => !(f in KNOWN_UNRUN));
  assert.deepEqual(
    fresh,
    [],
    `test files no CI step runs (add a glob or a verify-chain row):\n${fresh.join("\n")}`,
  );
  const stale = Object.keys(KNOWN_UNRUN).filter((f) => !unrun.includes(f));
  assert.deepEqual(
    stale,
    [],
    `KNOWN_UNRUN entries now run or gone; delete them:\n${stale.join("\n")}`,
  );
});

test("W-1547: the brief and cost-reader tests run in tool-tests, which triggers on their folders", () => {
  const tool = workflows.find((w) => w.file === "tool-tests.yml");
  const globs = lsFilesGlobs([tool]).map((g) => g.glob);
  for (const f of [
    "scripts/brief/brief.test.mjs",
    "scripts/brief/cli.test.mjs",
    ".claude/skills/model-routing/scripts/agent-cost.test.mjs",
  ]) {
    assert.ok(
      globs.some((g) => globToRegExp(g).test(f)),
      `tool-tests runs no glob that matches ${f}`,
    );
    const paths = pullRequestList(tool.text, "paths");
    assert.ok(
      paths.some((p) => globToRegExp(p).test(f)),
      `tool-tests does not trigger on a change to ${f}`,
    );
  }
});

test("W-1547 N1: tool-tests starts on a new test file at any depth, so its own PR meets the guard", () => {
  const filter = prFilter(workflows.find((w) => w.file === "tool-tests.yml").text);
  assert.ok(filter?.paths?.length, "could not read tool-tests pull_request.paths");
  for (const f of [
    "new.test.mjs",
    "scripts/new.test.mjs",
    "scripts/some/deep/folder/new.test.mjs",
    ".claude/skills/any-skill/scripts/new.test.mjs",
  ]) {
    assert.ok(triggers(filter, f), `a PR adding ${f} does not start tool-tests`);
  }
  // Controls: the filter is still a filter, not open to every change.
  for (const f of ["scripts/new.mjs", "docs/notes.md", "scripts/new.test.mjs.bak"]) {
    assert.ok(!triggers(filter, f), `tool-tests should not start on ${f}`);
  }
});

test("W-1547: the guard's own matchers (a mutation probe)", () => {
  const globs = lsFilesGlobs([
    {
      file: "x.yml",
      text: "  # git ls-files 'commented/*.test.mjs'\n  files=$(git ls-files 'a/*.test.mjs' 'b/c/*.test.mjs')",
    },
  ]);
  assert.deepEqual(
    globs.map((g) => g.glob),
    ["a/*.test.mjs", "b/c/*.test.mjs"],
  );
  const chain = ciChainCommands(
    "# c | x | | node --test z.test.mjs\nr1 | selftest | p | node --test s/one.test.mjs\nr2 | static,local-only | | node --test s/two.test.mjs\n",
  );
  assert.deepEqual(chain, ["node --test s/one.test.mjs"]);
  const unrun = unrunHarnessTests(
    [
      "a/x.test.mjs",
      "b/c/y.test.mjs",
      "s/one.test.mjs",
      "s/two.test.mjs",
      "commented/q.test.mjs",
      "apps/api/k.test.mjs",
      "tools/t/k.test.mjs",
      "d/new.test.mjs",
    ],
    globs,
    chain,
  );
  // a local-only row, a commented-out glob and a file no glob matches are unrun; apps/ and tools/ are out of scope
  assert.deepEqual(unrun, ["s/two.test.mjs", "commented/q.test.mjs", "d/new.test.mjs"]);
  assert.ok(globToRegExp(".claude/hooks/*.test.mjs").test(".claude/hooks/a.test.mjs"));
  assert.ok(!globToRegExp(".claude/hooks/*.test.mjs").test("xclaude/hooks/a.test.mjs"));
});

// A stacked PR's base_ref is a feature branch, so the test lanes' base fetch must ALSO bring origin/master: the
// train pre-check's merge-base fact reads it, and train-precheck-script.spec.ts went red on #4707, #4699, #4693 and
// #4684 without it. Text pins, no YAML package.
export function stepBlock(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.includes(`- name: ${name}`));
  if (at < 0) return "";
  const indent = lines[at].search(/\S/);
  let end = lines.length;
  for (let i = at + 1; i < lines.length; i++) {
    if (
      lines[i].trim() !== "" &&
      lines[i].search(/\S/) <= indent &&
      !lines[i].trimStart().startsWith("#")
    ) {
      end = i;
      break;
    }
  }
  return lines.slice(at, end).join("\n");
}

test("ci.yml: the test lanes fetch origin/master whatever the PR's base_ref is (stacked PRs)", () => {
  const ci = workflows.find((w) => w.file === "ci.yml").text;
  const step = stepBlock(ci, "Fetch base ref (test lanes)");
  assert.ok(step, "the 'Fetch base ref (test lanes)' step exists");
  assert.match(
    step,
    /refs\/heads\/\$\{BASE_REF\}:refs\/remotes\/origin\/\$\{BASE_REF\}/,
    "still fetches the PR's own base",
  );
  assert.match(
    step,
    /refs\/heads\/master:refs\/remotes\/origin\/master/,
    "also fetches master by name",
  );
  // the master fetch must not be conditional on BASE_REF being master (that is the bug shape: skipped = missing)
  assert.doesNotMatch(step, /if \[ "\$BASE_REF" = master \]/);
});

test("the stepBlock helper reads one step and stops at the next", () => {
  const text =
    "    steps:\n      - name: A\n        run: a\n      # note\n      - name: B\n        run: b\n";
  assert.equal(stepBlock(text, "A").includes("run: b"), false);
  assert.ok(stepBlock(text, "B").includes("run: b"));
  assert.equal(stepBlock(text, "C"), "");
});

test("db-migrations.yml: the replay job's api build sets a 4096 MB heap (OOM at ~2.0 GB, exit 134)", () => {
  const wf = workflows.find((w) => w.file === "db-migrations.yml").text;
  const step = stepBlock(wf, "Build the api");
  assert.ok(step, "the 'Build the api' step exists");
  assert.match(step, /npm run build -w apps\/api/);
  assert.match(step, /NODE_OPTIONS:\s*--max-old-space-size=4096\b/);
});

// W-3450: a gap in the shard list, or a closing job that forgives a shard, would skip DB specs with a green check.
test("db-migrations.yml: the shards are 1..n, and the required check fails unless every shard succeeded", () => {
  const wf = workflows.find((w) => w.file === "db-migrations.yml").text.replace(/\r\n/g, "\n");
  const shards = JSON.parse(/^ {8}shard: (\[.*\])$/m.exec(wf)[1]);
  assert.deepEqual(
    shards,
    shards.map((_, i) => i + 1),
  );
  assert.match(wf, /RF_DB_LANE_SHARD: \$\{\{ matrix\.shard \}\}\/\$\{\{ strategy\.job-total \}\}/);
  assert.doesNotMatch(wf, /continue-on-error/);
  const closing = wf.slice(wf.indexOf("\n  replay:\n"));
  assert.match(
    closing,
    /name: Replay migrations on a fresh database\n {4}needs: \[replay-shard\]\n/,
  );
  assert.match(closing, /if: "!cancelled\(\) && /); // runs after a failed shard too
  assert.match(closing, /RESULT: \$\{\{ needs\.replay-shard\.result \}\}/);
  assert.match(closing, /test "\$RESULT" = success\s*$/);
});

// D0 (hygiene panel 2026-12-02, step 1): GitHub's refs/pull/N/merge can be stale when a run starts (run
// 46827444109 tested 62ee771a50, 47 commits behind master), so CI builds the PR tree itself: resolve merges
// the head into the base branch as fetched at run start and every other job rebuilds that one commit.
// scripts/ci/tested-merge.test.mjs pins the details and runs the merge script on a real repository.
test("no job reads refs/pull/*/merge; the PR tree is head merged into master fetched at run start", () => {
  const ci = workflows.find((w) => w.file === "ci.yml").text;
  const code = ci
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.doesNotMatch(code, /refs\/pull\/[^\s"']*\/merge|merge_commit_sha/);
  // resolve: the PR head with full history (every branch fetched now), merged into origin/<base>.
  const resolve = stepBlock(ci, "Resolve the tested merge");
  assert.match(
    resolve,
    /BASE=\$\(git rev-parse --verify "refs\/remotes\/origin\/\$\{BASE_REF\}\^\{commit\}"\)/,
  );
  assert.match(resolve, /bash -c "\$RF_TESTED_MERGE"/);
  assert.match(ci, /ref: \$\{\{ github\.event\.pull_request\.head\.sha \|\| github\.sha \}\}/);
  // every other checkout of a pull_request job takes the head and rebuilds resolve's merge on top.
  const checkouts = [...code.matchAll(/^ {10}ref: (.+)$/gm)].map((m) => m[1].trim());
  for (const ref of checkouts)
    assert.ok(
      /pull_request\.head\.sha \|\| github\.sha|outputs\.head \|\| needs\.\w+\.outputs\.sha|deployment\.sha|default_branch/.test(
        ref,
      ),
      `a checkout of ${ref} is neither the PR head (plus the tested merge) nor an e2e ref`,
    );
  assert.equal(
    (code.match(/run: bash -c "\$RF_TESTED_MERGE"/g) ?? []).length,
    3,
    "lanes, Parity, Verify",
  );
});

test("I-249: repo-hygiene is a weekly read-only report: no write permission, no delete, close or comment", () => {
  const w = workflows.find((x) => x.file === "repo-hygiene.yml");
  assert.ok(w, "repo-hygiene.yml is missing");
  assert.match(w.text, /^ {4}- cron: "0 6 \* \* 1"/m, "weekly, Monday 06:00 UTC");
  assert.match(w.text, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(w.text, /^ {2}(push|pull_request(_target)?):/m, "schedule and dispatch only");
  assert.match(w.text, /^permissions:\n {2}contents: read\n {2}pull-requests: read\n/m);
  assert.doesNotMatch(w.text, /: write\b/, "no write permission");
  assert.match(w.text, /janitor\.mjs --stale-branches --md >> "\$GITHUB_STEP_SUMMARY"/);
  assert.match(w.text, /timeout-minutes: [1-5]\b/, "one cheap job");
  assert.equal((w.text.match(/^ {2}\w[\w-]*:\n {4}name:/gm) ?? []).length, 1, "exactly one job");
  assert.doesNotMatch(w.text, /npm (ci|install)/, "no installs");
  // Executable lines only (the header comment names what the job never does).
  const code = w.text
    .split("\n")
    .filter((l) => !/^\s*#/.test(l))
    .join("\n");
  assert.doesNotMatch(
    code,
    /branch -[dD]\b|push\s+(\S+\s+)?--delete|worktree remove|update-ref -d|remote prune|gh pr (close|comment|edit)|gh api\b.*-X\s*(DELETE|POST|PATCH)/,
  );
});
