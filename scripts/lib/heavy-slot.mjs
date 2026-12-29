// A machine-wide FIFO slot for heavy local jobs (verify, docker image builds, Playwright, DB specs).
//
// WHY (lead ruling 2026-10-10): on a shared dev host 3-4 heavy jobs ran at once, the CPU sat at
// 100% for hours, a ~15 min verify took 2 h+ and tests that pass alone timed out under load. Telling
// lanes to throttle by hand does not hold, so the scripts that start heavy work take this slot
// themselves. Files only, no daemon:
//
//   <dir>/queue/<zero-padded ms>-<pid>-<rand>.json   a waiter's ticket (heartbeat rewritten every 30 s)
//   <dir>/slot-<i>.lock                              the holder (created with the atomic `wx` flag)
//   <dir>/history.jsonl                              one line per finished hold, last 500 kept
//
// A ticket is granted only when it is the OLDEST live ticket AND a slot file can be created.
// An entry is STALE when its pid is dead, its heartbeat is older than STALE_MS, or it was written by
// another host; whoever sees a stale entry removes it. A hard kill therefore frees the slot ~2 min
// later. Nested use (`heavy-slot run -- git push` -> pre-push -> verify) is a no-op through
// RF_HEAVY_SLOT_TOKEN. A waiter FAILS CLOSED (nothing runs without the slot, no test is skipped) in
// two cases: the current holder has held the slot past MAX_HOLD while still heartbeating (wedged but
// alive), or the total wait passed the long MAX_WAIT backstop. A queue of several healthy jobs is
// NOT a reason to give up.
//
// Priority lane (owner 2026-11-22): `RF_HEAVY_SLOT_PRIORITY=high git push ...` (set in the env of the WAITING
// process) writes `priority: "high"` on its ticket. Grant order is then: high tickets first (FIFO among themselves),
// then normal tickets (FIFO); a normal ticket queued over 120 min ago (PRIORITY_AGE_CAP_MS, fixed, from the ticket name) counts as high; the capped and stale rules still apply. A ticket without the field is normal, so with no
// switch the order is exactly the old one. GRANT_RULE is NOT bumped: a waiter on older code ignores the field, sees plain
// FIFO and may still take a free slot (the atomic `wx` lock picks one winner), so nobody is stranded; it just does not
// defer to a high ticket that queued behind it. Priority is therefore guaranteed only against new-code waiters.
//
// A `max-mem` file in the dir works the same way for the memory cap.
// A `max-cpu` file in the dir (integer percent 1..95; 96-100 are invalid and ignored, never clamped) overrides every waiter's cpu cap, re-read on each
// check (like `slots`); a bad file logs one warning per reason, a valid one that changes the cap one line per value.
//
// Knobs (env): RF_HEAVY_SLOT_DIR, RF_HEAVY_SLOTS (default 1), RF_HEAVY_SLOT_MAX_WAIT_MIN (default
// 720), RF_HEAVY_SLOT_MAX_HOLD_MIN (default 90; the HOLDER enforces it too, W-759: at the cap it ends its own job's
// process tree and releases the slot with exit 76 and `capped: true` in history; waiters give up only HOLD_GRACE after the cap, so a
// queued job gets the slot the holder just freed), RF_HEAVY_SLOT=off (owner/lead escape hatch, loud), CI (no slot, silent). Test-only timing
// knobs: RF_HEAVY_SLOT_POLL_MS, RF_HEAVY_SLOT_HEARTBEAT_MS.
//
// Node's spawnSync blocks the event loop, so the heartbeat could never fire: callers must run the
// guarded work with `spawnAsync` below (or any awaited async spawn).
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFreeSpaceGb, meetsThreshold } from "../janitor.mjs";

export const DEFAULT_SLOTS = 1;
export const HEARTBEAT_MS = 30_000;
export const STALE_MS = 120_000;
export const DEFAULT_MAX_WAIT_MIN = 720;
export const DEFAULT_MAX_HOLD_MIN = 90;
export const PRIORITY_AGE_CAP_MS = 120 * 60_000; // a normal ticket older than this joins the high group (SA-1230)
export const HOLD_GRACE_MS = 5 * 60_000; // waiters give up at cap + this, never at the cap itself
export const HOLD_KILL_MS = 15_000; // after the cap's SIGTERM the holder releases the slot regardless of fn
export const HOLD_CAP_EXIT_CODE = 76; // the job was ended at the hold cap
export const POLL_MS = 1_000;
export const WAIT_LOG_MS = 60_000;
export const HISTORY_MAX_LINES = 500;
export const TIMEOUT_EXIT_CODE = 75;
/**
 * Version of the grant rule (who is first in line) a waiter applies. Every ticket records it; bump it when nextGrant
 * changes what a waiter does, so a fresh waiter can tell a ticket whose waiter follows an older rule (or none: tickets
 * written before this field) and not queue behind it. See ticketStale / formatStatus.
 */
export const GRANT_RULE = 1;

// ---------------------------------------------------------------------------------------------
// Pure helpers (exported for the self-test; no fs, no clock unless passed in)
// ---------------------------------------------------------------------------------------------

/** RF_HEAVY_SLOTS -> a positive integer, else DEFAULT_SLOTS. */
export function parseSlots(raw) {
  const n = Number(raw);
  return typeof raw === "string" && raw.trim() !== "" && Number.isInteger(n) && n > 0
    ? n
    : DEFAULT_SLOTS;
}

/** Largest slot count the machine-wide slots file may set; a bigger number is a typo, not a plan. */
export const MAX_SLOTS_FILE = 16;

/**
 * Decode a slots file's bytes: UTF-8 (BOM allowed) or UTF-16 LE/BE with a BOM (PowerShell 5.1 `echo 4 > slots`).
 * Returns null for a UTF-16 body with an odd byte count (a torn or foreign file), never throws on its own.
 */
function decodeSlotsBytes(buf) {
  const le = buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe;
  const be = buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff;
  if (le || be) {
    const body = buf.subarray(2);
    if (body.length % 2 !== 0) return null;
    return le ? body.toString("utf16le") : Buffer.from(body).swap16().toString("utf16le");
  }
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf)
    return buf.subarray(3).toString("utf8");
  return buf.toString("utf8");
}

/**
 * The machine-wide slot count file `<dir>/slots`: { state: "absent" } | { state: "ok", value } |
 * { state: "invalid", reason }. A plain decimal integer 1..MAX_SLOTS_FILE, in UTF-8 or BOM'd UTF-16;
 * anything else (0, 17, 0x10, 4.5, words, a BOM-less UTF-16 file) is invalid and the waiter keeps its own count.
 */
export function inspectSlotsFile(dir) {
  let buf;
  try {
    buf = fs.readFileSync(path.join(dir, "slots"));
  } catch {
    return { state: "absent" };
  }
  let raw;
  try {
    const text = decodeSlotsBytes(buf);
    if (text === null) return { state: "invalid", reason: "UTF-16 body has an odd byte count" };
    raw = text.trim();
  } catch (e) {
    return {
      state: "invalid",
      reason: `unreadable: ${e instanceof Error ? e.message : "decode error"}`,
    };
  }
  if (!/^[0-9]+$/.test(raw)) {
    return {
      state: "invalid",
      reason: `not a plain decimal integer: ${JSON.stringify(raw.slice(0, 20))}`,
    };
  }
  const n = Number(raw);
  if (n < 1 || n > MAX_SLOTS_FILE) {
    return { state: "invalid", reason: `${n} is outside 1..${MAX_SLOTS_FILE}` };
  }
  return { state: "ok", value: n };
}

/**
 * The machine-wide slot count: an optional `<dir>/slots` file. When valid it overrides every waiter's own
 * RF_HEAVY_SLOTS / opts.slots (strict FIFO means one waiter started with a smaller count at the head would
 * otherwise block the whole queue while higher slots sit free). Absent or invalid -> null.
 */
export function readSlotsFile(dir) {
  const f = inspectSlotsFile(dir);
  return f.state === "ok" ? f.value : null;
}

/**
 * The machine-wide cpu cap file `<dir>/max-cpu` (owner 2026-11-22): a plain integer percent 1..95 (96-100 are ignored, not clamped: owner cap 95) that overrides every
 * waiter's own RF_HEAVY_SLOT_MAX_CPU_PCT, re-read on each check like `slots`, so the cap moves without restarting
 * waiters. { state: "absent" } | { state: "ok", value } | { state: "invalid", reason } (invalid = ignored).
 */
