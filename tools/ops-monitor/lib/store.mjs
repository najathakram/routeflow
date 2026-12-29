// IO for the ops monitor: child processes, the tool-owned routeflow-specs clone, the lock, and
// appending events (one commit per call, push with rebase retry, item-id collision repair).
import { AsyncLocalStorage } from "node:async_hooks";
import { execFile } from "node:child_process";
import { limitedGit } from "./git-exec.mjs";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { BUG_ID_RE, validateEvent } from "./schema.mjs";
import { fold, holderLabel, holdsClaim } from "./fold.mjs";
import { allocateItemId, utcDate } from "./ids.mjs";
import { pidAlive } from "./single-instance.mjs";
import { clearStaleStoreLock } from "./store-lock.mjs";
import { REPO_ROOT, loadConfig, opsHome, specsDir } from "./config.mjs";
import { RegistryUnavailable, registryDir } from "./registry.mjs";

export { RegistryUnavailable };

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The specs-lock hold this async call chain runs in ({ until }), or undefined outside one.
const held = new AsyncLocalStorage();

/** No auto gc or maintenance inline: a repack under disk load hung a commit 120 s under the lock (12-02). */
export const GIT_NO_AUTO_GC = ["-c", "gc.auto=0", "-c", "maintenance.auto=false"];

/**
 * File edits in the clone inside a hold need lease left to reach their commit: a write the lease cuts
 * off before `git add` leaves a dirty tree the next holder cannot rebase over (R-875). Throws when
 * inside a hold with under WRITE_FENCE_MS left; a no-op outside one.
 */
export const WRITE_FENCE_MS = 5000;
export function fenceWrites(what) {
  const lease = held.getStore();
  if (lease && lease.until - Date.now() < WRITE_FENCE_MS)
    throw new Error(`specs lock lease nearly spent; ${what} not written`);
}

/**
 * Removes <cwd>/.git/index.lock when our own killed git left it: written during our call AND before
 * our lease ended (plus half the takeover grace, for the kill's own latency). The lease hands the
 * lock over at until + LEASE_GRACE_MS whether or not our kill has settled, so a lock written later
 * is a successor's, live, and never ours to remove (R-875). Git's exclusive create means no other
 * git can replace our lock while it exists, so a lock that passes both bounds is ours.
 */
function clearOwnIndexLock(cwd, startedMs, until) {
  const lock = join(cwd ?? ".", ".git", "index.lock");
  try {
    const m = statSync(lock).mtimeMs;
    if (m < startedMs - 1000) return ""; // older than our call: not ours
    if (m > until + LEASE_GRACE_MS / 2)
      return "; left the index.lock (written after this lease ended: a successor's)";
    rmSync(lock);
    return `; removed the index.lock it left`;
  } catch {
    return "";
  }
}

/** Runs a command without a shell. Never rejects; a missing binary resolves to code 127. */
export function exec(cmd, args = [], opts = {}) {
  const { cwd, timeoutMs = 60000, env, input, gitRun = limitedGit } = opts;
  // Every git call: process-group timeout, global concurrency cap, non-interactive env, no auto gc.
  // The 60 s default below is for non-git commands only; git uses the caller's timeoutMs, else
  // OPS_GIT_TIMEOUT_MS (default 120 s) from git-exec. Inside a specs-lock hold, git also stops at the
  // lease's end (git-exec counts that deadline from the moment it actually spawns).
  if (cmd === "git") {
    const lease = held.getStore();
    if (lease && Date.now() >= lease.until)
      return Promise.resolve({
        code: 124,
        stdout: "",
        stderr: "specs lock lease spent; git not started",
      });
    const startedMs = Date.now();
    return gitRun([...GIT_NO_AUTO_GC, ...args], {
      cwd,
      env,
      input,
      timeoutMs: opts.timeoutMs,
      deadline: lease?.until,
      onSpawn: lease?.spawned,
    }).catch((e) => ({
      code: 1,
      stdout: "",
      stderr:
        String(e?.message ?? e) +
        (lease && e?.code === "GIT_TIMEOUT" ? clearOwnIndexLock(cwd, startedMs, lease.until) : ""),
    }));
  }
  return new Promise((resolve) => {
    try {
      const child = execFile(
        cmd,
        args,
        {
          cwd,
          timeout: timeoutMs,
          env: env ? { ...process.env, ...env } : process.env,
          maxBuffer: 64 * 1024 * 1024,
          windowsHide: true,
          encoding: "utf8",
        },
        (err, stdout, stderr) => {
          if (!err) return resolve({ code: 0, stdout: stdout ?? "", stderr: stderr ?? "" });
          if (err.code === "ENOENT")
            return resolve({ code: 127, stdout: "", stderr: String(err.message) });
          resolve({
            code: typeof err.code === "number" ? err.code : 1,
            stdout: stdout ?? "",
            stderr: stderr || String(err.message),
          });
        },
      );
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    } catch (e) {
      resolve({
        code: e?.code === "ENOENT" ? 127 : 1,
        stdout: "",
        stderr: String(e?.message ?? e),
      });
    }
  });
}

const git = (dir, args, opts = {}) =>
  exec("git", args, { ...opts, cwd: dir, env: { GIT_TERMINAL_PROMPT: "0", ...(opts.env ?? {}) } });

const HEARTBEAT_MS = 15000;
// A hold's lease: the heartbeat proves the process lives, not that the hold makes progress (12-02:
// a hung git kept the lock 365 s with a fresh heartbeat). Git inside the hold stops at the lease's
// end, the heartbeat stops with it, and past the lease plus a grace a waiter takes over: by then no
// git of the old holder can still be writing. 180 s: a whole specs pass (pull, commits, push) in
// one hold, above the 120 s single-git timeout; a 60 s lease killed a healthy test commit under the
// PC's verify load (12-02 08:05Z).
export const LEASE_MS = 180000;
export const LEASE_GRACE_MS = 2000;
const WAIT_MS = LEASE_MS + LEASE_GRACE_MS + 13000; // a writer outlasts the longest legal hold
const WAIT_NOTE_MS = 15000;

/** A write that could not be made in time; `code` lets the CLI say that nothing was saved. */
const specsBusy = (message) => Object.assign(new Error(message), { code: "SPECS_BUSY" });

/** True when the owner's lease (plus grace) has run out. Owners without a lease never expire here. */
function leaseOver(owner, graceMs) {
  const until = Date.parse(owner?.leaseUntil ?? "");
  return Number.isFinite(until) && Date.now() > until + graceMs;
}

