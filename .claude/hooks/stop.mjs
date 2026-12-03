#!/usr/bin/env node
/**
 * Stop gate — fast, changed-files-only checks (monorepo-safe, < 10s).
 *
 * Gate 1 — formatting: `prettier --check` on the changed/untracked TS/JS
 * source files only. Blocks turn close (exit 2) with a fix list if any are
 * unformatted.
 *
 * Gate 2 — code-map freshness: CLAUDE.md requires `.claude/code-map/` to be
 * updated surgically with every code change, in every session. Only runs when
 * `.claude/code-map/_meta.json` exists (repos/worktrees with no map yet are
 * never blocked). Blocks when
 * (a) this session has uncommitted code changes but no code-map change, or
 * (b) commits since the last commit that touched `.claude/code-map/` (found
 *     via `git log -1 -- <HAND_MAP_PATHSPECS>`, NOT by reading `_meta.json`'s
 *     content) touched code without any of them touching the map (drift left
 *     behind by an earlier session).
 * "The map" is the HAND-written map only (isHandMapPath,
 * scripts/lib/bookkeeping-trailer.mjs): the fleet job's generated/** and
 * _meta.json never satisfy (a) or re-anchor (b).
 * Test/spec files (`*.spec.ts`, `*.test.ts`, `__tests__/`) don't count as
 * "code" for either gate — they don't need a map entry of their own.
 *
 * Gate 3 — lesson capture: CLAUDE.md's lessons-learned routine requires every
 * bug fix to leave a rule behind in `.claude/lessons/`. Only runs when
 * `.claude/lessons/LESSONS.md` exists. Blocks when bug-fix-shaped work left the
 * register untouched — (a) a fix/* branch with uncommitted code changes, or
 * (b) conventional `fix:` commits landed after the last commit that touched
 * `.claude/lessons/` (self-anchoring like Gate 2b). Any change under
 * `.claude/lessons/` — including a bare `_meta.json` updatedAt bump, the
 * "no transferable lesson" acknowledgement — silences both.
 *
 * Derived counters (owner ruling 2026-09-14): both gates key on the FILE
 * PATH prefix (`.claude/code-map/…`, `.claude/lessons/…`), never on
 * `_meta.json`'s mtime or field values — an entry added to LESSONS.md or a
 * row edited in an area file already satisfies its gate on its own.
 * `_meta.json`'s `mappedSha`/`generatedAt`/`nextId`/`activeCount`/
 * `archivedCount` are now derived, informational fields (see
 * `scripts/validate-code-map.mjs` § "mappedSha freshness" and
 * `scripts/validate-lessons.mjs` § "Counters") — bumping them is never
 * required to pass either gate, only to keep them from warning.
 *
 * Why prettier-only (no eslint here): ESLint flat config resolves from the
 * current working directory, and this repo has NO root eslint.config — eslint
 * only runs per-workspace via `npm run lint` / Turbo. tsc is likewise excluded
 * (too slow/fragile per-file with Prisma); type-checks live in the pre-push hook.
 */
import { execSync, spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  registryMissingMessage,
  registryMode,
  registryRoot,
  registrySource,
  syncStatePath,
} from "../../scripts/lib/registry-root.mjs";
import { scrubbedGitEnv } from "../../scripts/lib/check-git-hooks.mjs";
import {
  HAND_MAP_PATHSPECS,
  branchCommitMessages,
  hasBookkeepingTrailer,
  isHandMapPath,
} from "../../scripts/lib/bookkeeping-trailer.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

recordFireOnExit("stop");

// The register location comes from the one contract module. In clone mode the register is a
// separate git repo: Gate 4 only reports its lag and Gate 5 reads it through CLONE_DIR.
const CLONE_MODE = registryMode() === "clone";
const REGISTER = registrySource().prefix;
const CLONE_DIR = registrySource().repoDir;
const CLONE_REF = registrySource().ref;

// Invoke prettier directly via node — this repo's root has no node_modules/.bin
// shim, so `npx prettier` fails on Windows. Fall back to npx where the shim exists.
function prettierCli() {
  const local = "node_modules/prettier/bin/prettier.cjs";
  return existsSync(local) ? `node "${local}"` : "npx prettier";
}