export function inspectMaxCpuFile(dir) {
  return inspectPercentFile(dir, "max-cpu");
}

/**
 * The machine-wide memory cap file `<dir>/max-mem`: same format and rules as `max-cpu` (plain integer percent 1..95, 96-100 ignored
 * not clamped, UTF-8 or BOM'd UTF-16), overriding every waiter's own RF_HEAVY_SLOT_MAX_MEM_PCT, re-read on each check.
 */
export function inspectMaxMemFile(dir) {
  return inspectPercentFile(dir, "max-mem");
}

function inspectPercentFile(dir, name) {
  let raw;
  try {
    raw = decodeSlotsBytes(fs.readFileSync(path.join(dir, name)))?.trim();
  } catch {
    return { state: "absent" };
  }
  if (raw === undefined) return { state: "invalid", reason: "UTF-16 body has an odd byte count" };
  if (!/^[0-9]+$/.test(raw))
    return {
      state: "invalid",
      reason: `not a plain decimal integer: ${JSON.stringify(raw.slice(0, 20))}`,
    };
  const n = Number(raw);
  return n >= 1 && n <= 95
    ? { state: "ok", value: n }
    : { state: "invalid", reason: `${n} is outside 1..95` };
}

/** One log line for a cap file: why an invalid one is ignored, or that a valid one overrides the waiter's own cap; else null. */
function capFileNote(name, dir, f, ownCap, what) {
  if (f.state === "invalid")
    return `ignoring ${dir}/${name} (${f.reason}); using this waiter's own ${what} cap ${ownCap}%`;
  if (f.state === "ok" && f.value !== ownCap)
    return `using machine-wide ${name} ${f.value}% from ${dir}/${name} (own cap ${ownCap}%)`;
  return null;
}

function parseMinutesMs(raw, fallbackMin) {
  const m = Number(raw);
  const ok = typeof raw === "string" && raw.trim() !== "" && Number.isFinite(m) && m >= 0;
  return (ok ? m : fallbackMin) * 60_000;
}

/** RF_HEAVY_SLOT_MAX_WAIT_MIN (minutes, fractions allowed) -> ms; unset/invalid -> 720 min. */
export function parseMaxWaitMs(raw) {
  return parseMinutesMs(raw, DEFAULT_MAX_WAIT_MIN);
}

/** RF_HEAVY_SLOT_MAX_HOLD_MIN (minutes, fractions allowed) -> ms; unset/invalid -> 90 min. */
export function parseMaxHoldMs(raw) {
  return parseMinutesMs(raw, DEFAULT_MAX_HOLD_MIN);
}

// Owner cap (2026-10-25: "keep the CPU usage less than 80% and memory less than 80% too"): a job that
// is first in line and has a free slot still waits while the MACHINE is above either threshold.
export const DEFAULT_MAX_LOAD_PCT = 80;
export const LOAD_SAMPLE_MS = 3_000;

/** RF_HEAVY_SLOT_MAX_CPU_PCT / _MEM_PCT -> a percent in (0, 100], else 80. 100 never blocks (both at 100 skips the ~3 s sample). */
export function parseLoadPct(raw) {
  const n = Number(raw);
  return raw !== undefined && raw !== "" && Number.isFinite(n) && n > 0 && n <= 100
    ? n
    : DEFAULT_MAX_LOAD_PCT;
}

/** Why the machine is too busy to start a heavy job, or null. `load` is { cpuPct, memPct }. */
export function loadOverReason({ cpuPct, memPct }, { maxCpuPct, maxMemPct }) {
  if (cpuPct > maxCpuPct) return `cpu ${Math.round(cpuPct)}% > ${maxCpuPct}%`;
  if (memPct > maxMemPct) return `memory ${Math.round(memPct)}% > ${maxMemPct}%`;
  return null;
}

/** Busy share (0-100) between two per-core `{ idle, total }` tick snapshots; no elapsed ticks -> 0. */
export function cpuPctFromTimes(before, after) {
  let idle = 0;
  let total = 0;
  after.forEach((a, i) => {
    idle += a.idle - (before[i]?.idle ?? 0);
    total += a.total - (before[i]?.total ?? 0);
  });
  return total > 0 ? Math.round(((total - idle) / total) * 1000) / 10 : 0;
}

const cpuTicks = (cpus) =>
  cpus.map((c) => {
    const t = c.times;
    return { idle: t.idle, total: t.user + t.nice + t.sys + t.idle + t.irq };
  });

/**
 * Reclaimable bytes from `vm_stat` text: (free + inactive + speculative) pages x page size, or null when it
 * does not parse. macOS keeps most RAM in inactive/cached pages, so os.freemem() alone reads "full" there.
 */
export function parseVmStat(text) {
  const size = /page size of (\d+) bytes/.exec(text ?? "")?.[1];
  const pages = (name) =>
    Number(new RegExp(`^Pages ${name}:\\s+(\\d+)`, "m").exec(text ?? "")?.[1]);
  const [free, inactive, speculative] = [pages("free"), pages("inactive"), pages("speculative")];
  if (!size || [free, inactive, speculative].some(Number.isNaN)) return null;
  return (free + inactive + speculative) * Number(size);
}

function vmStatText() {
  return execFileSync("vm_stat", { encoding: "utf8", timeout: 5000 });
}

/**
 * One machine-wide reading: CPU busy share over `sampleMs`, and the used share of memory (reclaimable pages count
 * as free on darwin, falling back to os.freemem). Everything is injectable.
 */
export async function sampleMachineLoad({
  cpus = os.cpus,
  freemem = os.freemem,
  totalmem = os.totalmem,
  platform = process.platform,
  vmStat = vmStatText,
  sleep: wait = (ms) => new Promise((r) => setTimeout(r, ms)),
  sampleMs = LOAD_SAMPLE_MS,
} = {}) {
  const before = cpuTicks(cpus());
  await wait(sampleMs);
  const cpuPct = cpuPctFromTimes(before, cpuTicks(cpus()));
  const total = totalmem();
  let free = freemem();
  if (platform === "darwin") {
    try {
      free = parseVmStat(vmStat()) ?? free;
    } catch {
      /* keep os.freemem() */
    }
  }
  return { cpuPct, memPct: total > 0 ? Math.round(((total - free) / total) * 1000) / 10 : 0 };
}

/**
 * The hold cap a holder is judged by: the one its own lock entry records (a job that raised
 * RF_HEAVY_SLOT_MAX_HOLD_MIN, like graph-refresh's full run), else the reader's. Judging a raised-cap holder by
 * the reader's 90 min default made every waiter give up on a healthy 3 h build (R-1353).
 */
export function holderCapMs(holder, maxHoldMs) {
  const own = Number(holder?.maxHoldMs);
  return Number.isFinite(own) && own > 0 ? own : maxHoldMs;
}

/** A (live, heartbeating) holder that has held its slot longer than its hold cap plus `graceMs`. */
export function holderOverCap(holder, now, maxHoldMs, graceMs = 0) {
  return Boolean(holder) && now - holder.startedAt > holderCapMs(holder, maxHoldMs) + graceMs;
}

/** A positive-number env knob in ms (test-only timing knobs), else the default. */
export function parseMs(raw, fallback) {
  const n = Number(raw);
  return typeof raw === "string" && raw.trim() !== "" && Number.isFinite(n) && n > 0 ? n : fallback;
}

/**
 * Every npm verb (and alias) that runs lifecycle scripts on install. Source: npm 11.9
 * `lib/utils/cmd-list.js` (`shorthands`/`aliases`) plus `npm help install` / `npm help ci`.
 */
export const NPM_INSTALL_VERBS = new Set([
  "ci",
  "clean-install",
  "ic",
  "install-clean",
  "isntall-clean",
  "install",
  "i",
  "add",
  "in",
  "ins",
  "inst",
  "insta",
  "instal",
  "isnt",
  "isnta",
  "isntal",
  "isntall",
  "it",
  "install-test",
  "cit",
  "install-ci-test",
  "clean-install-test",
  "sit",
  // other verbs that reify node_modules and run lifecycle scripts (R-216 MEDIUM-1)
  "update",
  "up",
  "upgrade",
  "udpate",
  "rebuild",
  "rb",
  "dedupe",
  "ddp",
  "find-dupes",
]);