// Dead holder: only when it ran here and both it and every git it started are gone. A reused pid
// looks alive, which only means waiting out the stale time.
function holderGone(owner) {
  return (
    owner?.host === hostname() &&
    Array.isArray(owner.gits) &&
    [owner.pid, ...owner.gits].every((pid) => !pidAlive(pid))
  );
}

function readOwner(lock) {
  try {
    return JSON.parse(readFileSync(join(lock, "owner.json"), "utf8"));
  } catch {
    return null;
  }
}

/** Milliseconds since the holder last proved it is alive (owner.json mtime, else the dir's). */
function lockAgeMs(lock) {
  for (const p of [join(lock, "owner.json"), lock]) {
    try {
      return Date.now() - statSync(p).mtimeMs;
    } catch {
      /* try the next one */
    }
  }
  return null; // vanished
}

/**
 * Takes <home>/specs.lock (a mkdir lock owned via owner.json {token,pid,host,at,leaseUntil}, kept
 * alive by a heartbeat until the lease ends; stale after staleMs without a beat, or once the lease
 * plus leaseGraceMs has passed). Returns a release function (with `.until`, the lease's end) that
 * deletes the lock only while owner.json still carries our token; null when `tryOnly` and busy.
 */
async function acquireLock(
  home,
  {
    staleMs,
    waitMs,
    pollMs,
    heartbeatMs,
    leaseMs,
    leaseGraceMs,
    tryOnly,
    waitNoteMs = WAIT_NOTE_MS,
    _beforeReclaim,
  },
) {
  mkdirSync(home, { recursive: true });
  const lock = join(home, "specs.lock");
  const start = Date.now();
  let saidAt = start;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch (e) {
      if (!["EEXIST", "EPERM", "EACCES"].includes(e.code)) throw e;
      const age = lockAgeMs(lock);
      if (age === null) continue; // vanished between mkdir and stat: retry now
      const owner = readOwner(lock);
      const expired = leaseOver(owner, leaseGraceMs);
      const dead = holderGone(owner);
      if (age > staleMs || expired || dead) {
        // Atomic rename so only one waiter reclaims a stale lock. The judgment and the rename are
        // not one step: if the holder refreshed it, or another waiter reclaimed it and a new
        // holder took it, in between, the lock we renamed is a live one. Two tells: its token
        // differs from the one judged stale (a new holder), or its owner.json is fresher than
        // the stale threshold (the same holder heartbeated; a spent lease is not revived by a beat).
        // Either way give it back and wait.
        const judged = owner?.token ?? null;
        _beforeReclaim?.();
        const trash = `${lock}.stale-${process.pid}-${Date.now()}`;
        try {
          renameSync(lock, trash);
        } catch {
          continue; // someone else reclaimed it
        }
        let refreshed = false;
        if (!expired && !dead)
          try {
            refreshed = Date.now() - statSync(join(trash, "owner.json")).mtimeMs <= staleMs;
          } catch {
            /* no owner.json: nothing proves it alive */
          }
        if (refreshed || (readOwner(trash)?.token ?? null) !== judged) {
          try {
            renameSync(trash, lock);
          } catch {
            rmSync(trash, { recursive: true, force: true }); // a newer lock already stands
          }
          continue;
        }
        rmSync(trash, { recursive: true, force: true });
        continue;
      }
      if (tryOnly) return null;
      if (Date.now() - start > waitMs)
        throw specsBusy(`could not acquire specs lock ${lock} within ${waitMs} ms`);
      if (Date.now() - saidAt >= waitNoteMs) {
        saidAt = Date.now();
        process.stderr.write(`waiting for the lock (${Math.round((saidAt - start) / 1000)} s)\n`);
      }
      await sleep(pollMs);
    }
  }
  const token = randomUUID();
  const acquired = Date.now();
  const until = acquired + leaseMs;
  const ownerPath = join(lock, "owner.json");
  const owner = {
    token,
    pid: process.pid,
    host: hostname(),
    at: new Date(acquired).toISOString(),
    leaseUntil: new Date(until).toISOString(),
    gits: [],
  };
  try {
    writeFileSync(ownerPath, JSON.stringify(owner));
  } catch (e) {
    rmSync(lock, { recursive: true, force: true });
    throw e;
  }
  const beat = setInterval(() => {
    try {
      if (readOwner(lock)?.token !== token) return clearInterval(beat); // no longer ours
      if (Date.now() >= until) return clearInterval(beat); // lease spent: let it go stale
      const now = new Date();
      utimesSync(ownerPath, now, now);
    } catch {
      /* the next beat retries */
    }
  }, heartbeatMs);
  beat.unref?.();
  const release = () => {
    clearInterval(beat);
    if (readOwner(lock)?.token === token) rmSync(lock, { recursive: true, force: true });
  };
  release.until = until;
  release.spawned = (pid) => {
    owner.gits = [...owner.gits.filter(pidAlive), pid];
    try {
      if (readOwner(lock)?.token === token) writeFileSync(ownerPath, JSON.stringify(owner));
    } catch {
      /* unrecorded: the file still lists only dead gits, so a waiter could take over while this one runs */
    }
  };
  return release;
}

/**
 * Runs `fn` while holding <home>/specs.lock. The lock is released in a finally, whatever fn does,
 * and only if it is still ours (a late release never deletes a newer holder's lock).
 */
export async function withSpecsLock(
  fn,
  {
    home,
    staleMs = 120000,
    waitMs = WAIT_MS,
    pollMs = 100,
    heartbeatMs = HEARTBEAT_MS,
    leaseMs = LEASE_MS,
    leaseGraceMs = LEASE_GRACE_MS,
    waitNoteMs,
    _beforeReclaim,
  } = {},
) {
  const release = await acquireLock(home ?? opsHome(), {
    staleMs,
    waitMs,
    pollMs,
    heartbeatMs,
    leaseMs,
    leaseGraceMs,
    tryOnly: false,
    waitNoteMs,
    _beforeReclaim,
  });
  try {
    return await held.run(release, fn);
  } finally {
    release();
  }
}

/** Like withSpecsLock but never waits: `{ ran: false }` at once when busy, else `{ ran: true, value }`. */
export async function tryWithSpecsLock(
  fn,
  {
    home,
    staleMs = 120000,
    heartbeatMs = HEARTBEAT_MS,
    leaseMs = LEASE_MS,
    leaseGraceMs = LEASE_GRACE_MS,
  } = {},
) {
  const release = await acquireLock(home ?? opsHome(), {
    staleMs,
    waitMs: 0,
    pollMs: 0,
    heartbeatMs,
    leaseMs,
    leaseGraceMs,
    tryOnly: true,
  });
  if (!release) return { ran: false };
  try {
    return { ran: true, value: await held.run(release, fn) };
  } finally {
    release();
  }
}

