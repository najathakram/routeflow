// One tick: next PR -> (carry | capture -> judge) -> post -> tear down. Scheduling a tick is host setup, not in this PR.
// Env on the host: BETA_LOGIN_USER / BETA_LOGIN_PASS (the local seed's test admin), BETA_SEED_MAP (default scripts/beta/seed-map.json).
import { spawnSync } from "node:child_process";
import { readFileSync, existsSync, mkdirSync, appendFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { LABELS, REPO, BETA_JUDGE_MODEL, BETA_BASE_URL } from "./config.mjs";
import { assertWidthCoverage, parseRows, validateRows } from "./rows.mjs";
import { capture, assertLogin } from "./capture.mjs";
import { judge } from "./judge.mjs";
import { runLine, carryLine, post } from "./post.mjs";
import { runTag } from "./harness-state.mjs";
import { carryOrRerun } from "./queue.mjs";
import { runRecord, allowCarry } from "./record.mjs";
import { mergeCommit } from "./merge-ref.mjs";
import {
  must,
  judgeCommand,
  runnerResult,
  removeTree,
  treePathFor,
  pruneArgs,
  serialBuildCommands,
  platformAdminSeed,
} from "./run-next-steps.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const sh = (cmd, args, o = {}) =>
  spawnSync(cmd, args, {
    encoding: "utf8",
    shell: process.platform === "win32" && cmd === "npm",
    ...o,
  });
const gh = (args, input) => sh("gh", args, { input });

let pruneHelp; // `docker builder prune --help`, probed once per process
// Opt-in (BETA_PRUNE_RESERVED, e.g. "4gb"): cap the Docker build cache after teardown. Never fails the tick.
function pruneBuildCache(env = process.env) {
  const v = String(env.BETA_PRUNE_RESERVED ?? "").trim();
  if (!v) return;
  try {
    pruneHelp ??= (() => {
      const h = sh("docker", ["builder", "prune", "--help"]);
      return `${h.stdout ?? ""}${h.stderr ?? ""}`;
    })();
    const args = pruneArgs(v, pruneHelp);
    if (!args)
      return console.error(`beta: BETA_PRUNE_RESERVED="${v}" is not digits + b/kb/mb/gb: no prune`);
    const r = sh("docker", args);
    if (r.status !== 0)
      console.error(
        `beta: build-cache prune failed: ${String(r.stderr || r.error?.code || r.status).trim()}`,
      );
  } catch (e) {
    console.error(`beta: build-cache prune failed: ${e.message}`);
  }
}

function lastBetaPass(comments, n) {
  const re = new RegExp(`^BETA · #${n} at ([0-9a-f]{40}).* · PASS`);
  const hits = comments.map((c) => re.exec(c.body)?.[1]).filter(Boolean);
  return hits.at(-1) ?? null;
}

/** opts: { dryRun, pr }. A dry run captures and judges one named PR and prints the would-be comment; it never labels or comments. */
export function tick(host, opts = {}) {
  assertLogin(process.env); // MF4: before any claim, so a missing login posts nothing and holds nothing
  const n = opts.dryRun
    ? String(opts.pr)
    : must(
        sh("node", [path.join(ROOT, "scripts/beta/queue.mjs"), "next", "--host", host]),
        "queue next",
      ).trim();
  if (!n) return { ran: false };
  try {
    return runPr(n, host, opts);
  } catch (e) {
    // MF3: a tick that throws after claiming must not hold the claim until the TTL.
    if (!opts.dryRun)
      gh([
        "pr",
        "edit",
        n,
        "-R",
        REPO,
        "--remove-label",
        `${LABELS.running}${host}`,
        "--add-label",
        LABELS.queued,
      ]);
    throw e;
  }
}

function runPr(n, host, opts) {
  const dry = !!opts.dryRun;
  const info = JSON.parse(
    must(gh(["pr", "view", n, "-R", REPO, "--json", "headRefOid,body,comments"]), "pr view"),
  );
  const head = info.headRefOid;
  const unclaim = () =>
    dry ? null : gh(["pr", "edit", n, "-R", REPO, "--remove-label", `${LABELS.running}${host}`]);
  const requeue = () =>
    dry
      ? null
      : gh([
          "pr",
          "edit",
          n,
          "-R",
          REPO,
          "--remove-label",
          `${LABELS.running}${host}`,
          "--add-label",
          LABELS.queued,
        ]);
  const comment = (t) =>
    dry
      ? console.log(`--- dry run: would post on #${n} ---
${t}`)
      : must(gh(["pr", "comment", n, "-R", REPO, "--body-file", "-"], t), "comment");
  const leak = (t) => {
    const f = path.join(os.tmpdir(), `beta-leak-${process.pid}.txt`);
    sh("node", ["-e", `require("fs").writeFileSync(process.argv[1], process.argv[2])`, f, t]);
    const r = sh("node", [path.join(ROOT, "scripts/leak-check.mjs"), "--text-file", f]);
    return { ok: r.status === 0, out: (r.stdout + r.stderr).trim() };
  };
  const headNow = () =>
    must(
      gh(["pr", "view", n, "-R", REPO, "--json", "headRefOid", "--jq", ".headRefOid"]),
      "head",
    ).trim();
  const deps = { leak, headNow, comment, unclaim, requeue };

  const old = lastBetaPass(info.comments, n);
  if (old && allowCarry({ dryRun: dry, noCarry: opts.noCarry })) {
    // MF2: the host checkout has neither commit yet; carryOrRerun fetches first and re-runs on any failure.
    const how = carryOrRerun(
      { n, old, head },
      {
        fetch: (ref) => sh("git", ["fetch", "-q", "origin", ref], { cwd: ROOT }).status === 0,
        diff: (a, b) =>
          must(sh("git", ["diff", "--name-only", a, b], { cwd: ROOT }), "diff")
            .split("\n")
            .filter(Boolean),
      },
    );
    if (how === "carry")
      return {
        ran: true,
        ...post({ n, head, line1: carryLine({ n, head, old }), findings: [] }, deps),
        kind: "carry",
      };
  }
  const rawRows = parseRows(info.body);
  if (!rawRows.length) {
    if (!dry) gh(["pr", "edit", n, "-R", REPO, "--add-label", LABELS.missing]);
    unclaim();
    return { ran: true, posted: false, reason: "no beta-captures block" };
  }
  const seedFile = process.env.BETA_SEED_MAP ?? path.join(ROOT, "scripts/beta/seed-map.json");
  let rows;
  try {
    rows = validateRows(
      rawRows,
      existsSync(seedFile) ? JSON.parse(readFileSync(seedFile, "utf8")) : {},
    );
    assertWidthCoverage(rows);
  } catch (e) {
    // An unknown seed token (or any bad row) is the PR author's to fix: label it, release the claim, name it in runs.jsonl.
    if (!dry) gh(["pr", "edit", n, "-R", REPO, "--add-label", LABELS.missing]);
    unclaim();
    return { ran: true, posted: false, reason: `bad rows: ${String(e.message).slice(0, 200)}` };
  }
  const built = mergeCommit({ n, head }, (a) => sh("git", a, { cwd: ROOT })); // the merge result CI tests
  const treeName = `beta-${n}-${head.slice(0, 10)}`;
  const tree = treePathFor(ROOT, treeName);
  const outDir = path.join(ROOT, "local-assets/beta", n, head);
  mkdirSync(outDir, { recursive: true });
  must(
    sh(
      "node",
      [path.join(ROOT, "scripts/fleet/session-tree.mjs"), treeName, "--at", built.sha, "--install"],
      { cwd: ROOT },
    ),
    "session-tree",
  );
  const tag = runTag(n, head);
  const HARNESS = path.join(ROOT, "scripts/beta/harness-state.mjs");
  let harnessStarted = false;
  try {
    const slug = "e2e-routeflow";
    const baseUrl = BETA_BASE_URL;
    const code = capture(
      { head, slug, baseUrl, rows, outDir },
      {
        install: () => {},
        up: () => {
          // Opt-in: one image at a time (parallel builds killed the 6 GiB VM's daemon); `up --build` then hits the cache.
          for (const [c, a] of serialBuildCommands(process.env.BETA_SERIAL_BUILD)) {
            must(sh(c, a, { cwd: tree }), "local:up");
          }
          must(sh("npm", ["run", "local:up"], { cwd: tree }), "local:up");
        },
        proofStack: () =>
          sh("npm", ["run", "local:proof-stack"], {
            cwd: tree,
            env: { ...process.env, PROOF_STACK_REQUIRE: head },
          }),
        seed: () => {
          must(sh("npm", ["run", "local:seed"], { cwd: tree }), "local:seed");
          // local:seed makes only the "test" tenant; e2e-routeflow and the fixture keys come from e2e-seed.js (compose DB via --db).
          must(
            sh(
              "node",
              ["scripts/local-env.mjs", "--db", "--", "node apps/api/scripts/e2e-seed.js"],
              { cwd: tree },
            ),
            "e2e-seed",
          );
          for (const [c, a] of platformAdminSeed(rows)) must(sh(c, a, { cwd: tree }), "local:sa");
        },
        resolveRows: (rs) => {
          // Ids are DB-generated: after local:seed, look each stable key up through the local API (fails loud, naming the key).
          const f = path.join(outDir, "rows.json");
          writeFileSync(f, JSON.stringify(rs));
          const r = sh("node", [path.join(ROOT, "scripts/beta/seed-resolve.mjs"), f], {
            cwd: tree,
          });
          if (r.status !== 0) throw new Error(`seed resolve: ${String(r.stderr).trim()}`);
          // W-1860/W-1859: record this run's starting drafts, restrict the fixture product if a row needs it.
          harnessStarted = true;
          must(
            sh("node", [HARNESS, "begin", outDir, tag, f], { cwd: tree }),
            "harness state begin",
          );
          return JSON.parse(r.stdout);
        },
        runner: ({ rows: rs }) => {
          const spec = path.join(outDir, "spec.json");
          sh("node", [
            "-e",
            `require("fs").writeFileSync(process.argv[1], process.argv[2])`,
            spec,
            JSON.stringify({ rows: rs, outDir, baseUrl, slug }),
          ]);
          return runnerResult(
            sh("node", [path.join(ROOT, "scripts/beta/runner.mjs"), spec], { cwd: tree }),
            outDir,
          );
        },
      },
    );
    if (code === 3) {
      requeue();
      return {
        ran: true,
        posted: false,
        reason: "stale image",
        built: built.kind,
        builtSha: built.sha,
      };
    }
    const flow = readFileSync(path.join(outDir, "flow.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    const manifest = { head, host, rows: rows.map((r) => r.name) };
    writeFileSync(path.join(outDir, "manifest.json"), JSON.stringify(manifest));
    const prompt = readFileSync(path.join(ROOT, "scripts/beta/judge-prompt.md"), "utf8");
    const spawn = (model, input) => {
      const j = judgeCommand(process.platform, model);
      return must(sh(j.cmd, j.args, { input, cwd: outDir, shell: j.shell }), "judge");
    };
    const res = judge({ flow, manifest, dir: outDir, spawn, prompt, model: BETA_JUDGE_MODEL });
    return {
      ran: true,
      ...post(
        {
          n,
          head,
          line1: runLine({ n, head, host, verdict: res.verdict, built }),
          findings: res.findings,
          dir: outDir,
        },
        deps,
      ),
      verdict: res.verdict,
      built: built.kind,
      builtSha: built.sha,
    };
  } finally {
    // Undo this run's drafts and restriction while the API is still up. A failure is logged, never fails the tick.
    if (harnessStarted) {
      const e = sh("node", [HARNESS, "end", outDir, tag], { cwd: tree });
      if (e.status !== 0)
        console.error(`beta: harness state end failed: ${String(e.stderr).trim()}`);
    }
    sh("npm", ["run", "local:down"], { cwd: tree });
    pruneBuildCache();
    removeTree((a) => sh("git", a, { cwd: ROOT }), tree); // the tree this tick made, only
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const arg = (k) => process.argv[process.argv.indexOf(k) + 1];
  const host = arg("--host");
  const dryRun = process.argv.includes("--dry-run");
  let out;
  try {
    if (dryRun && !arg("--pr")) throw new Error("--dry-run needs --pr <N>");
    out = tick(host, {
      dryRun,
      pr: arg("--pr"),
      noCarry: process.argv.includes("--no-carry"),
    });
  } catch (e) {
    out = { ran: true, error: String(e.message ?? e).slice(0, 300) };
  }
  mkdirSync(path.join(ROOT, "local-assets/beta"), { recursive: true });
  appendFileSync(
    path.join(ROOT, "local-assets/beta/runs.jsonl"),
    JSON.stringify(runRecord(out, { host, dryRun, at: new Date().toISOString() })) + "\n",
  );
  process.exit(out.error ? 1 : 0);
}