/** npm global/config options that consume the NEXT arg unless written `--opt=value`. */
const NPM_VALUE_OPTS = new Set([
  "--prefix",
  "-C",
  "-w",
  "--workspace",
  "--loglevel",
  "--registry",
  "--userconfig",
  "--globalconfig",
  "--cache",
  "--include",
  "--omit",
  "--tag",
  "--otp",
  "--install-strategy",
  "--before",
  "--scope",
  "--omit-lockfile-disabled",
  "--lockfile-version",
  "--audit-level",
  "--fetch-retries",
  "--logs-dir",
  "--logs-max",
  "--script-shell",
  "--node-options",
  "--cafile",
  "--ca",
  "--proxy",
  "--https-proxy",
  "--noproxy",
  "--auth-type",
  "--package",
  "-c",
  "--call",
  "--json-pointer",
]);

/** Commands that run another command from their own arguments: shells, and wrappers such as `env X=1 npm ci`. */
const SHELLS = new Set([
  "sh",
  "bash",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "cmd",
  "powershell",
  "pwsh",
  "env",
  "time",
  "nice",
  "nohup",
  "sudo",
  "doas",
  "command",
  "exec",
  "start",
  "corepack",
]);

/**
 * The words after each `npm` among the arguments of a shell or wrapper, however they were split: `sh -c 'a && npm ci'`
 * (one string), `cmd /c npm ci` and `powershell -Command npm ci` (one word each). The arguments are joined and scanned as
 * one command line, so an argument without a space is not skipped.
 */
function* npmCallsInShell(args) {
  for (const seg of args
    .map(String)
    .join(" ")
    .split(/&&|\|\||[;|\n]/)) {
    const w = seg
      .replace(/['"`()]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    for (let i = 0; i < w.length; i++) {
      const name = path.basename(w[i]).replace(/\.(cmd|exe)$/i, "");
      if (name.toLowerCase() === "npm") yield w.slice(i + 1);
    }
  }
}

const exeBase = (c) =>
  String(c ?? "")
    .split(/[\\/]/)
    .pop()
    .replace(/\.(cmd|exe|bat|ps1)$/i, "")
    .toLowerCase();
const GIT_VALUE_OPTS = new Set([
  "-C",
  "-c",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--exec-path",
]);

const API_WORKSPACES = new Set(["apps/api", "@routeflow/api"]);
const API_RATCHET_RE = /(^|[\\/])check-types-ratchet\.mjs$/;

/** True when npm args aim at the API workspace and nothing else (-w / --workspace / --prefix / -C, any form). */
function apiOnlyNpm(list) {
  let api = false;
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--") break;
    if (a === "-ws" || a === "--workspaces" || a.startsWith("--workspaces=")) return false;
    const m = /^(-w|--workspace|--prefix|-C)(?:=(.*))?$/.exec(a);
    if (!m) continue;
    const v = m[2] ?? list[++i];
    const ws = String(v ?? "")
      .replace(/\\/g, "/")
      .replace(/^\.\//, "")
      .replace(/\/+$/, "");
    if (!API_WORKSPACES.has(ws)) return false;
    api = true;
  }
  return api;
}

/**
 * A6 (infra review 2026-12-01): why `cmd args` runs WITHOUT a heavy slot, or null when it takes one. A `git push`
 * and a whole `npm run verify` take a verify seat and then their own slot inside (lock order: seat, then slot).
 * Wrapped in a slot they held it idle while their verify waited up to 60 min for a seat whose holders were queued
 * for that same slot; and the network part of a push never needs a slot.
 * Mac 12-02: the API type ratchet (`npm run check-types` aimed at apps/api alone, or the ratchet script itself) waits
 * for free RAM first and then takes its own slot; held in a slot around it, that RAM wait starved every queued job.
 */
export function unslottedReason(cmd, args = []) {
  const c = String(cmd ?? "").trim();
  const base = exeBase(c);
  const list = args.map(String);
  const why = (what) =>
    `heavy-slot: "${what}" runs WITHOUT a slot: it takes a verify seat and then its own slot inside, and a slot ` +
    "held around it sat idle while it waited for a seat (A6, 12-01). Running it now.";
  const whyApi = (what) =>
    `heavy-slot: "${what}" runs WITHOUT a slot: the API ratchet waits for free RAM first and then takes its own slot ` +
    "(it also waits for another type check outside any slot), and a slot held around it starved every queued job " +
    "while it waited for RAM (Mac 12-02). Running it now.";
  if (base === "git") {
    for (let i = 0; i < list.length; i++) {
      if (!list[i].startsWith("-")) return list[i] === "push" ? why("git push") : null;
      if (GIT_VALUE_OPTS.has(list[i])) i++;
    }
    return null;
  }
  if (base === "npm") {
    const at = npmVerbIndex(list);
    const verb = at < 0 ? "" : list[at].toLowerCase();
    if (verb !== "run" && verb !== "run-script") return null;
    const script = list.slice(at + 1).find((a) => !a.startsWith("-"));
    if (script === "verify") return why("npm run verify");
    return script === "check-types" && apiOnlyNpm(list)
      ? whyApi("npm run check-types -w apps/api")
      : null;
  }
  if (base === "node") {
    const file = list.find((a) => !a.startsWith("-"));
    return file && API_RATCHET_RE.test(file) ? whyApi("node check-types-ratchet.mjs") : null;
  }
  if (/\s/.test(c)) {
    const words = c.split(/\s+/);
    return unslottedReason(words[0], [...words.slice(1), ...list]);
  }
  if (!SHELLS.has(base)) return null;
  for (const seg of list.join(" ").split(/&&|\|\||[;|\n]/)) {
    const w = seg
      .replace(/['"`()]/g, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    for (let i = 0; i < w.length; i++) {
      const b = exeBase(w[i]);
      if (b !== "git" && b !== "npm" && b !== "node") continue;
      const r = unslottedReason(w[i], w.slice(i + 1));
      if (r) return r;
    }
  }
  return null;
}

function npmVerbIndex(args) {
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i]);
    if (!a.startsWith("-")) return i;
    if (NPM_VALUE_OPTS.has(a)) i++; // `--prefix dir`: skip the value too
  }
  return -1;
}

/** Last of --ignore-scripts / --ignore-scripts=<v> / --no-ignore-scripts wins; null = not given. */
function argIgnoreScripts(args) {
  let v = null;
  for (const a of args.map(String)) {
    if (a === "--ignore-scripts" || a === "--ignore-scripts=true") v = true;
    else if (a === "--no-ignore-scripts" || a === "--ignore-scripts=false") v = false;
  }
  return v;
}

function envIgnoreScripts(env) {
  for (const k of ["npm_config_ignore_scripts", "NPM_CONFIG_IGNORE_SCRIPTS"]) {
    if (String(env[k]).toLowerCase() === "true") return true;
  }
  return false;
}

/** True when `cmd args` is an npm install-family verb (`ci`, `install`, aliases; shell-string form too). */
export function isNpmInstall(cmd, args = []) {
  const c = String(cmd ?? "").trim();
  if (/\s/.test(c)) {
    const words = c.split(/\s+/);
    return isNpmInstall(words[0], [...words.slice(1), ...args]);
  }
  const base = path
    .basename(c)
    .replace(/\.(cmd|exe|bat|ps1)$/i, "")
    .toLowerCase();
  if (SHELLS.has(base)) return [...npmCallsInShell(args)].some((w) => isNpmInstall("npm", w));
  if (base !== "npm") return false;
  const list = args.map(String);
  const at = npmVerbIndex(list);
  return at >= 0 && NPM_INSTALL_VERBS.has(list[at].toLowerCase());
}

/** The `--prefix`/`-C` value of the LAST npm install call in `cmd args` (raw, unresolved), or null. */
export function npmInstallPrefix(cmd, args = []) {
  const c = String(cmd ?? "").trim();
  if (/\s/.test(c)) {
    const words = c.split(/\s+/);
    return npmInstallPrefix(words[0], [...words.slice(1), ...args]);
  }
  const base = path
    .basename(c)
    .replace(/\.(cmd|exe|bat|ps1)$/i, "")
    .toLowerCase();
  const lists = SHELLS.has(base) ? [...npmCallsInShell(args)] : base === "npm" ? [args] : [];
  let found = null;
  for (const list of lists.map((l) => l.map(String))) {
    if (!isNpmInstall("npm", list)) continue;
    found = null;
    for (let i = 0; i < list.length; i++) {
      const m = /^--prefix=(.*)$/.exec(list[i]);
      if (m) found = m[1];
      else if ((list[i] === "--prefix" || list[i] === "-C") && i + 1 < list.length)
        found = list[++i];
    }
  }
  return found || null;
}