/** Clones the specs repo to `dir` when `<dir>/.git` is missing. */
export async function ensureClone({ dir, remote }) {
  if (existsSync(join(dir, ".git"))) return { cloned: false };
  mkdirSync(dirname(dir), { recursive: true });
  const r = await git(dirname(dir), ["clone", "--quiet", remote, dir]);
  if (r.code !== 0) throw new Error(`git clone ${remote} failed: ${r.stderr.trim()}`);
  return { cloned: true };
}

async function abortRebase(dir) {
  const g = join(dir, ".git");
  if (existsSync(join(g, "rebase-merge")) || existsSync(join(g, "rebase-apply"))) {
    await git(dir, ["rebase", "--abort"]);
  }
}

/** git options that stop a network call at a write's deadline (never under `floorMs`). */
const until = (deadline, floorMs) =>
  deadline ? { timeoutMs: Math.max(floorMs, deadline - Date.now()) } : {};

/** The clone's upstream, read from the branch config so a writer's detached HEAD does not hide it. */
async function upstreamOf(dir) {
  const r = await git(dir, [
    "for-each-ref",
    "--format=%(upstream)%09%(upstream:remotename)%09%(upstream:remoteref)",
    "refs/heads",
  ]);
  const row = r.stdout.split(/\r?\n/).find((l) => l.startsWith("refs/"));
  if (r.code !== 0 || !row) return null;
  const [tracking, remote, branch] = row.split("\t");
  return { tracking, remote, branch };
}

/**
 * The network half of a sync, safe outside the lock: the commits land on a private ref and the
 * tracking ref does not move, because whoever holds the lock relies on `@{u}` standing still.
 * `{ ok, error, sha, tracking }`, or null when there is nothing to fetch for (syncSpecs then pulls).
 */
export async function fetchSpecs(dir) {
  if (!existsSync(join(dir, ".git"))) return null;
  const up = await upstreamOf(dir);
  if (!up) return null;
  const mine = `refs/ops/incoming/${process.pid}`;
  // --refmap= stops git updating the tracking ref on its own; --no-write-fetch-head leaves a
  // writer's FETCH_HEAD alone.
  const r = await git(dir, [
    "fetch",
    "--quiet",
    "--no-write-fetch-head",
    "--no-tags",
    "--refmap=",
    up.remote,
    `+${up.branch}:${mine}`,
  ]);
  if (r.code !== 0) return { ok: false, error: r.stderr.trim() || `git fetch exited ${r.code}` };
  const sha = (await git(dir, ["rev-parse", "--verify", mine])).stdout.trim();
  await git(dir, ["update-ref", "-d", mine]);
  return { ok: true, error: null, sha, tracking: up.tracking };
}

/** Under the lock: moves the tracking ref forward to what fetchSpecs brought, never back. */
async function takeFetched(dir, { sha, tracking }) {
  if (!sha) return;
  if ((await git(dir, ["merge-base", "--is-ancestor", tracking, sha])).code === 0)
    await git(dir, ["update-ref", tracking, sha]);
}

/** Subject prefix of the disposable commit that holds only regenerated view files. */
export const VIEWS_COMMIT_PREFIX = "ops(views):";
// View files a generated-mode views commit may hold. backfill.json is deliberately absent: it is
// not regenerable, so a commit carrying it is never dropped.
const DROPPABLE_VIEW_PATHS = new Set(["register/WORK-REGISTER.md", "DASHBOARD.md"]);

/**
 * Drops EVERY unpushed views-only commit (subject `ops(views): …`, changed files only generated
 * view paths) from `@{u}..HEAD`, wherever it sits, and keeps the event commits (replayed in
 * order on the commit below the first dropped one). So a views commit can never end up buried
 * under events, where a later rebase or soft reset would fold it into them. Only on an otherwise
 * clean tree; a merge commit in the range, or any failure, leaves the clone as it was. Returns
 * true when at least one commit was dropped. Callers hold the specs lock.
 */
