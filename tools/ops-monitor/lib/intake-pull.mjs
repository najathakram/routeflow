// `rf triage pull` (W-1508 PR-H): the PC reads the tester reports waiting in the Ops service's inbox
// (GET /api/intake, bearer token), writes one triage draft per report through the existing event
// writer under the specs lock, and only then acknowledges them (POST /api/intake/ack). The online
// service never writes the specs store; if the PC is off the reports wait. Idempotent: each draft
// carries the tag `intake:<report id>` (the tag PR-G's foldStatus reads), so a report that already
// has a draft is acknowledged without a second write.
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { isStrongSecret, redact } from "./cloud.mjs";
import { loadConfig, machineId, opsHome, specsDir } from "./config.mjs";
import { fold } from "./fold.mjs";
import { newEventId } from "./ids.mjs";
import { STEPS_MAX, validateItemFields } from "./schema.mjs";
import { TRIAGE_STATUS } from "./triage.mjs";

/** The pull token: one line in the PC's ops home, outside both repos. */
export const PULL_TOKEN_FILE = "intake-pull-token";
/** The member the drafts are written as (events carry it as their actor). */
export const TESTER_MEMBER = "tester-1";
export const INTAKE_TAG = "intake:";
const TITLE_MAX = 300; // the item schema's title cap
const SCREEN_MAX = 200; // the item schema's screen cap
const ACK_BATCH = 100;
const MAX_PAGES = 200;
const REQUEST_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const FILE_ID_RE = /^[0-9a-f]{32}$/;

// ── text that came from a stranger ──────────────────────────────────────────────────────────────
const CONTROLS = /[\u0000‪-‮⁦-⁩‎‏]/g;

/**
 * Makes a tester's text inert before it becomes a draft the board, GitHub or a model reads:
 * NUL and the bidi controls are removed; `& < >` are HTML-escaped (which also stops a line-start
 * `>` quote); backslash and the markdown characters that render or link (` * _ [ ] # |) are
 * backslash-escaped (`#` everywhere, so `#123` never cross-references); an `@` that starts a
 * mention becomes the fullwidth `＠` (U+FF20), so nobody is notified and an email stays readable.
 * Meant to run once on raw text; a second run only escapes more.
 */
