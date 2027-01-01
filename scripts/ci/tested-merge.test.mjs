// node --test scripts/ci/tested-merge.test.mjs
//
// The tree a pull_request run tests is a merge CI builds ITSELF, never GitHub's refs/pull/N/merge
// (2026-12-02). Twice in one morning GitHub handed CI a stale merge: a reopened event carried the merge
// built before the close, and an idle PR's merge stayed on an old master, so #4742, #4660 and #4712
// ran on a master that lacked the fixes they needed (and on the ci.yml from before #4796). So:
//   - the resolve job checks out the PR head with full history, takes the base branch AS FETCHED AT RUN
//     START, and merges the head into it with RF_TESTED_MERGE (fixed identity and dates);
//   - every other pull_request job checks out the head and rebuilds the same merge with the same script,
//     failing if its sha differs from resolve's;
//   - a conflict fails clean, and the log carries "Merge <head> into <base>" (verdicts.mjs testedBase).
// Pure text checks on ci.yml plus a real-git run of the script; no YAML package, no install.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";

const CI = fs
  .readFileSync(new URL("../../.github/workflows/ci.yml", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");
const LINES = CI.split("\n");
/** ci.yml without its comment lines (the comments may name what the code must not do). */
const CODE = LINES.filter((l) => !/^\s*#/.test(l)).join("\n");

/** The text of one top-level job (`  <id>:` up to the next job at the same indent). */
function job(id) {
  const start = LINES.findIndex((l) => l === `  ${id}:`);
  assert.ok(start > 0, `job ${id} exists`);
  let end = start + 1;
  while (end < LINES.length && !/^ {2}[a-z0-9_-]+:\s*$/.test(LINES[end]) && !/^\S/.test(LINES[end]))
    end++;
  return LINES.slice(start, end).join("\n");
}
const jobIds = () =>
  [...CI.slice(CI.indexOf("\njobs:\n")).matchAll(/^ {2}([a-z0-9_-]+):\s*$/gm)].map((m) => m[1]);
/** The `if:` of a job, folded to one line. */
const jobIf = (text) =>
  (/^ {4}if: >?\s*\n?((?:.*\n)*?)(?=^ {4}[a-z-]+:)/m.exec(text + "\n    end:")?.[1] ?? "")
    .replace(/\s+/g, " ")
    .trim();
/** Steps of a job: each `      - ` block. */
const steps = (text) => text.split(/(?=^ {6}- )/m).filter((s) => /^ {6}- /.test(s));
const isCheckout = (s) => s.includes("actions/checkout@");
const refOf = (s) => /^ {8,10}ref: (.+)$/m.exec(s)?.[1].trim();

/** Jobs that run on a pull_request event: the tree they test is the question. */
const PR_JOBS = () => jobIds().filter((id) => jobIf(job(id)).includes("'pull_request'"));
/** Where each pull_request job reads the resolved shas from. */
const SOURCE = { lanes: "resolve", parity: "resolve", verify: "lanes" };

test("the pull_request jobs are resolve, lanes, Verify and Parity", () => {
  assert.deepEqual(PR_JOBS().sort(), ["lanes", "parity", "resolve", "verify"]);
});

test("no pull_request job checks out GitHub's merge (refs/pull/*/merge, github.sha or its sha)", () => {
  for (const id of PR_JOBS())
    for (const s of steps(job(id)).filter(isCheckout)) {
      const ref = refOf(s);
      assert.ok(ref, `${id}: a checkout with no ref checks out github.sha, GitHub's merge:\n${s}`);
      assert.doesNotMatch(ref, /refs\/pull|merge_commit_sha/, `${id} checks out ${ref}`);
      if (id === "resolve")
        assert.equal(
          ref,
          "${{ github.event.pull_request.head.sha || github.sha }}",
          `resolve: ${ref}`,
        );
      else
        assert.equal(
          ref,
          `\${{ needs.${SOURCE[id]}.outputs.head || needs.${SOURCE[id]}.outputs.sha }}`,
          `${id} must check out the PR head (and rebuild the merge), not ${ref}`,
        );
    }
});

test("every pull_request checkout fetches full history on a PR (the merge needs the merge base)", () => {
  for (const id of PR_JOBS())
    for (const s of steps(job(id)).filter(isCheckout)) {
      const depth = /^ {10}fetch-depth: (.+)$/m.exec(s)?.[1].trim();
      const want =
        id === "resolve"
          ? "${{ fromJSON(github.event_name == 'pull_request' && '0' || '1') }}"
          : `\${{ fromJSON(needs.${SOURCE[id]}.outputs.base != '' && '0' || '1') }}`;
      assert.equal(depth, want, `${id} checkout fetch-depth`);
      assert.doesNotMatch(s, /sparse-checkout/, `${id}: a sparse checkout cannot merge`);
    }
});

test("every pull_request job builds the tested merge right after its checkout, with RF_TESTED_MERGE", () => {
  for (const id of PR_JOBS()) {
    const all = steps(job(id));
    for (let i = 0; i < all.length; i++) {
      if (!isCheckout(all[i])) continue;
      const next = all[i + 1] ?? "";
      assert.match(
        next,
        /^ {8}run: \|?\s*\n?(?:.*\n)*.*bash -c "\$RF_TESTED_MERGE"/m,
        `${id}:\n${next}`,
      );
      if (id === "resolve") {
        assert.match(next, /^ {10}EVENT_NAME: \$\{\{ github\.event_name \}\}$/m);
        assert.match(next, /^ {10}HEAD_SHA: \$\{\{ github\.event\.pull_request\.head\.sha \}\}$/m);
        assert.match(next, /^ {10}BASE_REF: \$\{\{ github\.base_ref \}\}$/m);
        assert.match(
          next,
          /refs\/remotes\/origin\/\$\{BASE_REF\}/,
          "base = the branch as fetched now",
        );
        assert.doesNotMatch(
          next,
          /^ {10}WANT:/m,
          "resolve makes the merge; it has nothing to match",
        );
      } else {
        const src = SOURCE[id];
        assert.match(next, new RegExp(`^ {8}if: needs\\.${src}\\.outputs\\.base != ''$`, "m"), id);
        for (const [k, out] of [
          ["BASE", "base"],
          ["HEAD_SHA", "head"],
          ["WANT", "sha"],
        ])
          assert.match(
            next,
            new RegExp(`^ {10}${k}: \\$\\{\\{ needs\\.${src}\\.outputs\\.${out} \\}\\}$`, "m"),
            `${id} sets ${k} from needs.${src}.outputs.${out}`,
          );
      }
    }
  }
});

test("resolve hands sha, base and head to lanes and Parity; lanes hand them on to Verify", () => {
  const r = job("resolve");
  for (const k of ["sha", "base", "head"])
    assert.match(
      r,
      new RegExp(`^ {6}${k}: \\$\\{\\{ steps\\.resolve\\.outputs\\.${k} \\}\\}$`, "m"),
    );
  for (const k of ["sha", "base", "head"])
    assert.match(
      job("lanes"),
      new RegExp(`^ {6}${k}: \\$\\{\\{ needs\\.resolve\\.outputs\\.${k} \\}\\}$`, "m"),
    );
  assert.match(job("lanes"), /^ {4}needs: resolve\s*$/m);
  assert.match(job("parity"), /^ {4}needs: resolve\s*$/m);
});

test("nothing in ci.yml reads GitHub's PR merge or fetches the tested sha by name", () => {
  assert.doesNotMatch(CODE, /merge_commit_sha|resolve-merge\.mjs/);
  assert.doesNotMatch(CODE, /refs\/pull\/[^\s"']*\/merge/);
  // The merge exists only on the runner that built it: `git fetch origin <it>` cannot find it.
  assert.doesNotMatch(CODE, /git fetch[^\n]*(TESTED_SHA|outputs\.sha)/);
  assert.doesNotMatch(CODE, /TESTED_SHA/);
});

test("Parity logs the tested base in the line verdicts.mjs testedBase reads", () => {
  // scripts/fleet/verdicts.mjs greps the Parity log for `Merge <head> into <40-hex base>`.
  assert.match(script(), /echo "HEAD is now at \$\{sha:0:7\} Merge \$HEAD_SHA into \$BASE"/);
});

// ─── RF_TESTED_MERGE itself, on a real repository ──────────────────────────────────────────────────
/** The script text from ci.yml's workflow-level env (a `|` block under `  RF_TESTED_MERGE:`). */
function script() {
  const start = LINES.findIndex((l) => /^ {2}RF_TESTED_MERGE: \|\s*$/.test(l));
  assert.ok(start > 0, "ci.yml sets RF_TESTED_MERGE in the workflow env");
  const out = [];
  for (let i = start + 1; i < LINES.length && (LINES[i] === "" || LINES[i].startsWith("    ")); i++)
    out.push(LINES[i].slice(4));
  return out.join("\n").trimEnd() + "\n";
}

// An empty global config (os.devNull is not a file git can open on Windows).
const EMPTY_CONFIG = path.join(
  fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-cfg-")),
  "gitconfig",
);
fs.writeFileSync(EMPTY_CONFIG, "");
// The shared scrub first: a hook-exported GIT_DIR / GIT_WORK_TREE would point these fixture repos at the real one.
const ISOLATED = {
  ...scrubbedGitEnv(),
  GIT_CONFIG_GLOBAL: EMPTY_CONFIG,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "t",
  GIT_AUTHOR_EMAIL: "t@example.invalid",
  GIT_COMMITTER_NAME: "t",
  GIT_COMMITTER_EMAIL: "t@example.invalid",
  GITHUB_OUTPUT: "",
};
function git(cwd, ...args) {
  const r = spawnSync("git", args, { cwd, env: ISOLATED, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(cwd, file, text, msg) {
  fs.writeFileSync(path.join(cwd, file), text);
  git(cwd, "add", file);
  git(cwd, "-c", "commit.gpgsign=false", "commit", "-q", "-m", msg);
  return git(cwd, "rev-parse", "HEAD");
}
function run(cwd, env) {
  const r = spawnSync("bash", ["-c", script()], {
    cwd,
    env: { ...ISOLATED, BASE_REF: "master", ...env },
    encoding: "utf8",
  });
  return { code: r.status, out: r.stdout + r.stderr };
}

/** origin: a.txt on master, a PR branch that edits b.txt, then master moves on. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "tested-merge-"));
  const origin = path.join(root, "origin");
  fs.mkdirSync(origin);
  git(origin, "init", "-q", "-b", "master");
  commit(origin, "a.txt", "one\n", "base");
  git(origin, "checkout", "-q", "-b", "pr");
  const head = commit(origin, "b.txt", "pr\n", "pr change");
  git(origin, "checkout", "-q", "master");
  const base = commit(origin, "a.txt", "one\ntwo\n", "master moves");
  const clone = (name) => {
    const dir = path.join(root, name);
    git(root, "clone", "-q", origin, dir);
    git(dir, "checkout", "-q", "--detach", head);
    return dir;
  };
  return { root, origin, head, base, clone };
}

test("RF_TESTED_MERGE: merges head into the base, logs it, and hands sha, base and head on", () => {
  const f = fixture();
  const dir = f.clone("resolve");
  const outFile = path.join(f.root, "out.txt");
  const r = run(dir, { BASE: f.base, HEAD_SHA: f.head, GITHUB_OUTPUT: outFile });
  assert.equal(r.code, 0, r.out);
  const sha = git(dir, "rev-parse", "HEAD");
  assert.equal(git(dir, "log", "-1", "--format=%P"), `${f.base} ${f.head}`);
  assert.equal(git(dir, "log", "-1", "--format=%s"), `Merge ${f.head} into ${f.base}`);
  assert.match(
    r.out,
    new RegExp(`HEAD is now at ${sha.slice(0, 7)} Merge ${f.head} into ${f.base}`),
  );
  assert.equal(fs.readFileSync(outFile, "utf8"), `sha=${sha}\nbase=${f.base}\nhead=${f.head}\n`);
});

test("RF_TESTED_MERGE: another runner rebuilds the identical sha later (fixed identity and dates)", async () => {
  const f = fixture();
  const a = f.clone("a");
  assert.equal(run(a, { BASE: f.base, HEAD_SHA: f.head }).code, 0);
  const want = git(a, "rev-parse", "HEAD");
  await new Promise((ok) => setTimeout(ok, 1100)); // a different wall-clock second
  const b = f.clone("b");
  const r = run(b, { BASE: f.base, HEAD_SHA: f.head, WANT: want });
  assert.equal(r.code, 0, r.out);
  assert.equal(git(b, "rev-parse", "HEAD"), want);
});

test("RF_TESTED_MERGE: a runner whose git config changes merges still rebuilds the identical sha (R-904)", () => {
  const f = fixture();
  const a = f.clone("plain");
  assert.equal(run(a, { BASE: f.base, HEAD_SHA: f.head }).code, 0);
  const want = git(a, "rev-parse", "HEAD");
  // merge.log appends a shortlog to the message; i18n.commitEncoding writes an encoding header.
  const cfg = path.join(f.root, "runner.gitconfig");
  fs.writeFileSync(
    cfg,
    "[merge]\n\tlog = true\n\trenames = false\n\tverifySignatures = true\n[i18n]\n\tcommitEncoding = ISO-8859-1\n[rerere]\n\tenabled = true\n",
  );
  const b = f.clone("configured");
  const r = run(b, { BASE: f.base, HEAD_SHA: f.head, WANT: want, GIT_CONFIG_GLOBAL: cfg });
  assert.equal(r.code, 0, r.out);
  assert.equal(git(b, "rev-parse", "HEAD"), want);
  assert.equal(git(b, "log", "-1", "--format=%B"), `Merge ${f.head} into ${f.base}`);
});

test("RF_TESTED_MERGE: a rebuilt sha that differs from resolve's fails loud", () => {
  const f = fixture();
  const r = run(f.clone("c"), { BASE: f.base, HEAD_SHA: f.head, WANT: "0".repeat(40) });
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, /::error title=Tested merge::rebuilt [0-9a-f]{40} but resolve made 0{40}/);
});

test("RF_TESTED_MERGE: a conflict with the base fails clean and names both shas", () => {
  const f = fixture();
  git(f.origin, "checkout", "-q", "pr");
  const head = commit(f.origin, "a.txt", "one\nconflict\n", "pr edits a.txt too");
  git(f.origin, "checkout", "-q", "master");
  const dir = f.clone("d");
  git(dir, "checkout", "-q", "--detach", head);
  const r = run(dir, { BASE: f.base, HEAD_SHA: head });
  assert.equal(r.code, 1, r.out);
  assert.match(
    r.out,
    new RegExp(
      `::error title=Tested merge::head ${head} does not merge cleanly into master ${f.base}`,
    ),
  );
  assert.equal(git(dir, "status", "--porcelain"), "", "the merge was aborted");
});

// ─── W-2844: the migration replay lane builds the same tested merge ─────────────────────────────────
const REPLAY = fs
  .readFileSync(new URL("../../.github/workflows/db-migrations.yml", import.meta.url), "utf8")
  .replace(/\r\n/g, "\n");
const replayJob = (id) =>
  REPLAY.split(/^(?= {2}[a-z0-9_-]+:\n)/m).find((t) => t.startsWith(`  ${id}:\n`)) ?? "";

test("db-migrations reads RF_TESTED_MERGE out of ci.yml, whole and unchanged (W-2844)", () => {
  const program = /^ {2}RF_MERGE_AWK: '(.+)'$/m.exec(REPLAY)?.[1];
  assert.ok(program, "db-migrations.yml sets RF_MERGE_AWK");
  const r = spawnSync("awk", [program], { input: CI, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trimEnd(), script().trimEnd());
  assert.equal(REPLAY.match(/awk "\$RF_MERGE_AWK" \.github\/workflows\/ci\.yml/g)?.length, 2);
  assert.equal(REPLAY.match(/test -n "\$script"/g)?.length, 2, "an empty script must not pass");
});

test("db-migrations: one resolve; every shard rebuilds its sha and lints against its base (W-2844)", () => {
  const resolve = replayJob("resolve");
  for (const k of ["sha", "base", "head"])
    assert.ok(resolve.includes(`      ${k}: \${{ steps.resolve.outputs.${k} }}\n`), `output ${k}`);
  assert.match(
    resolve,
    /refs\/remotes\/origin\/\$\{BASE_REF\}/,
    "base = the branch as fetched now",
  );
  const shard = replayJob("replay-shard");
  assert.match(shard, /^ {4}needs: resolve$/m);
  const all = steps(shard);
  const at = all.findIndex(isCheckout);
  assert.equal(refOf(all[at]), "${{ needs.resolve.outputs.head || github.sha }}");
  assert.match(all[at], /^ {10}fetch-depth: 0$/m);
  const next = all[at + 1];
  assert.match(next, /^ {8}if: needs\.resolve\.outputs\.base != ''$/m, next);
  for (const [k, out] of [
    ["BASE", "base"],
    ["HEAD_SHA", "head"],
    ["WANT", "sha"],
  ])
    assert.ok(next.includes(`          ${k}: \${{ needs.resolve.outputs.${out} }}\n`), k);
  // the range is <base>...HEAD: the PR's event base would count master's newer migrations as the PR's own
  assert.ok(
    shard.includes(
      `--base "\${{ needs.resolve.outputs.base || github.event.pull_request.base.sha || 'origin/master' }}"`,
    ),
  );
});

test("the replay database's password is not a word the log would blank everywhere (W-1190)", () => {
  const password = /^ {10}POSTGRES_PASSWORD: (\S+)$/m.exec(REPLAY)?.[1];
  assert.ok(password && !/^(test|pass|password|postgres|secret)$/i.test(password), password);
  const urls = [...REPLAY.matchAll(/postgresql:\/\/test:([^@]+)@localhost/g)].map((m) => m[1]);
  assert.equal(urls.length, 3);
  assert.deepEqual([...new Set(urls)], [password]);
});