export async function dropUnpushedViews(dir) {
  const log = await git(dir, [
    "log",
    "--reverse",
    "--name-only",
    "--format=%x01%H %P%x02%s",
    "@{u}..HEAD",
  ]);
  if (log.code !== 0) return false;
  const commits = [];
  for (const chunk of log.stdout.split("\x01").filter((c) => c.trim())) {
    const [head, rest = ""] = chunk.split("\x02");
    const [sha, ...parents] = head.trim().split(" ");
    const nl = rest.indexOf("\n");
    const subject = nl < 0 ? rest : rest.slice(0, nl);
    const names = (nl < 0 ? "" : rest.slice(nl)).split(/\r?\n/).filter(Boolean);
    if (parents.length !== 1) return false; // a merge (or a root): not ours to rewrite
    commits.push({
      sha,
      views:
        subject.startsWith(VIEWS_COMMIT_PREFIX) &&
        names.length > 0 &&
        names.every((f) => DROPPABLE_VIEW_PATHS.has(f)),
    });
  }
  const first = commits.findIndex((c) => c.views);
  if (first < 0) return false;
  const clean = await git(dir, ["status", "--porcelain", "--untracked-files=no"]);
  if (clean.code !== 0 || clean.stdout.trim()) return false;
  const ref = (await git(dir, ["symbolic-ref", "-q", "HEAD"])).stdout.trim();
  if (!ref.startsWith("refs/heads/")) return false; // detached: ensureAttached's business, not ours
  const orig = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
  // Replay on a DETACHED HEAD so the branch keeps every event commit until the whole replay has
  // succeeded; a kill anywhere before the final compare-and-swap loses nothing (ensureAttached
  // re-attaches to the untouched branch on the next sync).
  const detach = await git(dir, ["checkout", "--quiet", "--detach", `${commits[first].sha}~1`]);
  if (detach.code !== 0) {
    await restoreBranch(dir, ref);
    return false;
  }
  for (const c of commits.slice(first + 1)) {
    if (c.views) continue;
    const pick = await git(dir, [
      "-c",
      "commit.gpgsign=false",
      "cherry-pick",
      "--allow-empty",
      "--no-edit",
      c.sha,
    ]);
    if (pick.code !== 0) {
      await git(dir, ["cherry-pick", "--abort"]);
      await restoreBranch(dir, ref);
      return false;
    }
  }
  const next = (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();
  // Compare-and-swap the branch (old value = orig), then attach HEAD to it; same commit, so the
  // tree is untouched.
  const swap = await git(dir, ["update-ref", ref, next, orig]);
  if (swap.code !== 0) {
    await restoreBranch(dir, ref);
    return false;
  }
  await git(dir, ["symbolic-ref", "HEAD", ref]);
  return true;
}

/** Back onto `ref` (still at its original tip), discarding any half-done replay work. */
async function restoreBranch(dir, ref) {
  await git(dir, ["checkout", "--quiet", "-f", ref.slice("refs/heads/".length)]);
}

/**
 * Startup self-heal: a kill during dropUnpushedViews' replay leaves HEAD detached while the branch
 * still holds every event commit. Re-attaches to that branch at its own tip (never moves it); the
 * detached replay work is abandoned (still in the reflog). Acts only on a detached HEAD with no
 * rebase in progress, and only when the branch is unambiguous: the single local branch, else the
 * single one with an upstream. Returns true when it re-attached. Callers hold the specs lock.
 */
export async function ensureAttached(dir) {
  if ((await git(dir, ["symbolic-ref", "-q", "HEAD"])).code === 0) return false;
  const g = join(dir, ".git");
  if (existsSync(join(g, "rebase-merge")) || existsSync(join(g, "rebase-apply"))) return false;
  const refs = await git(dir, [
    "for-each-ref",
    "--format=%(refname:short) %(upstream:short)",
    "refs/heads",
  ]);
  if (refs.code !== 0) return false;
  const rows = refs.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => l.split(" "));
  const withUp = rows.filter((r) => r[1]);
  const pick = rows.length === 1 ? rows[0] : withUp.length === 1 ? withUp[0] : null;
  if (!pick) return false;
  if (existsSync(join(g, "CHERRY_PICK_HEAD"))) await git(dir, ["cherry-pick", "--abort"]);
  const r = await git(dir, ["checkout", "--quiet", "-f", pick[0]]);
  return r.code === 0;
}

/** True when the clone's ops/config.json says `registerMode: "generated"` (a missing file is human). */
function isGeneratedMode(dir) {
  return loadConfig(dir).registerMode === "generated";
}

/**
 * The views hook for this clone: the caller's `afterCommit`, else (generated register mode) the
 * register hook, so a caller that passes nothing can never leave a views tip that wedges the
 * next pull. Undefined in human mode.
 */
async function viewsHookFor(dir, afterCommit) {
  if (afterCommit) return afterCommit;
  if (!isGeneratedMode(dir)) return undefined;
  return (await import("./views.mjs")).registerHook();
}

/**
 * `git pull --rebase` then, when ahead, reconcile the unpushed events against what upstream now
 * holds and `git push`. Never throws; reports { ok, pulled, pushed, error, reconciled }. Callers
 * hold the specs lock. In generated register mode (`afterCommit(dir)` passed, or `registerMode`
 * read from ops/config.json) it first drops a leftover unpushed views commit and, after the pull,
 * regenerates the views into a fresh views-only commit that rides along with the push.
 */
export async function syncSpecs(
  dir,
  { bugIds = new Set(), afterCommit: given, fetched, deadline } = {},
) {
  let error = null;
  // Every write and pass comes through here: a git killed mid-commit must not block them all.
  const cleared = held.getStore() && clearStaleStoreLock({ dir, aside: true });
  if (cleared) console.error(cleared);
  await ensureAttached(dir);
  let afterCommit = await viewsHookFor(dir, given);
  if (afterCommit) await dropUnpushedViews(dir);
  if (fetched?.ok) await takeFetched(dir, fetched);
  // `fetched` (fetchSpecs, or a caller that just pulled): only rebase here, no network in the hold.
  const pull = !fetched
    ? await git(dir, ["pull", "--rebase", "--quiet"], until(deadline, 1000))
    : fetched.ok
      ? await git(dir, ["rebase", "--quiet", "@{u}"])
      : { code: 1, stderr: fetched.error ?? "fetch failed" };
  if (pull.code !== 0) {
    await abortRebase(dir);
    error = pull.stderr.trim() || `git pull exited ${pull.code}`;
  }
  let pushed = false;
  let reconciled = null;
  const aheadCount = async () => {
    const r = await git(dir, ["rev-list", "--count", "@{u}..HEAD"]);
    return r.code === 0 ? Number(r.stdout.trim()) : 0;
  };
  let canPush = true;
  if (pull.code === 0 && (await aheadCount()) > 0) {
    try {
      reconciled = await reconcileUnpushed(dir, { bugIds });
    } catch (e) {
      canPush = false;
      error ??= `reconcile before push failed: ${e.message}`;
    }
  }
  if (canPush && pull.code === 0) {
    // The pull may have switched the clone to generated mode: re-read, so the views follow it.
    afterCommit ??= await viewsHookFor(dir, given);
  }
  if (canPush && afterCommit && pull.code === 0) {
    try {
      await afterCommit(dir);
    } catch (e) {
      error ??= `views regeneration failed: ${e.message}`;
    }
  }
  if (canPush && (await aheadCount()) > 0) {
    const p = await git(dir, ["push", "--quiet"], until(deadline, 5000));
    pushed = p.code === 0;
    if (!pushed && !error) error = p.stderr.trim() || `git push exited ${p.code}`;
    // The views commit above the events is disposable: leave none behind for a later append to
    // stack events on top of (it would then be buried and folded into them by a rebase/reset).
    if (!pushed && afterCommit) await dropUnpushedViews(dir);
  }
  return { ok: error === null, pulled: pull.code === 0, pushed, error, reconciled };
}

/** W-880: NUL bytes in an events file mean a crash zeroed part of it (10-24: 97,256 of them in one file). */
export function nulCount(text) {
  let n = 0;
  for (let i = text.indexOf("\0"); i !== -1; i = text.indexOf("\0", i + 1)) n++;
  return n;
}

function refuseIfNul(dir, files, verb) {
  const bad = [];
  for (const f of files) {
    const abs = join(dir, f);
    if (!existsSync(abs)) continue;
    const n = nulCount(readFileSync(abs, "utf8"));
    if (n)
      bad.push(
        `${f}: holds ${n} NUL bytes (a crash zeroed part of it); repair it from git history before you ${verb}`,
      );
  }
  if (bad.length) throw new RefusedError(bad);
}