export function neutralise(text) {
  return String(text ?? "")
    .replace(CONTROLS, "")
    .replace(/\\/g, "\\\\")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/[`*_[\]#|]/g, "\\$&")
    .replace(/@(?=[\p{L}\p{N}_])/gu, "＠");
}

/**
 * Cuts `text` to at most `max` UTF-16 units: never inside a surrogate pair, never leaving half of
 * an `&...;` entity or an escape backslash with nothing to escape.
 */
export function cutTo(text, max) {
  if (text.length <= max) return text;
  let end = max;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  let out = text.slice(0, end).replace(/&[#\w]*$/, "");
  const slashes = /\\+$/.exec(out);
  if (slashes && slashes[0].length % 2 === 1) out = out.slice(0, -1);
  return out;
}

// ── settings: the address, the token ────────────────────────────────────────────────────────────
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/** `https://host[/path]` without a trailing slash, or null (https only; http for loopback). */
function cleanOpsUrl(raw) {
  let u;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    return null;
  }
  if (u.username || u.password) return null;
  if (!(u.protocol === "https:" || (u.protocol === "http:" && LOOPBACK.has(u.hostname))))
    return null;
  return `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
}

/** The deployed Ops monitor's address: RF_OPS_URL. Returns { url } or { code, error }. */
export function resolveOpsUrl(env = process.env) {
  const raw = String(env.RF_OPS_URL ?? "").trim();
  if (!raw)
    return {
      code: "no-url",
      error: "RF_OPS_URL is not set: it is the https address of the deployed ops monitor",
    };
  const url = cleanOpsUrl(raw);
  return url
    ? { url }
    : { code: "bad-url", error: "RF_OPS_URL must be an https address (http only for localhost)" };
}

/** The pull token from <home>/intake-pull-token (first line). Returns { token } or { code, error }; never echoes it. */
export function readPullToken(home) {
  const file = join(home, PULL_TOKEN_FILE);
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return {
      code: "no-token",
      error: `the intake pull token is missing: put it, on one line, in ${file}`,
    };
  }
  const token = raw.split(/\r?\n/)[0].trim();
  if (!isStrongSecret(token))
    return {
      code: "weak-token",
      error: `the intake pull token in ${file} is too weak (at least 64 hex or 43 base64url characters)`,
    };
  return { token };
}

// ── report -> draft ─────────────────────────────────────────────────────────────────────────────
const fileIdOf = (f) => (typeof f === "string" ? f : f?.id);

/**
 * One `item.new` payload for a report (the PR-G report shape): a draft bug, every tester word
 * neutralised and cut to its schema cap, the first screenshot's address on the Ops service as
 * evidence, and the tag `intake:<report id>`. Throws when the report cannot become a valid draft.
 */
export function draftFromReport(report, { opsUrl } = {}) {
  const base = cleanOpsUrl(opsUrl);
  if (!base) throw new Error("ops address must be https (or a loopback address)");
  if (!report || typeof report !== "object") throw new Error("report is not an object");
  if (typeof report.id !== "string" || !UUID_RE.test(report.id))
    throw new Error("report id is not a UUID");
  const text = (v) => (typeof v === "string" ? v.trim() : "");
  const title = cutTo(neutralise(text(report.title)), TITLE_MAX).trim();
  const happened = neutralise(text(report.happened));
  if (!title) throw new Error("report has no title");
  if (!happened) throw new Error("report says nothing happened");
  const parts = [
    `Signed in as ${neutralise(text(report.signedInAs))}, on a ${neutralise(text(report.device))}, how bad: ${neutralise(text(report.severity))}`,
  ];
  if (text(report.doing)) parts.push(`What she was doing: ${neutralise(text(report.doing))}`);
  parts.push(`What happened: ${happened}`);
  if (text(report.expected)) parts.push(`What she expected: ${neutralise(text(report.expected))}`);
  const screen = cutTo(neutralise(text(report.page)), SCREEN_MAX);
  const files = Array.isArray(report.files) ? report.files : [];
  const first = files.length ? fileIdOf(files[0]) : null;
  if (first !== null && !(typeof first === "string" && FILE_ID_RE.test(first)))
    throw new Error("report has a screenshot with a bad id");
  const fields = {
    title,
    type: "bug",
    status: TRIAGE_STATUS,
    steps: cutTo(parts.join("\n"), STEPS_MAX),
    screen: screen || null,
    evidence: first ? `${base}/report/file/${first}` : null,
    tags: [`${INTAKE_TAG}${report.id}`],
  };
  const errors = validateItemFields(fields, { full: true });
  if (errors.length) throw new Error(`draft is not valid: ${errors.join("; ")}`);
  return fields;
}

/**
 * Pure: what to do with the reports. A report whose `intake:<id>` tag is already on an item is
 * only acknowledged; the others each become one draft (a repeat inside the batch once). A report
 * that cannot become a valid draft is listed in `invalid` and neither written nor acknowledged.
 */
export function planPull(reports, state, { opsUrl } = {}) {
  const taken = new Set();
  for (const it of state.items.values())
    for (const t of it.tags ?? [])
      if (t.startsWith(INTAKE_TAG)) taken.add(t.slice(INTAKE_TAG.length));
  const toWrite = [];
  const toAckOnly = [];
  const invalid = [];
  const seen = new Set();
  for (const r of reports) {
    const id = r?.id;
    if (typeof id === "string" && seen.has(id)) continue;
    if (typeof id === "string") seen.add(id);
    if (typeof id === "string" && taken.has(id)) {
      toAckOnly.push(id);
      continue;
    }
    try {
      toWrite.push({
        reportId: id,
        title: String(r.title ?? ""),
        fields: draftFromReport(r, { opsUrl }),
      });
    } catch (err) {
      invalid.push({ reportId: typeof id === "string" ? id : null, error: err.message });
    }
  }
  return { toWrite, toAckOnly, invalid };
}

// ── the Ops service ─────────────────────────────────────────────────────────────────────────────
const oneLine = (s) =>
  String(s ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);

async function call(fetchFn, url, init, token) {
  try {
    return await fetchFn(url, { ...init, signal: AbortSignal.timeout(REQUEST_MS) });
  } catch (err) {
    throw new Error(redact(`ops service not reachable: ${oneLine(err?.message ?? err)}`, [token]));
  }
}

async function fetchReports({ fetchFn, opsUrl, token }) {
  const headers = { authorization: `Bearer ${token}`, accept: "application/json" };
  const reports = [];
  let after = null;
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = `${opsUrl}/api/intake${after ? `?after=${encodeURIComponent(after)}` : ""}`;
    const res = await call(fetchFn, url, { method: "GET", headers }, token);
    if (!res.ok) throw new Error(`ops service answered ${res.status} to the report list`);
    let body;
    try {
      body = await res.json();
    } catch {
      throw new Error("ops service sent a report list that is not JSON");
    }
    if (!Array.isArray(body?.reports))
      throw new Error("ops service sent a report list in a shape we do not know");
    reports.push(...body.reports);
    if (!body.next) return reports;
    after = String(body.next);
  }
  throw new Error("ops service report list did not end");
}

async function ackReports({ fetchFn, opsUrl, token, ids }) {
  const headers = {
    authorization: `Bearer ${token}`,
    accept: "application/json",
    "content-type": "application/json",
  };
  for (let i = 0; i < ids.length; i += ACK_BATCH) {
    const res = await call(
      fetchFn,
      `${opsUrl}/api/intake/ack`,
      { method: "POST", headers, body: JSON.stringify({ ids: ids.slice(i, i + ACK_BATCH) }) },
      token,
    );
    if (!res.ok) throw new Error(`ops service answered ${res.status} to the acknowledgement`);
  }
}

// ── the pull ────────────────────────────────────────────────────────────────────────────────────
/**
 * Fetches the waiting reports, plans, writes the drafts in ONE appendEvents under the specs lock
 * (the caller may already hold it: `lockHeld`), and only after that succeeds acknowledges the
 * written and the already-drafted ids. A failed write throws and nothing is acknowledged, so the
 * reports stay in the inbox; a failed acknowledgement after a good write is reported in `ackError`
 * and is safe (the next pull sees the tags and only acknowledges). `dry` plans and writes nothing.
 * `appendEvents` is injectable for tests. Returns { ran:false, code, error } when the address or
 * token is not set up.
 */
export async function runIntakePull({
  dir,
  home,
  env = process.env,
  fetch: fetchFn = globalThis.fetch,
  machine,
  now = Date.now(),
  dry = false,
  push = true,
  pull = true,
  bugIds,
  rand,
  lockHeld = false,
  lockWaitMs = 0,
  appendEvents,
} = {}) {
  dir = dir ?? specsDir(env);
  home = home ?? opsHome(env);
  const where = resolveOpsUrl(env);
  if (!where.url) return { ran: false, code: where.code, error: where.error };
  const tok = readPullToken(home);
  if (!tok.token) return { ran: false, code: tok.code, error: tok.error };
  const { url: opsUrl } = where;
  const { token } = tok;
  const empty = { toWrite: [], toAckOnly: [], invalid: [] };

  const reports = await fetchReports({ fetchFn, opsUrl, token });
  if (reports.length === 0)
    return {
      ran: true,
      dry,
      written: 0,
      ackOnly: 0,
      acked: 0,
      ackError: null,
      plan: empty,
      ids: [],
    };

  const store = await import("./store.mjs");
  const append = appendEvents ?? store.appendEvents;
  const work = async () => {
    if (!lockHeld && pull) {
      const pulled = await store.syncSpecs(dir, { bugIds });
      if (pulled?.ok === false) return { pullError: pulled.error ?? "specs pull failed" };
    }
    const state = fold(store.readAllEvents(dir));
    const plan = planPull(reports, state, { opsUrl });
    if (dry || plan.toWrite.length === 0) return { plan, res: null };
    const mach = machine ?? machineId(loadConfig(dir), env);
    const actor = (String(env.RF_INTAKE_MEMBER ?? "").trim() || TESTER_MEMBER).slice(0, 80);
    const events = plan.toWrite.map((w, i) => ({
      v: 1,
      id: newEventId(mach, now + i, rand),
      ts: new Date(now + i).toISOString(),
      machine: mach,
      actor,
      lane: null,
      kind: "item.new",
      item: null,
      data: w.fields,
    }));
    const res = await append(events, { dir, home, push, bugIds, lockHeld: true });
    if (res.refused?.length || (res.events?.length ?? 0) !== events.length) {
      const why = (res.refused ?? []).map((r) => r.error).join("; ") || "events were dropped";
      throw new Error(`the specs store refused the drafts (${oneLine(why)})`);
    }
    return { plan, res };
  };
  let done;
  if (lockHeld) done = await work();
  else if (lockWaitMs > 0) done = await store.withSpecsLock(work, { home, waitMs: lockWaitMs });
  else {
    const tried = await store.tryWithSpecsLock(work, { home });
    if (!tried.ran) return { ran: false, code: "busy", error: "the specs lock is busy" };
    done = tried.value;
  }
  if (done.pullError)
    return {
      ran: true,
      dry,
      written: 0,
      ackOnly: 0,
      acked: 0,
      ackError: null,
      pullError: done.pullError,
      plan: empty,
      ids: [],
    };

  const { plan, res } = done;
  const ids = [...plan.toWrite.map((w) => w.reportId), ...plan.toAckOnly];
  const out = {
    ran: true,
    dry,
    written: res ? res.events.length : 0,
    ackOnly: plan.toAckOnly.length,
    acked: 0,
    ackError: null,
    pushed: res?.pushed ?? false,
    warnings: res?.warnings ?? [],
    plan,
    ids: res ? res.events.map((e) => e.item) : [],
  };
  if (!dry && ids.length) {
    try {
      await ackReports({ fetchFn, opsUrl, token, ids });
      out.acked = ids.length;
    } catch (err) {
      out.ackError = redact(oneLine(err?.message ?? err), [token]);
    }
  }
  return out;
}

/**
 * The PC monitor's 5-minute pass step: runs the same pull (inside the specs lock the pass already
 * holds) when the token file exists, skips quietly when it does not, and never lets an error stop
 * the pass: one redacted line in the log, repeated lines only when the text changes.
 */
export function makeIntakePullStep({
  dir,
  home,
  env = process.env,
  log = () => {},
  run = runIntakePull,
  machine,
}) {
  let lastNote = "";
  const say = (note) => {
    if (note === lastNote) return;
    lastNote = note;
    if (note) log(note);
  };
  return async () => {
    if (!existsSync(join(home, PULL_TOKEN_FILE))) return { appended: 0, skipped: true };
    try {
      const res = await run({ dir, home, env, machine, lockHeld: true });
      if (res?.ran === false) say(`intake pull skipped: ${oneLine(res.error)}`);
      else if (res?.ackError)
        say(
          `intake pull: drafts written but not acknowledged (${oneLine(res.ackError)}); the next pass retries`,
        );
      else say("");
      return { appended: res?.written ?? 0 };
    } catch (err) {
      say(`intake pull failed: ${oneLine(redact(err?.message ?? err))}`);
      return { appended: 0 };
    }
  };
}