/**
 * Why `cmd args` must not run under the slot, or null. A bare `npm ci` / `npm install` (or any alias
 * of them, after npm's own global options) runs the lifecycle scripts (husky `prepare`), which
 * rewrite core.hooksPath and silently turn the worktree's pre-push hooks off (W-679); it must carry
 * `--ignore-scripts` (or npm_config_ignore_scripts=true). Shell-string forms (`"npm ci"`,
 * `sh -c 'npm ci'`) are parsed too, so they cannot sidestep the guard.
 */
export function bareNpmReason(cmd, args = [], env = process.env) {
  const c = String(cmd ?? "").trim();
  if (/\s/.test(c)) {
    // one shell-string "command": split it and judge the first command word as `cmd`.
    const words = c.split(/\s+/);
    return bareNpmReason(words[0], [...words.slice(1), ...args], env);
  }
  const base = path
    .basename(c)
    .replace(/\.(cmd|exe|bat|ps1)$/i, "")
    .toLowerCase();
  if (SHELLS.has(base)) {
    for (const w of npmCallsInShell(args)) {
      const r = bareNpmReason("npm", w, env);
      if (r) return r;
    }
    return null;
  }
  if (base !== "npm") return null;
  const list = args.map(String);
  const at = npmVerbIndex(list);
  if (at < 0) return null;
  const verb = list[at].toLowerCase();
  if (!NPM_INSTALL_VERBS.has(verb)) return null;
  const viaArg = argIgnoreScripts(list);
  if (viaArg !== null ? viaArg : envIgnoreScripts(env)) return null;
  return (
    `heavy-slot: refusing a bare \`npm ${verb}\`: its lifecycle scripts rewrite core.hooksPath and ` +
    `switch the pre-push hooks off. Re-run with \`--ignore-scripts\`. Nothing was run.`
  );
}

export function resolveDir(env = process.env, home = os.homedir()) {
  return env.RF_HEAVY_SLOT_DIR || path.join(home, ".routeflow", "heavy-slot");
}

/** `queue/` file name: sorts lexicographically == by enqueue time (ms is zero padded). */
export function ticketName(ms, pid, rand) {
  return `${String(ms).padStart(15, "0")}-${pid}-${rand}.json`;
}

/** True when a ticket was written under an older grant rule than this code applies, or under none. */
export function ticketStale(entry) {
  return !Number.isInteger(entry?.rule) || entry.rule < GRANT_RULE;
}

/** Oldest first. Entries are `{ name, ... }`. Does not mutate. */
export function orderTickets(entries) {
  return [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

/** `process.kill(pid, 0)`: ESRCH = dead, EPERM = alive (just not ours to signal). */
export function pidAlive(pid, kill = process.kill.bind(process)) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    kill(pid, 0);
    return true;
  } catch (e) {
    return e?.code === "EPERM";
  }
}

/**
 * Why an entry is stale, or null when it is live. `entry` is the parsed ticket/lock JSON, or
 * `{ unreadable: true, mtimeMs }` for a file caught mid-write or corrupt (judged on its mtime).
 */
export function staleReason(
  entry,
  { now, hostname, staleMs = STALE_MS, alive = pidAlive } = { now: Date.now() },
) {
  if (!entry) return "missing";
  if (entry.unreadable) return now - entry.mtimeMs > staleMs ? "unreadable" : null;
  if (entry.host !== hostname) return "other-host";
  if (!alive(entry.pid)) return "dead-pid";
  if (!(now - entry.heartbeatAt <= staleMs)) return "heartbeat";
  return null;
}

/** Labels of the jobs that hold a slot the longest and together exhaust memory: full `verify` runs and the pre-push gate (the runbook's `push` label). */
const CAPPED_LABEL = /verify|pre-?push|\bpush\b/i;
export const DEFAULT_CAPPED_MAX = 2;

/** Install class: at most ONE install holds a slot at a time (fixed, no env var), and one needs this much free disk. */
export const INSTALL_MIN_FREE_GB = 10;
export const INSTALL_FLOOR_WAIT_MS = 15 * 60_000;
export const INSTALL_FLOOR_EXIT_CODE = 3;

/** "install" when the COMMAND is an npm install-family call (never decided by the label), else "job". */
export const jobKind = (cmd, args = []) => (isNpmInstall(cmd, args) ? "install" : "job");

/** The install waited under INSTALL_MIN_FREE_GB for INSTALL_FLOOR_WAIT_MS; npm never ran. Exit ${INSTALL_FLOOR_EXIT_CODE}. */
export class InstallFloorError extends Error {
  constructor(message) {
    super(message);
    this.name = "InstallFloorError";
  }
}

/** RF_HEAVY_SLOT_PRIORITY: "high" (any case) or null. */
export function parsePriority(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase() === "high"
    ? "high"
    : null;
}

export function isCappedLabel(label) {
  return CAPPED_LABEL.test(label ?? "");
}

/** RF_HEAVY_SLOT_CAPPED_MAX: a positive integer, else the default. */
export function parseCappedMax(raw) {
  const n = Number(String(raw ?? "").trim());
  return Number.isInteger(n) && n > 0 ? n : DEFAULT_CAPPED_MAX;
}

/**
 * The grant decision for the ticket `myName` given the live, ordered ticket names and free slots. Strict FIFO,
 * except that a ticket in `capped` is skipped while `cappedHeld` slots are already held by capped jobs
 * (`cappedMax`): the oldest ELIGIBLE ticket is first in line, so a capped head never blocks an uncapped job behind it.
 */
export function nextGrant({
  order,
  myName,
  freeSlots,
  capped,
  cappedHeld = 0,
  cappedMax = Infinity,
  install,
  installHeld = 0,
  stale,
  high,
  now,
}) {
  // `high` (names of priority tickets): they go first, FIFO among themselves, then the rest. Empty/absent = plain FIFO.
  // A normal ticket older than PRIORITY_AGE_CAP_MS (age from the NAME's queuedAt ms, never the JSON) joins the high group
  // in queue order, so a high ticket never starves it and an older high ticket is never jumped.
  if (typeof now !== "number" || !Number.isFinite(now))
    throw new Error("nextGrant: `now` must be a finite number (the age cap needs it)");
  const up = (n) => high?.has(n) || now - Number(n.slice(0, 15)) > PRIORITY_AGE_CAP_MS;
  if (high?.size) order = [...order.filter(up), ...order.filter((n) => !up(n))];
  const idx = order.indexOf(myName);
  const atCap = cappedHeld >= cappedMax;
  const installBusy = installHeld >= 1; // install cap is 1: a queued install is skipped, never a blocker
  // A ticket written under an older grant rule (or none) is not first in line: its waiter does not apply this rule, so
  // it may be unable to take the free slot, and everyone behind it would wait on a slot nobody takes. It keeps its
  // position (the wait line stays truthful) and still gets the slot if it wins the lock itself.
  const head = order.find(
    (n) =>
      !(n !== myName && stale?.has(n)) &&
      !(atCap && capped?.has(n)) &&
      !(installBusy && install?.has(n)),
  );
  return {
    position: idx + 1, // 0 = my ticket is not in the list
    total: order.length,
    grant: idx !== -1 && order[idx] === head && freeSlots > 0,
  };
}

export function formatWaitLine({ position, total, holder, now, priority }) {
  const held = holder
    ? `held by ${holder.label} on ${holder.branch || "?"}, pid ${holder.pid}, ${(
        Math.max(0, now - (holder.startedAt ?? now)) / 60_000
      ).toFixed(1)} min`
    : "held by (none yet)";
  return `heavy-slot: waiting${priority === "high" ? " (priority)" : ""} (position ${position} of ${total}) — ${held}`;
}

/** Keep the last `max` non-empty lines of a history file's text. */
export function trimHistoryText(text, max = HISTORY_MAX_LINES) {
  const lines = text.split("\n").filter(Boolean);
  return lines.length <= max ? null : `${lines.slice(-max).join("\n")}\n`;
}