/**
 * Durable (not atomic) append: O_APPEND, a full-length write, then fsync before the commit reads it back (W-880).
 * macOS fsync does not flush the disk cache, and a new file's directory is not synced.
 */
function appendDurable(abs, text) {
  const fd = openSync(abs, "a");
  try {
    const buf = Buffer.from(text, "utf8");
    const n = writeSync(fd, buf);
    if (n !== buf.length)
      throw new Error(`short write to ${abs}: ${n} of ${buf.length} bytes (disk full?)`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Durable rewrite: a synced temp file renamed over the target, never a half-written file (W-880). */
function rewriteDurable(abs, text) {
  const tmp = `${abs}.tmp-${process.pid}`;
  const fd = openSync(tmp, "w");
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, abs);
  } catch (e) {
    rmSync(tmp, { force: true }); // EPERM/EBUSY on Windows: never leave the temp file behind
    throw e;
  }
}

const SETTLE_TRIES = 10;
const SETTLE_MS = 100;
const IN_FLUX = new Set(["ENOENT", "EPERM", "EACCES", "EBUSY"]);
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * One events file, tried again for about a second while a writer's git is replacing it. `expected`
 * (a read without the lock): an empty or missing file is retried too, and one that stays that way
 * is reported and read as empty instead of failing the whole command.
 */
function readSettled(abs, rel, expected) {
  for (let i = 1; ; i++) {
    let text = "";
    let error = null;
    try {
      text = readFileSync(abs, "utf8");
    } catch (e) {
      if (!IN_FLUX.has(e.code)) throw e;
      error = e;
    }
    if (!error && (text !== "" || !expected)) return text;
    if (i >= SETTLE_TRIES) {
      if (!expected) throw error;
      process.stderr.write(
        `warning: ${rel} cannot be read right now (a write is changing it); this answer may be incomplete\n`,
      );
      return "";
    }
    pause(SETTLE_MS);
  }
}

/** The events files git tracks: what a read without the lock expects to find. */
export async function trackedEventFiles(dir) {
  const r = await git(dir, ["ls-files", "-z", "--", "events"]);
  return r.code === 0 ? r.stdout.split("\0").filter((f) => f.endsWith(".jsonl")) : [];
}

/** Every events/<machine>/*.jsonl line; unparseable lines come back as `{ __invalid: true, … }`. */
/** A file holding NUL bytes also yields one `{ __invalid, __corrupt, nul }` marker; its other lines still load. */
export function readAllEvents(dir, { expect } = {}) {
  const root = join(dir, "events");
  const out = [];
  const found = new Set(expect);
  for (const m of existsSync(root) ? readdirSync(root) : []) {
    try {
      for (const f of readdirSync(join(root, m)))
        if (f.endsWith(".jsonl")) found.add(`events/${m}/${f}`);
    } catch {
      continue; // a stray file in events/
    }
  }
  const byMachineThenFile = (x, y) => {
    const [, mx, fx] = x.split("/");
    const [, my, fy] = y.split("/");
    return mx === my ? (fx < fy ? -1 : 1) : mx < my ? -1 : 1;
  };
  for (const rel of [...found].sort(byMachineThenFile)) {
    let text = readSettled(join(dir, rel), rel, Boolean(expect));
    const nul = nulCount(text);
    if (nul) {
      out.push({
        __invalid: true,
        __corrupt: true,
        nul,
        raw: `${nul} NUL bytes`,
        file: rel,
        line: 1,
      });
      text = text.replaceAll("\0", "");
    }
    const lines = text.split(/\r?\n/);
    lines.forEach((raw, i) => {
      if (raw.trim() === "") return;
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) out.push(parsed);
        else out.push({ __invalid: true, raw, file: rel, line: i + 1 });
      } catch {
        out.push({ __invalid: true, raw, file: rel, line: i + 1 });
      }
    });
  }
  return out;
}

/** Bug ids in the registry on origin/master. Throws RegistryUnavailable when git cannot read it. */
export async function loadBugIds(repoRoot = REPO_ROOT) {
  const r = await git(repoRoot, [
    "ls-tree",
    "--name-only",
    "origin/master",
    `${registryDir()}/bugs/`,
  ]);
  if (r.code !== 0) {
    throw new RegistryUnavailable(
      `git ls-tree origin/master failed in ${repoRoot}: ${(r.stderr || "").trim().slice(0, 160)}`,
    );
  }
  const ids = new Set();
  for (const line of r.stdout.split(/\r?\n/)) {
    const m = /(?:^|\/)(B\d{1,5})\.[^/]+$/.exec(line.trim());
    if (m) ids.add(m[1]);
  }
  return ids;
}

export class RefusedError extends Error {
  constructor(errors) {
    super(errors.join("; "));
    this.refused = true;
    this.errors = errors;
  }
}