// Human age string for the R6 usage guard below — "45s"/"12m"/"3h"/"2d".
function formatAge(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

function sh(cmd) {
  try {
    return { code: 0, out: execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
}

// B470: a lane worktree's stop hook running the registry sync (against that
// lane's own, possibly stale or racing, local state) is how a record's body
// got re-rendered from scratch and its History wiped. `--git-dir` is
// per-worktree (a linked worktree's is `<main>/.git/worktrees/<name>`);
// `--git-common-dir` always resolves to the ONE shared `.git` every
// worktree of the same repo points at. They resolve to the same path only
// in the main checkout — comparing the raw strings would false-negative
// whenever one comes back relative (".git") and the other absolute, so
// both are resolved to absolute paths first. Gate 4 below runs `sync` only
// when this is true — a lane tree (`.claude/worktrees/*`, a sibling
// `rf-*` checkout, anything not the main checkout) never runs it, and
// neither does the main checkout itself unless it is actually on `master`.
function isMainCheckoutOnMaster() {
  const gitDir = sh("git rev-parse --git-dir").out.trim();
  const commonDir = sh("git rev-parse --git-common-dir").out.trim();
  if (!gitDir || !commonDir || resolve(gitDir) !== resolve(commonDir)) return false;
  const branch = sh("git rev-parse --abbrev-ref HEAD").out.trim();
  return branch === "master";
}

// Gate 2(b) on master (hygiene, lead 12-03 05:28Z): any checkout whose HEAD branch is master/main, or whose HEAD is
// the origin/master tip (a detached tree cut there), only REPORTS committed map drift. Builder branches still block.
function atMasterTip() {
  const branch = sh("git rev-parse --abbrev-ref HEAD").out.trim();
  if (branch === "master" || branch === "main") return true;
  const head = sh("git rev-parse HEAD").out.trim();
  const tip = sh("git rev-parse --verify --quiet refs/remotes/origin/master").out.trim();
  return /^[0-9a-f]{40}$/i.test(head) && head === tip;
}

// Bookkeeping Option B (owner ruling 2026-09-05): a code PR may defer the
// code-map/lessons update to a docs-only follow-up PR opened right after
// merge, by carrying this trailer on its HEAD commit. Gates 2 and 3 both
// treat the trailer as a satisfying condition instead of blocking.
// #4727 / R-677: HEAD, or the branch's newest non-merge commit, both among
// the commits NOT on origin/master (a "merge master" HEAD carries no trailer
// of its own, and master's squash commits must never lend theirs); a plain
// line match, never git's own trailer parser. One rule with pr-form:
// scripts/lib/bookkeeping-trailer.mjs.
const branchMessages = branchCommitMessages((args) => {
  const r = spawnSync("git", args, { encoding: "utf8" });
  return r.status === 0 ? r.stdout || "" : "";
});
const bookkeepingDeferred = hasBookkeepingTrailer(...branchMessages);

let changed = [];
try {
  // --diff-filter=d drops DELETED paths: prettier errors out with "No files
  // matching the pattern were found" on a path that no longer exists, which
  // failed the gate with an unfixable complaint (formatting was already clean).
  const tracked = execSync("git diff --name-only --diff-filter=d HEAD", { encoding: "utf8" });
  const untracked = execSync("git ls-files --others --exclude-standard", { encoding: "utf8" });
  changed = `${tracked}\n${untracked}`
    .split(/\r?\n/)
    .map((f) => f.trim())
    .filter(Boolean);
} catch {
  process.exit(0); // not a git repo / git unavailable — nothing to gate
}

const SKIP = /(node_modules|\.next|[/]dist[/]|[/]build[/]|[/]coverage[/]|\.turbo)/;
const source = changed.filter((f) => /\.(ts|tsx|js|jsx)$/.test(f) && !SKIP.test(f));

// ── Gate 1: formatting ────────────────────────────────────────────────────
if (source.length > 0) {
  const list = source.map((f) => `"${f}"`).join(" ");
  const res = sh(`${prettierCli()} --check ${list}`);

  if (res.code !== 0) {
    const detail = res.out.trim().split(/\r?\n/).slice(0, 25).join("\n");
    process.stderr.write(
      `Stop gate: unformatted source files. Run \`npm run format\` (or \`npx prettier --write\`):\n\n${detail}\n`,
    );
    process.exit(2); // block close; stderr is fed back to Claude to self-correct
  }
}

// ── Gate 2: code-map freshness ────────────────────────────────────────────
const norm = (f) => f.replace(/\\/g, "/");
const TEST_FILE = /(\.(spec|test)\.[tj]sx?$|(^|\/)__tests__\/)/;
const isCode = (f) =>
  /^(apps|packages|scripts)\/.*\.(ts|tsx|js|jsx|cjs|mjs|prisma)$/.test(norm(f)) &&
  !SKIP.test(f) &&
  !TEST_FILE.test(norm(f));
const isMap = isHandMapPath; // generated/** and _meta.json are the fleet job's, never a map update
const hasMap = existsSync(".claude/code-map/_meta.json");

const HOW_TO_FIX =
  "Surgically update the touched entries (.claude/code-map/INDEX.md → the area file: " +
  "api/web/mobile/packages.md) — that alone satisfies this gate. _meta.json's mappedSha/" +
  "generatedAt are derived/informational now (owner ruling 2026-09-14) and do NOT need a " +
  "bump here; `npm run code-map:stamp` refreshes them right before merging to master, where " +
  "a stale mappedSha is still an error.";

if (hasMap && bookkeepingDeferred) {
  console.log("Gate 2: bookkeeping deferred to the follow-up PR (trailer present)");
}

// (a) session-local: code changed in the working tree, map untouched
const uncommittedCode = changed.filter(isCode);
if (hasMap && uncommittedCode.length > 0 && !changed.some(isMap) && !bookkeepingDeferred) {
  const list = uncommittedCode.slice(0, 10).join("\n  ");
  process.stderr.write(
    `Stop gate: code changed but .claude/code-map/ was not updated (CLAUDE.md code-map routine; ` +
      `the hand-written map only: generated/** and _meta.json do not count).\n` +
      `${HOW_TO_FIX}\n\nChanged code files:\n  ${list}\n`,
  );
  process.exit(2);
}

// (b) committed drift: code committed AFTER the last commit that touched the
// map (any session's leftovers, not just this one's). Self-anchoring: the
// fixing commit touches the hand-written map and becomes the new anchor, and a
// commit carrying code + map together is always clean. An uncommitted
// code-map change counts as the fix in progress — don't re-block.
if (hasMap && !changed.some(isMap) && !bookkeepingDeferred) {
  // argv, not a shell string: the `:(exclude)` pathspecs carry parentheses
  const lastMap = (
    spawnSync("git", ["log", "-1", "--format=%H", "--", ...HAND_MAP_PATHSPECS], {
      encoding: "utf8",
    }).stdout || ""
  ).trim();
  if (/^[0-9a-f]{40}$/i.test(lastMap)) {
    const codeDrift = sh(`git diff --name-only ${lastMap} HEAD -- apps packages scripts`)
      .out.split(/\r?\n/)
      .map((f) => f.trim())
      .filter((f) => f && isCode(f));
    if (codeDrift.length > 0) {
      const list = codeDrift.slice(0, 10).join("\n  ");
      const onMaster = atMasterTip();
      process.stderr.write(
        `Stop gate: the code map is STALE — code was committed after the last ` +
          `hand-written .claude/code-map/ update (${lastMap.slice(0, 7)}; generated/** and ` +
          `_meta.json do not count) without refreshing the map ` +
          `(CLAUDE.md code-map routine).\n` +
          (onMaster
            ? `On master this is reported, not blocking: map debt on master is paid by the ` +
              `docs-only code-map PR, never by edits on master.\n`
            : `${HOW_TO_FIX}\n`) +
          `\nUnmapped code files (first 10 of ${codeDrift.length}):\n  ${list}\n`,
      );
      if (!onMaster) process.exit(2);
    }
  }
}

// ── Gate 3: lesson capture after a bug fix ────────────────────────────────
const isLesson = (f) => norm(f).startsWith(".claude/lessons/");
const hasLessons = existsSync(".claude/lessons/LESSONS.md");

if (hasLessons && !changed.some(isLesson) && bookkeepingDeferred) {
  console.log("Gate 3: bookkeeping deferred to the follow-up PR (trailer present)");
}

if (hasLessons && !changed.some(isLesson) && !bookkeepingDeferred) {
  const LESSON_FIX =
    "Append an entry to .claude/lessons/LESSONS.md (Symptom / Root cause / Lesson / Guard) — " +
    "that alone satisfies this gate. _meta.json's nextId/activeCount are derived/informational " +
    "now (owner ruling 2026-09-14) and do NOT need a manual bump; " +
    "`node scripts/validate-lessons.mjs --digest` re-stamps them and regenerates the digest in " +
    "one step. If this fix genuinely carries no transferable lesson (typo-class), bump " +
    "_meta.json.updatedAt alone to acknowledge.";

  // (a) session-local: live work on a fix branch
  const branch = sh("git rev-parse --abbrev-ref HEAD").out.trim();
  if (/^(fix|hotfix|bugfix)\//.test(branch) && uncommittedCode.length > 0) {
    process.stderr.write(
      `Stop gate: bug-fix work on ${branch} without a recorded lesson ` +
        `(CLAUDE.md lessons-learned routine).\n${LESSON_FIX}\n`,
    );
    process.exit(2);
  }

  // (b) committed drift: fix commits landed after the last lessons update
  const lastLessons = sh("git log -1 --format=%H -- .claude/lessons").out.trim();
  if (/^[0-9a-f]{40}$/i.test(lastLessons)) {
    const fixCommits = sh(`git log ${lastLessons}..HEAD --format=%s`)
      .out.split(/\r?\n/)
      .map((s) => s.trim())
      .filter((s) => /^fix(\(.+\))?!?:/.test(s));
    if (fixCommits.length > 0) {
      const list = fixCommits.slice(0, 5).join("\n  ");
      // Same shape as gate 2(b) (lead 12-03 07:20Z): on master (atMasterTip) lesson debt is reported, not blocking.
      const onMaster = atMasterTip();
      process.stderr.write(
        `Stop gate: ${fixCommits.length} fix commit(s) landed after the last ` +
          `.claude/lessons/ update (${lastLessons.slice(0, 7)}) without a recorded lesson ` +
          `(CLAUDE.md lessons-learned routine).\n` +
          (onMaster
            ? `On master this is reported, not blocking: lesson debt on master is paid by the docs-only bookkeeping PR, never by edits on master.\n`
            : `${LESSON_FIX}\n`) +
          `\nFix commits (first 5):\n  ${list}\n`,
      );
      if (!onMaster) process.exit(2);
    }
  }
}

// ── Gate 4: bug-registry sync (reports, never blocks) ─────────────────────
// The register's `bugs/B###.md` records must not depend on anyone
// REMEMBERING to update it — that is exactly how the board drifted three stale
// cards and the ledger kept thirteen `proven` rows past their deploy. So this
// does not gate the turn; it runs the derivation. `sync` reads the two sources
// that move on their own (the proof ledger and git log) and appends only events
// a record does not already carry, deduped on a marker, so it is idempotent and
// safe to run every turn.
//
// Deliberately non-blocking and fully swallowed: a bookkeeping refresh must
// never be able to fail a turn or mask Gates 1-3 above it.
//
// B470: never in a lane worktree — only the main checkout, on master, ever
// runs this. A lane's local ledger/registry state is not the tree the
// registry is meant to reconcile against, and syncing there is exactly how
// a record's body got wiped; the main checkout on master is always the
// tree every other session's commits are already visible in.
//
// Clone mode (B1-b3): Gate 4 is a read-only report, never a writer. Missing clone: name the fix.
// Otherwise print only a lag (clone behind origin/main, anchor behind routeflow origin/master) or a
// missing/unknown anchor. Local refs only (no fetch); every git call shares one 5 s deadline.
if (CLONE_MODE && isMainCheckoutOnMaster()) {
  try {
    const root = registryRoot({ allowMissing: true });
    if (!existsSync(join(root, "bugs.jsonl"))) {
      process.stderr.write(`Bug registry: ${registryMissingMessage(root)}\n`);
    } else {
      const deadline = Date.now() + 5000;
      let timedOut = false;
      const count = (cwd, range) => {
        const left = deadline - Date.now();
        if (left <= 0) {
          timedOut = true;
          return null;
        }
        const r = spawnSync("git", ["-C", cwd, "rev-list", "--count", range], {
          encoding: "utf8",
          timeout: left,
          env: scrubbedGitEnv(),
        });
        if (r.error || r.signal) timedOut = true;
        return r.status === 0 ? Number((r.stdout || "").trim()) : null;
      };
      const notes = [];
      const behind = count(CLONE_DIR, `HEAD..${CLONE_REF}`);
      if (behind > 0) {
        notes.push(
          `clone is ${behind} commit(s) behind ${CLONE_REF.replace("refs/remotes/", "")} — run \`npm run registry:land\``,
        );
      }
      let anchor = null;
      try {
        anchor = JSON.parse(readFileSync(syncStatePath(), "utf8")).lastSha || null;
      } catch {
        // a missing or unreadable anchor is reported below
      }
      const lag = anchor ? count(".", `${anchor}..origin/master`) : null;
      if (!timedOut) {
        if (lag === null) {
          notes.push(
            "sync anchor is missing or unknown — run `node scripts/campaign/bugs.mjs sync --rescan`",
          );
        } else if (lag > 0) {
          notes.push(
            `sync anchor is ${lag} commit(s) behind origin/master — run \`npm run registry:land\` or \`node scripts/campaign/bugs.mjs sync --rescan\``,
          );
        }
      }
      for (const note of notes) process.stderr.write(`Bug registry: ${note}\n`);
      if (timedOut) process.stderr.write("Bug registry: lag check skipped (timeout)\n");
    }
  } catch {
    // a bookkeeping report must never fail a turn
  }
} else if (
  !CLONE_MODE &&
  isMainCheckoutOnMaster() &&
  existsSync(`${REGISTER}/bugs`) &&
  existsSync("scripts/campaign/bugs.mjs")
) {
  // spawnSync, not sh()/execSync: execSync's return value on a SUCCESSFUL
  // exit is stdout only — stderr is silently discarded even though it is
  // piped — but `sync --quiet` deliberately writes its "an unscanned
  // commit range" notes to stderr on a perfectly clean exit, and this gate
  // needs to see them.
  const proc = spawnSync("node", ["scripts/campaign/bugs.mjs", "sync", "--quiet"], {
    encoding: "utf8",
  });
  const out = proc.stdout || "";
  const err = proc.stderr || "";
  const code = proc.status ?? 1;
  const recorded = /recorded (\d+) new event/.exec(out);
  if (code === 0 && recorded && Number(recorded[1]) > 0) {
    process.stderr.write(
      `Bug registry: recorded ${recorded[1]} new event(s) into ${REGISTER}/bugs/ — ` +
        `commit them alongside your change.\n`,
    );
  } else if (code !== 0) {
    // Still never blocks — but a crash (e.g. a malformed status shard) used to
    // go completely silent: the hook swallowed the non-zero exit and printed
    // nothing, so the registry could go dark indefinitely with zero signal.
    const firstLine = (out + err).trim().split(/\r?\n/)[0] || "(no output)";
    process.stderr.write(`Bug registry: sync failed (non-blocking) — ${firstLine}\n`);
  }
  // A lost or unknown anchor drops a whole commit range with an otherwise
  // clean (code === 0, "recorded 0") exit — surface it here even though
  // nothing above triggered, so a quiet hook run never goes dark on it.
  for (const line of err.split(/\r?\n/))
    if (/no scan|not re-derived/i.test(line))
      process.stderr.write(`Bug registry: ${line.trim()}\n`);
}

// ── Gate 5 — Plane BUGS mirror (reports, never blocks). DECIDE-27, 2026-09-10.
// Mirrors the registry into Plane's BUGS project after Gate 4's own sync.
// Never gates the turn: any outcome (skip / success / failure / crash) below
// still falls through to the unconditional `process.exit(0)` at the end of
// this file.
// Clone mode: the register comes from the resolver, and a missing clone says so (no silent skip).
const GATE5_REGISTER_FILE = CLONE_MODE
  ? join(registryRoot({ allowMissing: true }), "bugs.jsonl")
  : `${REGISTER}/bugs.jsonl`;
if (
  CLONE_MODE &&
  existsSync("scripts/campaign/plane-sync.mjs") &&
  !existsSync(GATE5_REGISTER_FILE)
) {
  process.stderr.write(
    `Plane mirror: skipped — ${registryMissingMessage(registryRoot({ allowMissing: true }))}
`,
  );
}
if (existsSync("scripts/campaign/plane-sync.mjs") && existsSync(GATE5_REGISTER_FILE)) {
  // `|| ""` (Gate 4's precedent, :212): spawnSync returns stdout === null when
  // the child never starts (git missing from PATH, EACCES, EINVAL), and
  // `null.trim()` would throw a raw stack out of a gate whose whole contract is
  // that it never fails a turn.
  const dirty =
    (
      spawnSync(
        "git",
        [...(CLONE_MODE ? ["-C", CLONE_DIR] : []), "status", "--porcelain", "--", REGISTER],
        {
          encoding: "utf8",
        },
      ).stdout || ""
    ).trim() !== "";
  // Env-overridable so the spec can shrink it (a case proving the silent-timeout
  // path must not wait 25 s); the default is the budget the gate ships with.
  const gateTimeoutMs = Number(process.env.PLANE_SYNC_GATE_TIMEOUT_MS) || 25_000;
  const proc = spawnSync(
    "node",
    [
      "scripts/campaign/plane-sync.mjs",
      "--quiet",
      // Below the child timeout above: the child stops issuing writes and
      // reports a partial, instead of being killed mid-write with no report.
      "--budget-ms",
      "18000",
      // R12: a hook must never bulk-write — bulk runs are explicit
      // (`npm run plane:sync -- --max-writes 400`). Never pass
      // `--allow-branch` here (R14/T16b): a hook inherits the session's cwd
      // and credentials, so writes off master must stay opt-in only.
      "--max-writes",
      "25",
      ...(dirty ? [] : ["--if-digest-changed"]),
    ],
    { encoding: "utf8", timeout: gateTimeoutMs },
  );
  // LAST match, not the first: the child writes its one summary/skip/failed
  // line with the bare `Plane mirror:` prefix (its warnings use
  // `Plane mirror warn:`), and taking the first match let any earlier line
  // that happened to share the prefix mask the real report every turn.
  const hits = ((proc.stdout || "") + (proc.stderr || ""))
    .trim()
    .split(/\r?\n/)
    .filter((l) => /^Plane mirror:/.test(l));
  const line = hits[hits.length - 1];
  if (line) {
    process.stderr.write(line + "\n");
  } else if (proc.error || proc.signal || proc.status !== 0) {
    // A killed (timeout) or crashed child used to leave the turn completely
    // silent — the gate reports nothing to relay and Plane could drift
    // indefinitely with zero signal. Still non-blocking: one line, exit 0.
    const why = proc.signal
      ? `signal ${proc.signal}`
      : proc.error
        ? (proc.error.code ?? proc.error.message)
        : `status ${proc.status}`;
    process.stderr.write(`Plane mirror: timed out or failed (non-blocking) (${why})\n`);
  }
}

// ── Gate 5 continued — usage guard (R6, 2026-09-12-plane-learning). Report-only,
// master/main only: prints the age of the newest `plane-sync` run recorded in
// `runs.jsonl`, and warns when a landing (a commit touching
// the register's `status/`) is newer than that sync — or no sync run exists at
// all. Never blocks: wrapped end-to-end in try/catch, and still falls through
// to the unconditional `process.exit(0)` below on any outcome.
try {
  const branch = sh("git rev-parse --abbrev-ref HEAD").out.trim();
  if (branch === "master" || branch === "main") {
    const clientPath = fileURLToPath(
      new URL("../../scripts/campaign/plane-client.mjs", import.meta.url),
    );
    if (existsSync(clientPath)) {
      const { runsPath, gitEnv } = await import(pathToFileURL(clientPath).href);
      const rp = runsPath();
      let lastSyncTs = null;
      if (existsSync(rp)) {
        for (const line of (readFileSync(rp, "utf8") || "").split(/\r?\n/).filter(Boolean)) {
          try {
            const rec = JSON.parse(line);
            const t = rec && rec.tool === "plane-sync" ? Date.parse(rec.ts) : NaN;
            if (!Number.isNaN(t) && (lastSyncTs === null || t > lastSyncTs)) lastSyncTs = t;
          } catch {
            // one malformed line must never take down the guard — skip it
          }
        }
      }
      if (lastSyncTs !== null) {
        process.stderr.write(`Plane: last sync ${formatAge(Date.now() - lastSyncTs)} ago\n`);
      }
      const statusLog = spawnSync(
        "git",
        [
          ...(CLONE_MODE ? ["-C", CLONE_DIR] : []),
          "log",
          "-1",
          "--format=%H %cI",
          ...(CLONE_MODE ? [CLONE_REF] : []),
          "--",
          `${REGISTER}/status`,
        ],
        { encoding: "utf8", env: gitEnv() },
      );
      const statusLine = (statusLog.stdout || "").trim();
      let sha = "";
      let warn = lastSyncTs === null;
      if (statusLine) {
        const [commitSha, commitIso] = statusLine.split(" ");
        sha = commitSha;
        const commitTs = Date.parse(commitIso);
        if (lastSyncTs === null || (!Number.isNaN(commitTs) && commitTs > lastSyncTs)) warn = true;
      }
      if (warn) {
        process.stderr.write(`Plane: WARN landing without sync (${sha})\n`);
      }
    }
  }
} catch {
  // the usage guard is advisory-only — never let it block or crash the turn
}

// ── Gate 6 — Design Gate reference (owner R19, 2026-10-08). WARN-ONLY: it ships
// dark like a new entitlement gate — it reports what it WOULD block and never
// blocks (no exit 2 anywhere in this block; it falls through to exit 0 below).
// Active only where the future-proof skill exists, on a feat/* or fix/* branch
// that touches code (uncommitted, or committed since the merge-base with master).
// Satisfied by EITHER (a) a spec in local-assets/specs/ (this checkout's or the
// main checkout's — lane worktrees have none of their own) matched to the branch
// by an sa-<nnn> / b<nnnn> id in the branch name or by the branch slug in the
// file name, whose text carries a `## Design Gate` heading; or (b) the HEAD
// commit body, or the branch's last real commit under a merge HEAD (the same
// base-bounded read as Gates 2/3, `branchMessages`), mentioning "Design Gate" (a Lite/Hotfix block, or a
// `Design-Gate: <spec path>` trailer). Flipping it to enforced is a separate,
// owner-approved diff after RUN-LOG evidence (.claude/skills/future-proof/).
try {
  const branch = sh("git rev-parse --abbrev-ref HEAD").out.trim();
  const m = /^(feat|fix)\/(.+)$/.exec(branch);
  if (m && existsSync(".claude/skills/future-proof/SKILL.md")) {
    const base = ["origin/master", "master"]
      .map((ref) => sh(`git merge-base HEAD ${ref}`).out.trim())
      .find((s) => /^[0-9a-f]{40}$/i.test(s));
    const committedCode = base
      ? sh(`git diff --name-only ${base} HEAD -- apps packages scripts`)
          .out.split(/\r?\n/)
          .map((f) => f.trim())
          .filter((f) => f && isCode(f))
      : [];
    if (uncommittedCode.length > 0 || committedCode.length > 0) {
      const slug = m[2].toLowerCase();
      const saIds = [...slug.matchAll(/(?:^|[^a-z0-9])sa-?(\d{3,4})(?!\d)/g)].map((x) => x[1]);
      const bugIds = [...slug.matchAll(/(?:^|[^a-z0-9])b(\d{3,4})(?!\d)/g)].map((x) => x[1]);
      const matchesBranch = (file) => {
        const name = file.toLowerCase();
        return (
          (slug.length >= 6 && name.includes(slug)) ||
          saIds.some((n) => new RegExp(`^sa-${n}(?!\\d)`).test(name)) ||
          bugIds.some((n) => new RegExp(`(?:^|-)b${n}(?!\\d)`).test(name))
        );
      };
      const commonDir = sh("git rev-parse --git-common-dir").out.trim();
      const specDirs = [
        ...new Set(
          [
            resolve("local-assets/specs"),
            commonDir ? join(dirname(resolve(commonDir)), "local-assets", "specs") : null,
          ].filter((d) => d && existsSync(d)),
        ),
      ];
      const matched = specDirs.flatMap((d) =>
        readdirSync(d)
          .filter((f) => f.endsWith(".md") && matchesBranch(f))
          .map((f) => join(d, f)),
      );
      const specHasGate = matched.some((p) =>
        /^#{1,3}\s+.*\bDesign Gate\b/im.test(readFileSync(p, "utf8")),
      );
      const commitHasGate = branchMessages.some((m) => /Design[- ]Gate/i.test(m));
      if (!specHasGate && !commitHasGate) {
        process.stderr.write(
          `Design Gate (R19, dark — warn only): no gate found for ${branch} — ` +
            `${matched.length} matched spec(s) in local-assets/specs carry no \`## Design Gate\` ` +
            `block and the HEAD commit body mentions none. Fill one from ` +
            `.claude/skills/future-proof/references/GATE-TEMPLATE.md (check: ` +
            `node .claude/skills/future-proof/scripts/check-gate.mjs <spec>) or add a ` +
            `\`Design-Gate: <spec path>\` trailer.\n`,
        );
      }
    }
  }
} catch {
  // Gate 6 is advisory-only (dark) — never let it block or crash the turn
}

process.exit(0);