/** One history record (ISO times; waitSec/heldSec to the millisecond). */
export function historyRecord(lease, endedAt, exit, extra = {}) {
  return {
    kind: lease.kind ?? "job",
    ...(lease.priority ? { priority: lease.priority } : {}),
    ...(lease.freeGbBefore === undefined ? {} : { freeGbBefore: lease.freeGbBefore }),
    label: lease.label,
    branch: lease.branch,
    host: lease.host,
    pid: lease.pid,
    queuedAt: new Date(lease.queuedAt).toISOString(),
    startedAt: new Date(lease.startedAt).toISOString(),
    endedAt: new Date(endedAt).toISOString(),
    waitSec: Math.round(lease.startedAt - lease.queuedAt) / 1000,
    heldSec: Math.round(endedAt - lease.startedAt) / 1000,
    exit,
    ...extra,
  };
}

// ---------------------------------------------------------------------------------------------
// Filesystem layer
// ---------------------------------------------------------------------------------------------

const lockPath = (dir, i) => path.join(dir, `slot-${i}.lock`);
const queueDir = (dir) => path.join(dir, "queue");
const historyPath = (dir) => path.join(dir, "history.jsonl");

/** Parsed JSON, `{ unreadable, mtimeMs }` when it won't parse, null when the file is gone. */
function readEntry(file) {
  let text;
  let mtimeMs;
  try {
    text = fs.readFileSync(file, "utf8");
    mtimeMs = fs.statSync(file).mtimeMs;
  } catch {
    return null;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : { unreadable: true, mtimeMs };
  } catch {
    return { unreadable: true, mtimeMs };
  }
}

const sameEntry = (a, b) =>
  a && b && (a.unreadable || b.unreadable ? a.unreadable === b.unreadable : a.token === b.token);

/** Removes `file` only if it still holds the entry we judged stale (narrows the reap race). */
function reap(file, judged) {
  const again = readEntry(file);
  if (!again) return;
  if (judged.token !== undefined && !sameEntry(judged, again)) return;
  try {
    fs.unlinkSync(file);
  } catch {
    /* someone else removed it first */
  }
}

/**
 * A6: the live slot lock this process inherited (RF_HEAVY_SLOT_TOKEN, which withHeavySlot sets for its children)
 * as `{ label, pid, branch }`, or null (no token, CI, or that holder is gone). Read-only: reaps nothing.
 */
export function heldSlotFor(
  env = process.env,
  { now = Date.now(), hostname = os.hostname() } = {},
) {
  const token = env.RF_HEAVY_SLOT_TOKEN;
  if (!token || env.CI) return null;
  const { holders } = readState(resolveDir(env), { now, hostname });
  const h = holders.find((x) => x.entry.token === token);
  return h ? { label: h.entry.label, pid: h.entry.pid, branch: h.entry.branch } : null;
}

/** Locks and tickets as they are right now, stale ones removed (`reapStale`) or just flagged. */
export function readState(dir, { now, hostname, staleMs = STALE_MS, alive = pidAlive }, reapStale) {
  const ctx = { now, hostname, staleMs, alive };
  const holders = [];
  const tickets = [];
  const stale = [];
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    /* no dir yet */
  }
  for (const n of names) {
    const m = /^slot-(\d+)\.lock$/.exec(n);
    if (!m) continue;
    const file = path.join(dir, n);
    const entry = readEntry(file);
    if (!entry) continue;
    const reason = staleReason(entry, ctx);
    if (reason) {
      stale.push({ kind: "lock", name: n, entry, reason });
      if (reapStale) reap(file, entry);
    } else holders.push({ index: Number(m[1]), name: n, entry });
  }
  try {
    names = fs.readdirSync(queueDir(dir));
  } catch {
    names = [];
  }
  for (const n of names) {
    if (!n.endsWith(".json")) continue;
    const file = path.join(queueDir(dir), n);
    const entry = readEntry(file);
    if (!entry) continue;
    const reason = staleReason(entry, ctx);
    if (reason) {
      stale.push({ kind: "ticket", name: n, entry, reason });
      if (reapStale) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* gone */
        }
      }
    } else tickets.push({ name: n, entry });
  }
  holders.sort((a, b) => (a.entry.startedAt ?? 0) - (b.entry.startedAt ?? 0));
  return { holders, tickets: orderTickets(tickets), stale };
}

function writeJson(file, obj) {
  fs.writeFileSync(file, JSON.stringify(obj));
}

function readHistoryLines(dir) {
  try {
    return fs.readFileSync(historyPath(dir), "utf8").split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

function appendHistory(dir, record) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(historyPath(dir), `${JSON.stringify(record)}\n`);
    const trimmed = trimHistoryText(fs.readFileSync(historyPath(dir), "utf8"));
    if (trimmed) fs.writeFileSync(historyPath(dir), trimmed);
  } catch {
    /* history is a convenience; never fail the job over it */
  }
}

export class HeavySlotTimeout extends Error {
  constructor(message, holder) {
    super(message);
    this.name = "HeavySlotTimeout";
    this.holder = holder;
  }
}

function describeHolder(holder) {
  return holder
    ? `${holder.label} on ${holder.branch || "?"} (pid ${holder.pid}, host ${holder.host}, cwd ${holder.cwd})`
    : "nobody (slot files not yet free)";
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------
// Child tracking (signals are forwarded to the child first)
// ---------------------------------------------------------------------------------------------

const activeChildren = new Set();
let interruptedBy = null;
let ownGroups = false; // POSIX, while this process holds a slot: each child leads its own process group (W-3563)
let holdExpired = false; // W-759: the holder's cap fired; no further child may start under this lease

/** Awaited async spawn with the heartbeat free to run. Resolves `{ status, signal, error }`. */
export function activeChildCount() {
  return activeChildren.size;
}

export function spawnAsync(cmd, args = [], options = {}) {
  return new Promise((resolve) => {
    if (interruptedBy) {
      resolve({ status: interruptedBy === "SIGINT" ? 130 : 143, signal: interruptedBy });
      return;
    }
    if (holdExpired) {
      resolve({ status: HOLD_CAP_EXIT_CODE, signal: null });
      return;
    }
    let child;
    const group = ownGroups;
    try {
      child = spawn(cmd, args, {
        stdio: "inherit",
        ...options,
        ...(group ? { detached: true } : {}),
      });
    } catch (error) {
      resolve({ status: null, signal: null, error });
      return;
    }
    child.signalPid = group && child.pid ? -child.pid : child.pid; // negative = the whole group
    activeChildren.add(child);
    let done = false;
    const finish = (r) => {
      if (done) return;
      done = true;
      activeChildren.delete(child);
      resolve(r);
    };
    // 'exit' (not only 'close'): 'close' waits for every holder of the child's stdio, and an exited child's PID may be reused;
    // an exited child must never be a target of the cap's kill (SA review of #3688).
    // Except at the cap: a group outlives its first process, and its id is not reused while a member lives.
    const groupLives = () =>
      group && holdExpired && pidAlive(child.pid, () => process.kill(-child.pid, 0));
    child.on("exit", () => groupLives() || activeChildren.delete(child));
    child.on("error", (error) => finish({ status: null, signal: null, error }));
    const close = (code, signal) =>
      groupLives() ? setTimeout(close, 100, code, signal) : finish({ status: code, signal });
    child.on("close", close);
  });
}

function forwardSignal(sig) {
  for (const child of activeChildren) {
    // Already gone: its PID may belong to someone else now. A group still listed here has a live member.
    if (child.signalPid > 0 && (child.exitCode !== null || child.signalCode !== null)) continue;
    try {
      if (process.platform === "win32" && child.pid) {
        // child.kill() only ends the shell on Windows; take the child's own tree down.
        spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
      } else if (child.signalPid) process.kill(child.signalPid, sig);
    } catch {
      /* already gone */
    }
  }
}

// ---------------------------------------------------------------------------------------------
// Acquire / release
// ---------------------------------------------------------------------------------------------

function gitBranch(cwd) {
  try {
    const r = spawnSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd,
      encoding: "utf8",
      timeout: 5000,
    });
    return r.status === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}