/** Semantic checks against the current state. Returns an array of error strings. */
export function validateAgainstState(ev, state, { bugIds = new Set() } = {}) {
  const errors = [];
  const known = (id) => state.items.has(id) || bugIds.has(id);
  const checkRefs = (fields, self) => {
    if (fields.parent !== undefined && fields.parent !== null) {
      if (fields.parent === self) errors.push("an item cannot be its own parent");
      else if (!known(fields.parent)) errors.push(`parent ${fields.parent} does not exist`);
    }
    if (fields.train !== undefined && fields.train !== null) {
      const t = state.items.get(fields.train);
      if (!t || t.type !== "release")
        errors.push(`train ${fields.train} must be an existing release item`);
    }
  };
  if (ev.kind === "item.new") {
    if (BUG_ID_RE.test(ev.item))
      errors.push(`item id ${ev.item} is a registry bug id; bugs come from the registry`);
    else if (state.items.has(ev.item)) errors.push(`item ${ev.item} already exists`);
    checkRefs(ev.data, ev.item);
  } else if (typeof ev.item === "string") {
    if (!known(ev.item)) errors.push(`unknown item ${ev.item}`);
    else {
      if (ev.kind === "item.edit") checkRefs(ev.data.fields ?? {}, ev.item);
      if (ev.kind === "item.rename") {
        const to = ev.data?.to;
        if (to === ev.item) errors.push(`item ${ev.item} is already ${to}`);
        else if (BUG_ID_RE.test(to))
          errors.push(`cannot rename to ${to}: registry bug ids come from the registry`);
        else if (known(to))
          errors.push(`cannot rename ${ev.item} to ${to}: item ${to} already exists`);
      }
      if (ev.kind === "comment" && ev.data?.replyTo) {
        const parent = (state.comments ?? []).find((c) => c.id === ev.data.replyTo);
        if (!parent) errors.push(`no comment ${ev.data.replyTo} to reply to`);
        else if (parent.item !== ev.item)
          errors.push(`comment ${ev.data.replyTo} is on ${parent.item}, not ${ev.item}`);
      }
      if (ev.kind === "claim" || ev.kind === "release") {
        const it = state.items.get(ev.item);
        const member = ev.data?.member ?? null;
        if (ev.kind === "claim" && state.retiredLanes?.has(ev.lane))
          errors.push(`lane ${ev.lane} is retired; rf lane unretire ${ev.lane} first`);
        else if (it?.claimedBy && !holdsClaim(it, ev.lane, member)) {
          const holder = holderLabel(it.claimedBy, it.claimedMember);
          if (ev.kind === "release")
            errors.push(`${ev.item} belongs to ${holder}; only that holder can release it`);
          else if (!ev.data.steal) {
            const since = new Date(it.claimedAt).toISOString();
            errors.push(
              `item ${ev.item} is held by ${holder} since ${since}; pass --steal to take it`,
            );
          }
        }
      }
    }
  }
  if (ev.kind === "lane.retire") {
    const lane = ev.data.lane;
    const claims = state.lanes.get(lane)?.claims ?? [];
    if (state.retiredLanes?.has(lane)) errors.push(`lane ${lane} is already retired`);
    else if (claims.length > 0) {
      const n = claims.length === 1 ? "1 claim" : `${claims.length} claims`;
      errors.push(
        `lane ${lane} still holds ${n} (${claims.join(", ")}); release ${claims.length === 1 ? "it" : "them"} first (rf release ${claims[0]} --lane ${lane})`,
      );
    }
  } else if (ev.kind === "lane.unretire") {
    if (!state.retiredLanes?.has(ev.data.lane)) errors.push(`lane ${ev.data.lane} is not retired`);
  } else if (ev.kind === "anomaly.ack") {
    const id = ev.data.eventId;
    const found = (state.anomalies ?? []).filter((a) => a.eventId === id);
    if (found.length === 0) errors.push(`no anomaly for event ${id} (rf anomaly ls lists them)`);
    else if (found.every((a) => a.kind === "claim-conflict"))
      errors.push(
        `event ${id} is a claim conflict: it clears when the loser releases (rf release <id> --lane <loser>)`,
      );
    else if (found.every((a) => a.acked))
      errors.push(`anomaly for event ${id} is already acknowledged`);
  }
  return errors;
}

const fileFor = (ev) => `events/${ev.machine}/${utcDate(Date.parse(ev.ts))}.jsonl`;

function commitMessage(events) {
  const first = events[0];
  const more = events.length > 1 ? ` +${events.length - 1}` : "";
  return `ops(${first.machine}): ${first.kind} ${first.item ?? "-"}${more}`;
}

/**
 * `git commit` with the local-identity fallback. `files` null commits the whole index. `run`
 * (args -> { code, stdout, stderr }) swaps the git runner, for callers that inject their own.
 */
export async function runCommit(dir, message, files, { run } = {}) {
  const gitRun = run ?? ((args) => git(dir, args));
  const commitArgs = [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--no-verify",
    "-m",
    message,
    ...(files ? ["--", ...files] : []),
  ];
  let c = await gitRun(commitArgs);
  if (c.code !== 0 && /who you are|empty ident|unable to auto-detect/i.test(c.stderr)) {
    // Tool-owned clone without a git identity: set a local one and retry once.
    await gitRun(["config", "user.email", "ops-monitor@localhost"]);
    await gitRun(["config", "user.name", "RouteFlow ops monitor"]);
    c = await gitRun(commitArgs);
  }
  if (c.code !== 0) throw new Error(`git commit failed: ${c.stderr.trim() || c.stdout.trim()}`);
}

async function commitFiles(dir, events, files) {
  refuseIfNul(dir, files, "commit");
  const add = await git(dir, ["add", "--", ...files]);
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
  await runCommit(dir, commitMessage(events), files);
}

const REJECTED_RE =
  /\[rejected\]|non-fast-forward|fetch first|stale info|remote contains work|cannot lock ref|failed to update ref|remote rejected/i;

const REF_FIELDS = ["parent", "train"];

/** Applies an id renumbering to one event's item and parent/train references. True when changed. */
function remapRefs(ev, remap) {
  let touched = false;
  if (typeof ev.item === "string" && remap.has(ev.item)) {
    ev.item = remap.get(ev.item);
    touched = true;
  }
  const fields =
    ev.kind === "item.edit" ? ev.data?.fields : ev.kind === "item.new" ? ev.data : null;
  if (fields) {
    for (const k of REF_FIELDS) {
      if (typeof fields[k] === "string" && remap.has(fields[k])) {
        fields[k] = remap.get(fields[k]);
        touched = true;
      }
    }
  }
  return touched;
}

/** The events added by our unpushed commits (`<base>...HEAD`), in ts order. */
async function unpushedEvents(dir, base) {
  const range = `${base}...HEAD`;
  const d = await git(dir, ["diff", "--unified=0", "--no-color", range, "--", "events"]);
  if (d.code !== 0) throw new Error(`git diff ${range} failed: ${d.stderr.trim()}`);
  const ours = [];
  let file = null;
  for (const line of d.stdout.split(/\r?\n/)) {
    const m = /^\+\+\+ b\/(.+)$/.exec(line);
    if (m) {
      file = m[1];
    } else if (file && line.startsWith("+") && !line.startsWith("+++")) {
      try {
        const ev = JSON.parse(line.slice(1));
        if (ev && typeof ev === "object" && !Array.isArray(ev) && typeof ev.id === "string")
          ours.push({ ev, file });
      } catch {
        /* an invalid line is the fold's problem, not ours */
      }
    }
  }
  return ours
    .map((o, i) => ({ ...o, i }))
    .sort((a, b) => (Date.parse(a.ev.ts) || 0) - (Date.parse(b.ev.ts) || 0) || a.i - b.i);
}