function resolveConfig(opts, env) {
  return {
    dir: opts.dir ?? resolveDir(env),
    slots: opts.slots ?? parseSlots(env.RF_HEAVY_SLOTS),
    maxWaitMs: opts.maxWaitMs ?? parseMaxWaitMs(env.RF_HEAVY_SLOT_MAX_WAIT_MIN),
    maxHoldMs: opts.maxHoldMs ?? parseMaxHoldMs(env.RF_HEAVY_SLOT_MAX_HOLD_MIN),
    holdGraceMs: opts.holdGraceMs ?? HOLD_GRACE_MS,
    holdKillMs: opts.holdKillMs ?? HOLD_KILL_MS,
    pollMs: opts.pollMs ?? parseMs(env.RF_HEAVY_SLOT_POLL_MS, POLL_MS),
    heartbeatMs: opts.heartbeatMs ?? parseMs(env.RF_HEAVY_SLOT_HEARTBEAT_MS, HEARTBEAT_MS),
    waitLogMs: opts.waitLogMs ?? WAIT_LOG_MS,
    maxCpuPct: opts.maxCpuPct ?? parseLoadPct(env.RF_HEAVY_SLOT_MAX_CPU_PCT),
    queuedAt: opts.queuedAt, // a job that comes back to the line keeps its first place (W-3563)
    leaveLine: opts.leaveLine, // called with the holders on every poll; what it throws ends the wait, ticket removed
    priority: parsePriority(opts.priority ?? env.RF_HEAVY_SLOT_PRIORITY),
    cappedMax: opts.cappedMax ?? parseCappedMax(env.RF_HEAVY_SLOT_CAPPED_MAX),
    maxMemPct: opts.maxMemPct ?? parseLoadPct(env.RF_HEAVY_SLOT_MAX_MEM_PCT),
    sampleLoad: opts.sampleLoad ?? sampleMachineLoad,
    sampleTimeoutMs: opts.sampleTimeoutMs ?? 2 * LOAD_SAMPLE_MS,
    staleMs: opts.staleMs ?? STALE_MS,
    hostname: opts.hostname ?? os.hostname(),
    now: opts.now ?? Date.now,
    log: opts.log ?? ((m) => console.error(m)),
    kind: opts.kind === "install" ? "install" : "job",
    freeGb: opts.freeGb ?? getFreeSpaceGb,
    minFreeGb: opts.minFreeGb ?? INSTALL_MIN_FREE_GB,
    floorWaitMs: opts.floorWaitMs ?? INSTALL_FLOOR_WAIT_MS,
    label: opts.label || "job",
    branch: opts.branch ?? gitBranch(process.cwd()),
  };
}

/** Runs the sampler under a deadline; a sampler that never answers rejects, which the caller treats as fail-open. */
function sampleWithin(sample, ms) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("load sampler timed out")), ms);
  });
  return Promise.race([sample(), deadline]).finally(() => clearTimeout(timer));
}

/** A live lock carrying this token, if any (re-entrancy check). */
function tokenHeld(cfg, token) {
  const { holders } = readState(cfg.dir, {
    now: cfg.now(),
    hostname: cfg.hostname,
    staleMs: cfg.staleMs,
  });
  return holders.some((h) => h.entry.token === token);
}

/**
 * Waits for the slot. Resolves a lease `{ token, release(exit), ... }`; throws HeavySlotTimeout when
 * the wait cap passes (ticket removed first), or `Error("heavy-slot: interrupted")` when `state`
 * was aborted by a signal.
 */