/**
 * Pre-push integrity pass over EVERY unpushed commit (not just the latest append): re-validates
 * our unpushed events against the working tree minus those events (which, right after a
 * `pull --rebase`, is exactly upstream). An item.new whose id another machine took is renumbered
 * (and same-batch references follow); a claim another lane now holds is dropped. Because nothing
 * is pushed yet, a rewrite is `reset --soft @{u}` plus one re-commit. Callers hold the specs lock.
 * Returns { rewrote, changes: Map old->new, edited: Map eventId->event, dropped: [eventId],
 * refused: [{ event, error }] }.
 */
export async function reconcileUnpushed(dir, { bugIds = new Set() } = {}) {
  const out = { rewrote: false, changes: new Map(), edited: new Map(), dropped: [], refused: [] };
  // One sha for the whole repair: `@{u}` read twice could name two commits, and a reset to the
  // newer one would delete what arrived in between.
  const mb = await git(dir, ["merge-base", "@{u}", "HEAD"]);
  if (mb.code !== 0) throw new Error(`git merge-base @{u} HEAD failed: ${mb.stderr.trim()}`);
  const base = mb.stdout.trim();
  const ours = await unpushedEvents(dir, base);
  if (ours.length === 0) return out;
  const ourIds = new Set(ours.map((o) => o.ev.id));
  const others = readAllEvents(dir).filter((e) => !e.__invalid && !ourIds.has(e.id));
  let state = fold(others);
  const kept = [];
  for (const o of ours) {
    const ev = structuredClone(o.ev);
    let touched = remapRefs(ev, out.changes);
    const existing = ev.kind === "item.new" ? state.items.get(ev.item) : undefined;
    const registerOwned =
      existing !== undefined &&
      (existing.source === "register" || Object.keys(existing.registerFields ?? {}).length > 0);
    if (registerOwned && ev.data?.source === "register") {
      // A register row: the other machine already created this very row, so ours is a duplicate.
      // (Only when the existing item is itself register-sourced; any other id clash renumbers.)
      out.dropped.push(ev.id);
      out.refused.push({
        event: ev,
        error: `register row ${ev.item} was already created by another machine`,
      });
      continue;
    }
    if (ev.kind === "item.new" && state.items.has(ev.item)) {
      const next = allocateItemId(state, { generated: isGeneratedMode(dir) });
      out.changes.set(ev.item, next);
      ev.item = next;
      touched = true;
    }
    const held = validateAgainstState(ev, state, { bugIds }).filter((m) => /is held by/.test(m));
    if (ev.kind === "claim" && held.length) {
      out.dropped.push(ev.id);
      out.refused.push({ event: ev, error: held.join("; ") });
      continue;
    }
    if (touched) out.edited.set(ev.id, ev);
    kept.push(ev);
    state = fold([...others, ...kept]);
  }
  if (out.edited.size === 0 && out.dropped.length === 0) return out;

  // W-880: refuse a NUL-bearing file BEFORE the rewind, so a refusal never leaves commits unstaged.
  refuseIfNul(dir, [...new Set(ours.map((o) => o.file))], "repair");
  // Fence before the rewind too: a refusal here leaves the unpushed commits as they were.
  fenceWrites("the reconcile rewrite");
  const reset = await git(dir, ["reset", "--soft", base]);
  if (reset.code !== 0)
    throw new Error(`could not rewind to repair events: ${reset.stderr.trim()}`);
  if (isGeneratedMode(dir)) {
    // The soft reset staged every unpushed change, generated views included: restore those from
    // upstream so the re-committed events commit holds events only (the hook regenerates views).
    const staged = await git(dir, ["diff", "--cached", "--name-only", base]);
    for (const v of staged.stdout.split(/\r?\n/).filter((x) => DROPPABLE_VIEW_PATHS.has(x))) {
      const inUp = await git(dir, ["cat-file", "-e", `${base}:${v}`]);
      const r =
        inUp.code === 0
          ? await git(dir, ["checkout", base, "--", v])
          : await git(dir, ["rm", "-q", "-f", "--", v]);
      if (r.code !== 0) throw new Error(`could not restore ${v}: ${r.stderr.trim()}`);
    }
  }
  const dropIds = new Set(out.dropped);
  const files = [...new Set(ours.map((o) => o.file))];
  for (const f of files) {
    const abs = join(dir, f);
    if (!existsSync(abs)) continue;
    const next = [];
    for (const line of readFileSync(abs, "utf8").split("\n")) {
      if (line.trim()) {
        let id = null;
        try {
          id = JSON.parse(line)?.id ?? null;
        } catch {
          /* keep unparseable lines as they are */
        }
        if (id !== null && dropIds.has(id)) continue;
        if (id !== null && out.edited.has(id)) {
          next.push(JSON.stringify(out.edited.get(id)));
          continue;
        }
      }
      next.push(line);
    }
    const text = next.join("\n");
    if (text.trim() === "") rmSync(abs, { force: true });
    else if (nulCount(text))
      throw new RefusedError([`${f}: holds NUL bytes; repair it from git history`]);
    else rewriteDurable(abs, text);
  }
  const add = await git(dir, ["add", "-A", "--", ...files]);
  if (add.code !== 0) throw new Error(`git add failed: ${add.stderr.trim()}`);
  const staged = await git(dir, ["diff", "--cached", "--quiet"]);
  if (staged.code !== 0)
    await runCommit(dir, commitMessage(kept.length ? kept : ours.map((o) => o.ev)), null);
  out.rewrote = true;
  return out;
}

function noteReconciled(rec, warnings) {
  for (const [from, to] of rec.changes)
    warnings.push(`item id ${from} was taken by another machine; re-allocated to ${to}`);
  for (const r of rec.refused)
    warnings.push(`dropped ${r.event.kind} ${r.event.item ?? "-"} (${r.event.id}): ${r.error}`);
}

/** The commit the clone is at: what a plan made without the lock was read from; "" when git fails. */
export const headSha = async (dir) => (await git(dir, ["rev-parse", "HEAD"])).stdout.trim();

/** True when what a register plan reads is as it was at `sha`: heartbeats never touch an item. */
async function planStands(dir, sha) {
  const paths = ["events", "register", "priorities", "releases", "ops"];
  const d = await git(dir, ["diff", "--unified=0", "--no-color", sha, "HEAD", "--", ...paths]);
  const changed = d.stdout.split(/\r?\n/).filter((l) => /^[+-](?!\+\+ |-- )/.test(l));
  return d.code === 0 && changed.every((l) => l.includes('"kind":"heartbeat"'));
}

/** Ids an event names: its item, and the items its data points at. */
const idsIn = ({ item, data }) =>
  [item, data?.to, ...REF_FIELDS.flatMap((k) => [data?.[k], data?.fields?.[k]])].filter(Boolean);