async function acquire(cfg, state) {
  fs.mkdirSync(queueDir(cfg.dir), { recursive: true });
  const queuedAt = cfg.queuedAt ?? cfg.now();
  const name = ticketName(queuedAt, process.pid, randomBytes(3).toString("hex"));
  const ticketFile = path.join(queueDir(cfg.dir), name);
  const base = {
    pid: process.pid,
    host: cfg.hostname,
    label: cfg.label,
    branch: cfg.branch,
    cwd: process.cwd(),
    queuedAt,
    heartbeatAt: cfg.now(),
    rule: GRANT_RULE,
    ...(cfg.kind === "install" ? { kind: "install" } : {}),
    ...(cfg.priority ? { priority: cfg.priority } : {}),
  };
  writeJson(ticketFile, base);
  const beat = setInterval(() => {
    try {
      writeJson(ticketFile, { ...base, heartbeatAt: cfg.now() });
    } catch {
      /* next beat */
    }
  }, cfg.heartbeatMs);
  beat.unref?.();
  state.cleanup = () => {
    clearInterval(beat);
    try {
      fs.unlinkSync(ticketFile);
    } catch {
      /* gone */
    }
  };

  let lastLog = -Infinity;
  let warnedSlots = null;
  let underFloorSince = null; // install only: when free disk first read under the floor
  const warnedCpu = new Set(); // one max-cpu line per distinct reason / overriding value
  try {
    for (;;) {
      if (state.aborted)
        throw new Error(`heavy-slot: interrupted by ${state.aborted} while waiting`);
      let now = cfg.now();
      const snap = readState(cfg.dir, { now, hostname: cfg.hostname, staleMs: cfg.staleMs }, true);
      if (!fs.existsSync(ticketFile)) writeJson(ticketFile, { ...base, heartbeatAt: now });
      const taken = new Set(snap.holders.map((h) => h.index));
      let free = -1;
      const sf = inspectSlotsFile(cfg.dir);
      if (sf.state === "invalid" && sf.reason !== warnedSlots) {
        warnedSlots = sf.reason;
        cfg.log(`heavy-slot: ignoring ${cfg.dir}/slots (${sf.reason}); using ${cfg.slots} slot(s)`);
      }
      const slotCount = sf.state === "ok" ? sf.value : cfg.slots;
      for (let i = 0; i < slotCount; i++) {
        if (!taken.has(i)) {
          free = i;
          break;
        }
      }
      const entries = snap.tickets.map((t) => ({ name: t.name }));
      const capped = new Set(
        snap.tickets.filter((t) => isCappedLabel(t.entry.label)).map((t) => t.name),
      );
      if (isCappedLabel(cfg.label)) capped.add(name);
      if (!entries.some((t) => t.name === name)) entries.push({ name }); // just (re)written
      const install = new Set(
        snap.tickets.filter((t) => t.entry.kind === "install").map((t) => t.name),
      );
      if (cfg.kind === "install") install.add(name);
      const high = new Set(
        snap.tickets.filter((t) => t.entry.priority === "high").map((t) => t.name),
      );
      if (cfg.priority) high.add(name); // my own ticket, even if just (re)written
      const g = nextGrant({
        order: orderTickets(entries).map((t) => t.name),
        myName: name,
        freeSlots: free < 0 ? 0 : 1,
        capped,
        cappedHeld: snap.holders.filter((h) => isCappedLabel(h.entry.label)).length,
        cappedMax: cfg.cappedMax,
        install,
        installHeld: snap.holders.filter((h) => h.entry.kind === "install").length,
        stale: new Set(snap.tickets.filter((t) => ticketStale(t.entry)).map((t) => t.name)),
        high,
        now,
      });
      // Owner cap: first in line with a free slot, but the machine is too busy -> keep waiting. Sampled only
      // here (sampling takes ~3 s), so a job queued behind another holder costs nothing. A sampler that
      // throws fails open: the cap is a load guard, never a reason to wedge the queue.
      let busy = null;
      // The machine-wide max-cpu / max-mem files win over this waiter's own caps and are re-read on every poll.
      const cf = inspectMaxCpuFile(cfg.dir);
      const mf = inspectMaxMemFile(cfg.dir);
      const maxCpuPct = cf.state === "ok" ? cf.value : cfg.maxCpuPct;
      const maxMemPct = mf.state === "ok" ? mf.value : cfg.maxMemPct;
      for (const note of [
        capFileNote("max-cpu", cfg.dir, cf, cfg.maxCpuPct, "cpu"),
        capFileNote("max-mem", cfg.dir, mf, cfg.maxMemPct, "memory"),
      ]) {
        if (note && !warnedCpu.has(note)) {
          warnedCpu.add(note);
          cfg.log(`heavy-slot: ${note}`);
        }
      }
      if (g.grant && (maxCpuPct < 100 || maxMemPct < 100)) {
        try {
          busy = loadOverReason(await sampleWithin(cfg.sampleLoad, cfg.sampleTimeoutMs), {
            maxCpuPct,
            maxMemPct,
          });
          now = cfg.now(); // the sample took ~3 s: judge the max wait and the wait line on the clock after it
        } catch {
          busy = null;
        }
      }
      cfg.leaveLine?.(snap.holders);
      // Install floor: first in line for an install, but the disk is under the floor -> keep the place and wait;
      // after INSTALL_FLOOR_WAIT_MS under it, give up (exit 3) before npm is ever spawned.
      let freeGbBefore;
      if (g.grant && !busy && cfg.kind === "install") {
        try {
          freeGbBefore = cfg.freeGb();
        } catch {
          freeGbBefore = NaN;
        }
        // A reader that cannot measure fails open (like the load sampler): the floor is a guard, never a wedge.
        if (!Number.isFinite(freeGbBefore)) {
          freeGbBefore = undefined;
          underFloorSince = null;
        } else if (meetsThreshold(freeGbBefore, cfg.minFreeGb)) underFloorSince = null;
        else {
          underFloorSince ??= now;
          const gb = Math.round(freeGbBefore * 10) / 10;
          const msg = `install waits: ${gb} GB free, needs ${cfg.minFreeGb}; run janitor (report-only)`;
          if (now - underFloorSince >= cfg.floorWaitMs)
            throw new InstallFloorError(
              `heavy-slot: ${msg}. Gave up after ${(cfg.floorWaitMs / 60_000).toFixed(0)} min under the floor; npm was not run. Free space (npm run janitor is report-only), then retry.`,
            );
          if (now - lastLog >= cfg.waitLogMs) {
            cfg.log(`heavy-slot: ${msg}`);
            lastLog = now;
          }
          busy = "disk"; // keeps the place, skips the grant, and suppresses the generic wait line below
        }
      }
      if (g.grant && !busy) {
        let fd = null;
        try {
          fd = fs.openSync(lockPath(cfg.dir, free), "wx");
        } catch (e) {
          // Windows reports a lock that is mid-delete as EPERM/EACCES/EBUSY, not EEXIST.
          if (!["EEXIST", "EPERM", "EACCES", "EBUSY"].includes(e?.code)) throw e;
        }
        if (fd !== null) {
          const startedAt = cfg.now();
          const token = randomBytes(8).toString("hex");
          const lock = {
            ...base,
            startedAt,
            heartbeatAt: startedAt,
            token,
            slot: free,
            maxHoldMs: cfg.maxHoldMs, // waiters and status judge this holder by its own cap (R-1353)
            ...(freeGbBefore === undefined ? {} : { freeGbBefore }),
          };
          fs.writeSync(fd, JSON.stringify(lock));
          fs.closeSync(fd);
          state.cleanup();
          state.cleanup = null;
          return makeLease(cfg, lock, free);
        }
      }
      // Wedged but alive: every slot is held by a live holder past the hold cap, so waiting longer
      // cannot end by itself. (A queue of healthy jobs under the cap keeps waiting.)
      if (
        free < 0 &&
        snap.holders.length &&
        snap.holders.every((h) => holderOverCap(h.entry, now, cfg.maxHoldMs, cfg.holdGraceMs))
      ) {
        const holder = snap.holders[0].entry;
        throw new HeavySlotTimeout(
          `heavy-slot: gave up waiting for a slot (position ${g.position} of ${g.total}); ` +
            `held by ${describeHolder(holder)} for ${((now - holder.startedAt) / 60_000).toFixed(1)} min, ` +
            `over the ${(holderCapMs(holder, cfg.maxHoldMs) / 60_000).toFixed(2)} min hold cap (RF_HEAVY_SLOT_MAX_HOLD_MIN) ` +
            `and its ${(cfg.holdGraceMs / 60_000).toFixed(2)} min grace, while still heartbeating (wedged but alive?). Nothing was run. ` +
            `Check \`node scripts/heavy-slot.mjs status\`, then retry.`,
          holder,
        );
      }
      if (now - queuedAt >= cfg.maxWaitMs) {
        const holder = snap.holders[0]?.entry;
        throw new HeavySlotTimeout(
          `heavy-slot: gave up after ${(cfg.maxWaitMs / 60_000).toFixed(2)} min waiting for a slot ` +
            `(position ${g.position} of ${g.total}); held by ${describeHolder(holder)}. ` +
            `Nothing was run. Retry later, or check \`node scripts/heavy-slot.mjs status\`.`,
          holder,
        );
      }
      if (busy === "disk") {
        /* the floor line above is this poll's wait line */
      } else if (now - lastLog >= cfg.waitLogMs && busy) {
        cfg.log(`heavy-slot: waiting for the machine to cool (${busy}; first in line, slot free)`);
        lastLog = now;
      } else if (now - lastLog >= cfg.waitLogMs) {
        cfg.log(
          formatWaitLine({
            position: g.position,
            total: g.total,
            holder: snap.holders[0]?.entry,
            now,
            priority: cfg.priority,
          }),
        );
        lastLog = now;
      }
      await sleep(cfg.pollMs);
    }
  } catch (e) {
    if (state.cleanup) {
      state.cleanup();
      state.cleanup = null;
    }
    throw e;
  }
}

function makeLease(cfg, lock, index) {
  const file = lockPath(cfg.dir, index);
  let warnedLost = false; // the warning is once per lease, not once per heartbeat
  const beat = setInterval(() => {
    const cur = readEntry(file);
    if (cur && !cur.unreadable && cur.token === lock.token) {
      try {
        writeJson(file, { ...lock, heartbeatAt: cfg.now() });
      } catch {
        /* next beat */
      }
    } else if (!warnedLost) {
      warnedLost = true;
      cfg.log("heavy-slot: WARNING our slot lock vanished or was taken over; continuing unguarded");
    }
  }, cfg.heartbeatMs);
  beat.unref?.();
  let released = false;
  return {
    token: lock.token,
    lock,
    release(exit = 0, extra = {}) {
      if (released) return;
      released = true;
      clearInterval(beat);
      const endedAt = cfg.now();
      const cur = readEntry(file);
      if (cur && !cur.unreadable && cur.token === lock.token) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* gone */
        }
      }
      let after = {};
      if (lock.kind === "install") {
        try {
          after = { freeGbAfter: cfg.freeGb() };
        } catch {
          /* the figure is a convenience */
        }
      }
      appendHistory(cfg.dir, historyRecord(lock, endedAt, exit, { ...after, ...extra }));
    },
  };
}

const NOSLOT = Object.freeze({ token: null, held: false });

/**
 * Runs `fn` while holding the heavy-job slot; always releases. `fn` receives `{ token }`
 * (null when no slot was taken: CI / off / re-entrant). Returns fn's result; a numeric result is
 * recorded as the job's exit code in history.
 *
 * opts: { label, branch?, env?, dir?, slots?, queuedAt?, leaveLine?, maxWaitMs?, pollMs?, heartbeatMs?, staleMs?, log?, hostname?, now? }
 */