async function doAppend(
  events,
  { dir, push, retries, bugIds, _beforePush, afterCommit, fetched, deadline, basis },
) {
  const warnings = [];
  const refused = []; // our events dropped after the rebase: another lane holds the claim
  const sync = await syncSpecs(dir, { bugIds, afterCommit, fetched, deadline });
  if (!sync.ok) warnings.push(`sync: ${sync.error}`);
  if (sync.reconciled?.rewrote) noteReconciled(sync.reconciled, warnings);
  if (basis !== undefined && !(basis && (await planStands(dir, basis))))
    return { events: [], moved: true, pushed: false, attempts: 0, warnings, refused: [] };

  const current = readAllEvents(dir);
  let state = fold(current);
  const generated = isGeneratedMode(dir);
  const accepted = [];
  const errors = [];
  // A fold takes seconds on a busy machine, under the lock: only for an event the batch bears on.
  let touched = new Set();
  for (const input of events) {
    const ev = structuredClone(input);
    const ids = ev.item ? idsIn(ev) : [null]; // null: no item, so anything
    if (touched.has(null) || ids.some((id) => (id ? touched.has(id) : touched.size))) {
      state = fold([...current, ...accepted]);
      touched = new Set();
    }
    if (ev.kind === "item.new" && (ev.item === null || ev.item === undefined))
      ev.item = allocateItemId(state, { generated });
    const errs = [...validateEvent(ev).errors, ...validateAgainstState(ev, state, { bugIds })];
    if (errs.length) {
      errors.push(...errs.map((m) => `${ev.kind}${ev.item ? ` ${ev.item}` : ""}: ${m}`));
      continue;
    }
    accepted.push(ev);
    for (const id of ids) touched.add(id);
  }
  if (errors.length) throw new RefusedError(errors);

  const files = new Map(); // relative file -> text to append
  for (const ev of accepted) {
    const f = fileFor(ev);
    files.set(f, (files.get(f) ?? "") + JSON.stringify(ev) + "\n");
  }
  refuseIfNul(dir, [...files.keys()], "append");
  if (deadline && Date.now() >= deadline) throw specsBusy("the write ran out of time");
  fenceWrites("the events append");
  for (const [f, text] of files) {
    const abs = join(dir, f);
    mkdirSync(dirname(abs), { recursive: true });
    let prefix = "";
    if (existsSync(abs)) {
      const cur = readFileSync(abs, "utf8");
      if (cur.length > 0 && !cur.endsWith("\n")) prefix = "\n";
    }
    appendDurable(abs, prefix + text);
  }
  await commitFiles(dir, accepted, [...files.keys()]);
  // Generated register mode: the views go into a SECOND, views-only commit above the events.
  const regenerate = async () => {
    if (!afterCommit) return;
    try {
      await afterCommit(dir);
    } catch (e) {
      warnings.push(`views regeneration failed (events kept): ${e.message}`);
    }
  };
  await regenerate();

  let pushed = false;
  let attempts = 0;
  if (push) {
    if (_beforePush) await _beforePush();
    // The events are committed: nothing from here on may report the write as failed.
    try {
      for (attempts = 1; attempts <= retries; attempts++) {
        const p = await git(dir, ["push", "--quiet", "origin", "HEAD"], until(deadline, 5000));
        if (p.code === 0) {
          pushed = true;
          break;
        }
        if (!REJECTED_RE.test(p.stderr)) {
          warnings.push(`push failed (kept local): ${p.stderr.trim().split("\n").pop()}`);
          break;
        }
        if (deadline && Date.now() >= deadline) break; // committed: the next rf call pushes it
        await sleep(50 + Math.floor(Math.random() * 250));
        // A rejected push with a views-only commit on top: drop it (disposable, regenerated below)
        // so the events replay on their own. Only an otherwise clean tree is touched.
        if (afterCommit) await dropUnpushedViews(dir);
        const pl = await git(dir, ["pull", "--rebase", "--quiet"], until(deadline, 5000));
        if (pl.code !== 0) {
          await abortRebase(dir);
          warnings.push(`pull failed (kept local): ${pl.stderr.trim().split("\n").pop()}`);
          break;
        }
        let rec;
        try {
          rec = await reconcileUnpushed(dir, { bugIds });
        } catch (e) {
          warnings.push(`push skipped (kept local): ${e.message}`);
          break;
        }
        if (rec.rewrote) {
          noteReconciled(rec, warnings);
          for (let i = accepted.length - 1; i >= 0; i--) {
            const ev = accepted[i];
            if (rec.edited.has(ev.id)) accepted[i] = rec.edited.get(ev.id);
            if (rec.dropped.includes(ev.id)) accepted.splice(i, 1);
          }
          const mine = new Set(events.map((e) => e.id));
          for (const r of rec.refused) if (mine.has(r.event.id)) refused.push(r);
        }
        await regenerate();
      }
    } catch (e) {
      warnings.push(`push skipped (kept local): ${e.message}`);
    }
    if (!pushed && attempts > retries)
      warnings.push(`push still rejected after ${retries} attempts (kept local)`);
  }
  return { events: accepted, pushed, attempts: Math.min(attempts, retries), warnings, refused };
}

/**
 * Validates, writes, commits and (by default) pushes events to the specs clone, under the lock.
 * An item.new with a null `item` gets the next free id: `W-<n>` in human register mode, numeric max+1 in generated mode. Throws RefusedError (all-or-nothing)
 * when any event fails validation.
 */
export async function appendEvents(
  events,
  {
    dir = specsDir(),
    push = true,
    retries = 5,
    home,
    bugIds = new Set(),
    _beforePush,
    afterCommit,
    lockHeld = false, // the caller already holds the specs lock and just pulled (runStatusSync)
    deadline, // ms: give up with nothing written rather than start writing later
    basis, // headSha the events were planned from: `moved: true` and nothing written if it is behind
  } = {},
) {
  if (!events || events.length === 0)
    return { events: [], pushed: false, attempts: 0, warnings: [], refused: [] };
  const go = async () =>
    doAppend(events, {
      dir,
      push,
      retries,
      bugIds,
      _beforePush,
      afterCommit: await viewsHookFor(dir, afterCommit),
      fetched: lockHeld ? { ok: true } : undefined,
      deadline,
      basis,
    });
  if (lockHeld) return go();
  return withSpecsLock(go, { home, waitMs: deadline && Math.max(0, deadline - Date.now()) });
}