export async function withHeavySlot(opts, fn) {
  const env = opts.env ?? process.env;
  const log = opts.log ?? ((m) => console.error(m));
  if (env.CI) return fn(NOSLOT);
  if (env.RF_HEAVY_SLOT === "off") {
    log(
      "heavy-slot: WARNING RF_HEAVY_SLOT=off — running WITHOUT the machine-wide heavy-job slot " +
        "(other heavy jobs on this host may run at the same time)",
    );
    return fn(NOSLOT);
  }
  const cfg = resolveConfig({ ...opts, log }, env);

  const inherited = env.RF_HEAVY_SLOT_TOKEN;
  if (inherited && tokenHeld(cfg, inherited))
    return fn({ token: inherited, held: true, reentrant: true });

  const state = { aborted: null, cleanup: null };
  let lease = null;
  const onExit = (code) => lease?.release(code ?? process.exitCode ?? 0);
  const onSignal = (sig) => {
    interruptedBy = sig;
    state.aborted = sig;
    forwardSignal(sig);
    // Another listener (e.g. a script that must drop a database first) owns the exit decision.
    if (process.listenerCount(sig) > 1) return;
    const deadline = Date.now() + 15_000;
    const t = setInterval(() => {
      if (activeChildren.size && Date.now() < deadline) return;
      clearInterval(t);
      state.cleanup?.();
      lease?.release(sig === "SIGINT" ? 130 : 143);
      process.exit(sig === "SIGINT" ? 130 : 143);
    }, 100);
  };
  const onInt = () => onSignal("SIGINT");
  const onTerm = () => onSignal("SIGTERM");
  process.on("exit", onExit);
  process.on("SIGINT", onInt);
  process.on("SIGTERM", onTerm);
  // A child in its own group misses the terminal's hang-up, so pass it on. No terminal (nohup): leave SIGHUP alone.
  const onHup = () => onSignal("SIGHUP");
  if (process.platform !== "win32" && process.stderr.isTTY) process.on("SIGHUP", onHup);
  const priorToken = process.env.RF_HEAVY_SLOT_TOKEN;
  try {
    lease = await acquire(cfg, state);
    process.env.RF_HEAVY_SLOT_TOKEN = lease.token;
    ownGroups = process.platform !== "win32";
    holdExpired = false;
    // W-759: the holder enforces its OWN cap. A job that hangs while this process still heartbeats would otherwise stall every
    // waiter. At the cap the holder ends its own guarded children (their process tree only); if fn still has not returned
    // HOLD_KILL_MS later, the slot is released anyway and fn's late result is ignored.
    // The timers are NOT unref'd: while armed they must keep the process alive, or a job hung on a bare promise would end the
    // process with the slot never released by this path. They are cleared on release.
    let capped = false;
    let hardTimer = null;
    let hardResolve = () => {};
    const hard = new Promise((resolve) => {
      hardResolve = resolve;
    });
    const capTimer = setTimeout(() => {
      capped = true;
      holdExpired = true;
      cfg.log(
        `heavy-slot: WARNING "${cfg.label}" held the slot past the ${(cfg.maxHoldMs / 60_000).toFixed(2)} min cap ` +
          "(RF_HEAVY_SLOT_MAX_HOLD_MIN); ending its job and releasing the slot",
      );
      forwardSignal("SIGTERM");
      hardTimer = setTimeout(() => {
        forwardSignal("SIGKILL");
        hardResolve(HOLD_CAP_EXIT_CODE);
      }, cfg.holdKillMs);
    }, cfg.maxHoldMs);
    const stopTimers = () => {
      clearTimeout(capTimer);
      if (hardTimer) clearTimeout(hardTimer);
    };
    let result;
    try {
      result = await Promise.race([fn({ token: lease.token, held: true }), hard]);
    } catch (e) {
      stopTimers();
      holdExpired = false;
      lease.release(capped ? HOLD_CAP_EXIT_CODE : 1, capped ? { capped: true } : {});
      throw e;
    }
    stopTimers();
    holdExpired = false;
    if (capped) {
      lease.release(HOLD_CAP_EXIT_CODE, { capped: true });
      return HOLD_CAP_EXIT_CODE;
    }
    lease.release(typeof result === "number" ? result : 0);
    return result;
  } finally {
    ownGroups = false;
    lease?.release(1); // no-op once released; covers an exotic early exit
    if (priorToken === undefined) delete process.env.RF_HEAVY_SLOT_TOKEN;
    else process.env.RF_HEAVY_SLOT_TOKEN = priorToken;
    process.removeListener("exit", onExit);
    process.removeListener("SIGINT", onInt);
    process.removeListener("SIGTERM", onTerm);
    process.removeListener("SIGHUP", onHup);
  }
}

// ---------------------------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------------------------

const min = (ms) => (ms / 60_000).toFixed(1);

/** The `install:` status line: the holder or none, waiting installs, the last install's free disk. */
function installLine(dir, st) {
  const held = st.holders.filter((h) => h.entry.kind === "install").map((h) => h.entry);
  const waiting = st.tickets.filter((t) => t.entry.kind === "install").length;
  const last = readHistoryLines(dir)
    .map((x) => {
      try {
        return JSON.parse(x);
      } catch {
        return null;
      }
    })
    .filter((r) => r?.kind === "install")
    .at(-1);
  const who = held.length
    ? held.map((e) => `${e.label} on ${e.branch || "?"} (pid ${e.pid})`).join(", ")
    : "none";
  const disk = last
    ? `${last.freeGbBefore ?? "?"} GB free before, ${last.freeGbAfter ?? "?"} after`
    : "none";
  return `install: ${who}; waiting ${waiting}; last: ${disk}`;
}

/** Human-readable snapshot (read-only: stale entries are flagged, not removed). */
export function formatStatus(
  dir,
  {
    now = Date.now(),
    hostname = os.hostname(),
    maxHoldMs = parseMaxHoldMs(process.env.RF_HEAVY_SLOT_MAX_HOLD_MIN),
    slots = parseSlots(process.env.RF_HEAVY_SLOTS),
  } = {},
) {
  const st = readState(dir, { now, hostname }, false);
  const out = [`heavy-slot dir: ${dir}`];
  const sf = inspectSlotsFile(dir);
  const slotCount = sf.state === "ok" ? sf.value : slots;
  out.push(
    sf.state === "ok"
      ? `slots file: ${path.join(dir, "slots")} = ${sf.value} (overrides every waiter's RF_HEAVY_SLOTS)`
      : sf.state === "invalid"
        ? `slots file: ${path.join(dir, "slots")} is INVALID (${sf.reason}) — ignored`
        : "slots file: none (each waiter uses its own RF_HEAVY_SLOTS)",
  );
  for (const [name, f, envName] of [
    ["max-cpu", inspectMaxCpuFile(dir), "RF_HEAVY_SLOT_MAX_CPU_PCT"],
    ["max-mem", inspectMaxMemFile(dir), "RF_HEAVY_SLOT_MAX_MEM_PCT"],
  ]) {
    out.push(
      f.state === "ok"
        ? `${name} file: ${path.join(dir, name)} = ${f.value}% (overrides every waiter's ${envName})`
        : f.state === "invalid"
          ? `${name} file: ${path.join(dir, name)} is INVALID (${f.reason}) — ignored`
          : `${name} file: none (each waiter uses its own ${envName})`,
    );
  }
  if (!st.holders.length) out.push("holder: none (slot free)");
  out.push(installLine(dir, st));
  for (const h of st.holders) {
    const e = h.entry;
    out.push(
      `holder: ${e.label} on ${e.branch || "?"} — pid ${e.pid}, ${min(now - e.startedAt)} min, ` +
        `heartbeat ${Math.round((now - e.heartbeatAt) / 1000)}s ago (${h.name})` +
        (holderOverCap(e, now, maxHoldMs)
          ? ` \u2014 OVER HOLD CAP (> ${(holderCapMs(e, maxHoldMs) / 60_000).toFixed(0)} min; the holder ends its job at the cap, waiters give up ${HOLD_GRACE_MS / 60_000} min later)`
          : ""),
    );
  }
  if (!st.tickets.length) out.push("queue: empty");
  st.tickets.forEach((t, i) => {
    const e = t.entry;
    out.push(
      `queue ${i + 1} of ${st.tickets.length}${e.priority === "high" ? " (priority)" : ""}: ${e.label} on ${e.branch || "?"} — pid ${e.pid}, waiting ${min(now - e.queuedAt)} min` +
        (ticketStale(e)
          ? ` **OLD GRANT RULE (ticket rule ${Number.isInteger(e.rule) ? e.rule : "none"}, current ${GRANT_RULE}): fresh waiters skip it; its waiter needs a restart**`
          : ""),
    );
  });
  const free = Math.max(0, slotCount - st.holders.length);
  if (free > 0 && st.tickets.length) {
    out.push(
      `**${free} of ${slotCount} slots free with ${st.tickets.length} waiting: nobody is taking them (a waiter on an old rule, or a load gate)**`,
    );
  }
  for (const s of st.stale) {
    out.push(`stale ${s.kind} (${s.reason}): ${s.name} — will be reclaimed by the next waiter`);
  }
  const hist = readHistoryLines(dir).slice(-5);
  out.push(hist.length ? "last runs:" : "last runs: none");
  for (const line of hist) {
    try {
      const r = JSON.parse(line);
      out.push(
        `  ${r.endedAt} ${r.label} on ${r.branch || "?"}: waited ${min(r.waitSec * 1000)} min, held ${min(r.heldSec * 1000)} min, exit ${r.exit}`,
      );
    } catch {
      /* skip a torn line */
    }
  }
  return out.join("\n");
}

export { readHistoryLines };
