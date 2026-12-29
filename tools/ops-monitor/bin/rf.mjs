#!/usr/bin/env node
// rf: the ops-monitor CLI. Human facts are typed once here and become events in routeflow-specs.
// Exit codes: 0 ok, 1 refused (validation) or error, 2 usage, 3 committed but not pushed.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  REPO_ROOT,
  boardDir,
  MEMBER_FILE,
  findMember,
  laneId,
  loadConfig,
  machineId,
  memberName,
  memberProblems,
  membersOf,
  normalizeLane,
  opsHome,
  specsDir,
  specsRemote,
} from "../lib/config.mjs";
import {
  BUG_ID_RE,
  DONE_STATUSES,
  STATUSES,
  TYPES,
  PRIORITIES,
  PR_ACTIONS,
  ROLES,
  needsBusinessStory,
} from "../lib/schema.mjs";
import { bugFilingTree, sameTree } from "../lib/bug-tree.mjs";
import { behindLine, codeBehind } from "../lib/code-age.mjs";
import { newEventId } from "../lib/ids.mjs";
import {
  actorFor as identityActor,
  currentMember,
  defaultLane,
  memberMachineWarning,
  whoIsHere,
} from "../lib/identity.mjs";
import { fold, listedAnomalies, openChildren } from "../lib/fold.mjs";
import { freedItems, laneNow, rankCandidates } from "../lib/next.mjs";
import { linkMatches, readPrTitle } from "../lib/link-check.mjs";
import { registerModeOf, runSync } from "../lib/sync.mjs";
import { checkoutRoot, setLane } from "../lib/lanes-local.mjs";
import { runStatusSync } from "../lib/status-sync.mjs";
import { lastEventId, renderBrief, renderSince, splitAtMarker } from "../lib/brief.mjs";
import {
  authorOf,
  commentsFor,
  inboxHeadline,
  isUnread,
  readInboxSeen,
  scrubCommentText,
  renderComment,
  threadOf,
  writeInboxSeen,
} from "../lib/inbox.mjs";
import { registerHook } from "../lib/views.mjs";
import { runIntakePull } from "../lib/intake-pull.mjs";
import { BRIEF_DISABLED_NOTE, loadClientNames, maskText } from "../lib/mask.mjs";
import {
  PROMOTED_TAG,
  REJECTED_TAG,
  TRIAGE_STATUS,
  draftsOf,
  filedBugId,
  promotionSymptom,
} from "../lib/triage.mjs";
import {
  appendEvents,
  ensureClone,
  exec,
  fetchSpecs,
  loadBugIds,
  readAllEvents,
  RegistryUnavailable,
  syncSpecs,
  trackedEventFiles,
  tryWithSpecsLock,
  withSpecsLock,
} from "../lib/store.mjs";

class UsageError extends Error {}

const BOOLEAN_FLAGS = new Set([
  "steal",
  "force",
  "claim",
  "json",
  "no-push",
  "dry",
  "apply",
  "catch-up",
  "part",
  "open",
  "help",
  "no-sync",
  "quiet",
  "refresh",
  "all",
  "keep",
  "wait",
]);
const MULTI_FLAGS = new Set(["pr", "branch", "url"]);

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith("--") || a === "--") {
      positional.push(a);
      continue;
    }
    let key = a.slice(2);
    let value;
    const eq = key.indexOf("=");
    if (eq >= 0) {
      value = key.slice(eq + 1);
      key = key.slice(0, eq);
    } else if (BOOLEAN_FLAGS.has(key)) {
      value = true;
    } else {
      if (i + 1 >= argv.length) throw new UsageError(`--${key} needs a value`);
      value = argv[++i];
    }
    if (MULTI_FLAGS.has(key)) (flags[key] ??= []).push(value);
    else flags[key] = value;
  }
  return { positional, flags };
}

const USAGE = `usage: rf <command> [args]
  event <kind> [<item>] [--lane L] [--status S] [--note T] [--by X] [--unblocker Y] [--ref R]
        [--summary S] [--question Q] [--answer A] [--recommended R] [--text T] [--pr N]...
        [--branch B]... [--url U]... [--sha S] [--repo O/R] [--action A] [--number N]
        link refuses an unknown item, or a PR whose title shares no word with the item's: [--force]
        link --part: the PR is one part of the item, so its merge alone never makes the item live
  claim <id> [--lane L] [--branch B] [--steal]     release <id> [--lane L]
  status <id> <status> [--note T]                  block <id> --by X [--unblocker Y]   unblock <id>
  comment <id> "<text>" [--to lane|member,...] [--reply-to <eventId>]   talk on the item (the only channel)
  inbox [--all] [--keep] [--json]   comments and assignments for you (mentions, replies, your claimed items); marks them read
  inbox --wait [--timeout S] [--interval S]   waits (pulling every 45 s) and exits 0 when something arrives, 3 after --timeout (default 1800 s)
  assign <id> --to <member>|- [--note N]   hands the item to one member: first in their rf next, in their inbox
  lane retire <lane> --note T | lane unretire <lane>   (lead) a lane off the board: no lane-silent alarm, not listed; history stays
  anomaly ls [--all] | anomaly ack <eventId> --note T   (lead) list event anomalies; hide one from the alarms
  next [--lane L] [--role builder|tester|reviewer] [--claim] [--json]   (a member gets their role's work)
  item new --title T --type X [--priority P] [--status S] [--lane L] [--train R1] [--area A]
           [--parent ID] [--eta E] [--gate G] [--id ID] [--blocked-by ID,ID]  (rf item edit: - clears it)
           [--role builder|tester|reviewer]   (who picks it up; unset = builder)
           [--steps S] [--screen /route] [--evidence https://...]   (a tester's bug: always --status draft)
           [--problem "what is wrong"] [--impact "who it hurts, what it costs"] [--solution "how we fix it"]
           [--owner-ask "what we need from the owner"] [--harm live|latent|none|null]   (P0/P1 bug/feature/incident: --problem + --impact required)
  item edit <id> [--title ..] [--priority ..] ...   item show <id> [--json]
  ls [--lane L] [--train R] [--status S] [--type T] [--open] [--json]
  sync [--dry] [--no-push]                         turn changed register / owner-queue rows into events
  audit [--json] [--snapshot FILE]                 the accuracy counts (items, alarms, problems, queue, PRs, bugs)
  bug file <args...>                               files a bug via scripts/campaign/bugs.mjs (lead, coordinator only)
  triage [--json]                                  tester drafts waiting for the lead
  triage promote <id> --location L --severity S    files the draft in the bug registry, tells the reporter (lead, coordinator only)
  triage reject <id> --reason R                    closes the draft with the reason, tells the reporter (lead, coordinator only)
  triage pull [--dry] [--json] [--no-push]         tester reports from the Ops inbox become drafts, then are acknowledged (lead, coordinator only)
  status-sync [--no-push]                                          lane status files -> heartbeat events
  auto-status [--apply] [--catch-up] [--no-push]   linked PRs merged/live/open -> item statuses, one pass (dry run by default; --catch-up lifts the per-pass cap)
  brief [--lane L] [--since <eventId|iso>] [--refresh] [--json]   what the monitor says, in plain words
  whoami [--machine M] [--lane L] [--member <id>|-]   backfill [--dry]   views [--dry] [--no-push]   doctor   hash-password
global: --json  --no-push  --no-sync  --quiet (no stdout on success)`;

const NULLABLE = [
  "lane",
  "train",
  "area",
  "parent",
  "eta",
  "gate",
  "trainLabel",
  "problem",
  "impact",
  "solution",
  "ownerAsk",
  "steps",
  "screen",
  "evidence",
];
const CLEAR_WORDS = new Set(["none", "null", "-", ""]);

// Below the 120 s a caller's tool allows, so a write that gives up is heard, not killed.
const GIVE_UP_MS = 100_000;

function ctxFor(env) {
  const deadline = Date.now() + Number(env.RF_GIVE_UP_MS || GIVE_UP_MS);
  return { env, dir: specsDir(env), remote: specsRemote(env), home: opsHome(env), deadline };
}

/** `read`: a command that writes nothing; it never queues behind a writer. */
async function prepare(ctx, flags, { sync, read = false }) {
  const wanted = sync && !flags["no-sync"] && !ctx.env.RF_NO_SYNC;
  const cloned = existsSync(join(ctx.dir, ".git"));
  const work = async () => {
    await ensureClone({ dir: ctx.dir, remote: ctx.remote });
    if (!wanted) return;
    const generated = registerModeOf(loadConfig(ctx.dir)) === "generated";
    const r = await syncSpecs(ctx.dir, {
      ...(generated ? { afterCommit: registerHook() } : {}),
      deadline: read ? undefined : ctx.deadline,
    });
    if (!r.ok) process.stderr.write(`warning: sync failed (using local clone): ${r.error}\n`);
  };
  if (read && cloned) {
    if (wanted && !(await tryWithSpecsLock(work, { home: ctx.home })).ran)
      process.stderr.write("another rf is writing; showing this computer's copy as it is\n");
  } else if (wanted || !cloned) {
    await withSpecsLock(work, { home: ctx.home, waitMs: Math.max(0, ctx.deadline - Date.now()) });
  }
  const config = loadConfig(ctx.dir);
  const expect = read ? await trackedEventFiles(ctx.dir) : undefined;
  return { ...ctx, config, machine: machineId(config, ctx.env), expect };
}

function resolveLane(raw, c, { required = false } = {}) {
  let lane;
  if (raw === undefined) lane = defaultLane(c.config, c.env);
  else {
    if (typeof raw !== "string") throw new UsageError("--lane needs a value");
    lane = normalizeLane(raw, c.config);
    if (!lane) throw new UsageError(`unknown lane "${raw}"`);
  }
  if (!lane && required) throw new UsageError("this command needs --lane or RF_LANE");
  return lane;
}

/** The name events are written under: the one rule, in lib/identity.mjs. `c`: { env, machine, config }. */
function actorFor(c, lane) {
  return identityActor({ env: c.env, machine: c.machine, config: c.config }, lane);
}

/** Who reads comments here: { lane, actor, member } (lib/identity.mjs). */
function meFor(c, lane) {
  return whoIsHere({ env: c.env, machine: c.machine, config: c.config, lane: lane ?? null });
}

/** "macmini (Alex Rivera)" when a member holds the claim, else the lane. */
function claimWords(it, config) {
  if (!it.claimedBy) return "-";
  const name = memberName(config, it.claimedMember);
  return name ? `${it.claimedBy} (${name})` : it.claimedBy;
}

/** A --to value -> a lane id or a member id; an unknown name is a usage error (nothing written). */
function resolveMention(raw, config) {
  const t = String(raw).trim();
  const member = findMember(config, t);
  if (member) return member.id;
  const lane = normalizeLane(t, config);
  if (lane) return lane;
  throw new UsageError(
    `unknown lane or member "${t}" (lanes and members live in the specs ops/config.json)`,
  );
}

/** A claim or release carries this computer's member: claims are held per member. */
function withClaimMember(c, kind, data) {
  if (kind !== "claim" && kind !== "release") return data;
  const member = currentMember(c.config, c.env)?.id;
  return member && data?.member === undefined ? { ...data, member } : data;
}

function makeEvent(c, kind, item, data, lane) {
  const ts = Date.now();
  return {
    v: 1,
    id: newEventId(c.machine, ts),
    ts: new Date(ts).toISOString(),
    machine: c.machine,
    actor: actorFor(c, lane),
    lane: lane ?? null,
    kind,
    item,
    data: withClaimMember(c, kind, data),
  };
}

function stateOf(c) {
  return fold(readAllEvents(c.dir, { expect: c.expect }));
}

const list = (v) =>
  String(v)
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

/** Item-field flags -> item fields (shared by `item new` and `item edit`). */
function itemFields(flags, c) {
  const f = {};
  for (const k of [
    "title",
    "type",
    "priority",
    "status",
    "area",
    "parent",
    "eta",
    "gate",
    "source",
    "train",
  ]) {
    if (flags[k] !== undefined) f[k] = flags[k];
  }
  // Business view (owner 2026-10-19): the plain-language story of the item.
  for (const k of ["problem", "impact", "solution"]) if (flags[k] !== undefined) f[k] = flags[k];
  // Tester intake: repro steps, the screen or route, and a link to a hosted screenshot.
  for (const k of ["steps", "screen", "evidence"])
    if (flags[k] !== undefined) f[k] = String(flags[k]);
  if (flags["owner-ask"] !== undefined) f.ownerAsk = flags["owner-ask"];
  // Live harm: live | latent | none; "null" or "-" clears it ("none" is itself a harm value).
  if (flags.harm !== undefined)
    f.harm = ["null", "-", ""].includes(String(flags.harm)) ? null : String(flags.harm);
  if (flags["train-label"] !== undefined) f.trainLabel = flags["train-label"];
  if (flags.trainLabel !== undefined) f.trainLabel = flags.trainLabel;
  if (flags.lane !== undefined) {
    f.lane = CLEAR_WORDS.has(String(flags.lane)) ? null : resolveLane(flags.lane, c);
  }
  if (flags.role !== undefined) {
    const r = String(flags.role);
    if (CLEAR_WORDS.has(r)) f.role = null;
    else if (ROLES.includes(r)) f.role = r;
    else throw new UsageError(`--role must be one of ${ROLES.join(", ")}`);
  }
  for (const k of ["tags", "members", "related"]) if (flags[k] !== undefined) f[k] = list(flags[k]);
  if (flags["blocked-by"] !== undefined) {
    const raw = String(flags["blocked-by"]);
    f.blockedBy = CLEAR_WORDS.has(raw) ? [] : list(raw);
  }
  const links = {};
  if (flags.pr) links.prs = flags.pr.map((n) => Number(n));
  if (flags.branch) links.branches = flags.branch;
  if (flags.url) links.urls = flags.url;
  if (Object.keys(links).length) f.links = links;
  for (const k of NULLABLE) if (typeof f[k] === "string" && CLEAR_WORDS.has(f[k])) f[k] = null;
  return f;
}

/** A typo in --blocked-by would hold the item for good: the id must be a known item. */
function assertKnownBlockers(c, fields) {
  if (!fields.blockedBy?.length) return;
  const { items } = stateOf(c);
  const unknown = fields.blockedBy.filter((id) => !items.has(id));
  if (unknown.length) throw new UsageError(`--blocked-by: unknown item ${unknown.join(", ")}`);
}

function print(flags, json, text) {
  if (flags.quiet) return;
  process.stdout.write(
    flags.json ? JSON.stringify(json, null, 2) + "\n" : text.endsWith("\n") ? text : text + "\n",
  );
}

async function submit(c, flags, events) {
  const bugIds = await loadBugIds(c.env.RF_REPO_ROOT || REPO_ROOT);
  const push = !flags["no-push"];
  let res;
  try {
    res = await appendEvents(events, {
      dir: c.dir,
      home: c.home,
      push,
      bugIds,
      deadline: c.deadline,
      // Generated register mode: the register follows every event batch in a views-only commit.
      afterCommit: registerModeOf(c.config) === "generated" ? registerHook() : undefined,
    });
  } catch (e) {
    if (e.refused) {
      if (flags.json)
        process.stdout.write(JSON.stringify({ ok: false, errors: e.errors }, null, 2) + "\n");
      else process.stderr.write(`refused: ${e.errors.join("\n         ")}\n`);
      return { code: 1 };
    }
    if (e.code === "SPECS_BUSY" && flags.savedSome) e.partial = true;
    throw e;
  }
  flags.savedSome = true;
  if (!flags.quiet) for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
  if (res.refused?.length) {
    // Another lane won the claim while our push was rejected; the line never pushed.
    const errors = res.refused.map((r) => r.error);
    if (flags.json)
      process.stdout.write(
        JSON.stringify({ ok: false, errors, events: res.events }, null, 2) + "\n",
      );
    else process.stderr.write(`refused: ${errors.join("\n         ")}\n`);
    return { code: 1 };
  }
  const code = push && !res.pushed ? 3 : 0;
  if (code === 3) process.stderr.write("Saved on this machine, not sent yet. Don't repeat it.\n");
  return { code, res };
}

function describe(ev) {
  return `${ev.kind}${ev.item ? ` ${ev.item}` : ""} (${ev.id})`;
}

async function writeCmd(c, flags, events, okText) {
  const { code, res } = await submit(c, flags, events);
  if (!res) return code;
  print(
    flags,
    { ok: true, events: res.events, pushed: res.pushed, warnings: res.warnings },
    okText ? okText(res) : res.events.map((e) => `ok ${describe(e)}`).join("\n"),
  );
  return code;
}

function buildEventData(kind, flags) {
  const num = (v, name) => {
    const n = Number(v);
    if (!Number.isInteger(n)) throw new UsageError(`--${name} must be a number`);
    return n;
  };
  const drop = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));
  switch (kind) {
    case "claim":
      return drop({ branch: flags.branch?.[0], steal: flags.steal ? true : undefined });
    case "release":
      return {};
    case "status":
      return drop({ status: flags.status, note: flags.note });
    case "blocked":
      return drop({ by: flags.by, unblocker: flags.unblocker });
    case "unblocked":
      return drop({ note: flags.note });
    case "ruling":
      return drop({ ref: flags.ref, summary: flags.summary });
    case "owner-decision":
      return drop({
        question: flags.question,
        answer: flags.answer,
        recommended: flags.recommended,
      });
    case "note":
      return drop({ text: flags.text });
    case "comment":
      return drop({
        text: typeof flags.text === "string" ? flags.text : undefined,
        to: flags.to !== undefined ? list(flags.to) : undefined,
        replyTo: typeof flags["reply-to"] === "string" ? flags["reply-to"] : undefined,
      });
    case "link":
      return drop({
        prs: flags.pr?.map((n) => num(n, "pr")),
        branches: flags.branch,
        urls: flags.url,
        part: flags.part ? true : undefined,
      });
    case "push":
      return drop({
        branch: flags.branch?.[0],
        sha: flags.sha,
        repo: flags.repo,
        remote: flags.remote,
      });
    case "pr":
      return drop({
        number:
          flags.number !== undefined
            ? num(flags.number, "number")
            : flags.pr
              ? num(flags.pr[0], "pr")
              : undefined,
        action: flags.action,
        branch: flags.branch?.[0],
      });
    default:
      throw new UsageError(
        `unknown event kind "${kind}" (use rf item new/edit for item.new/item.edit)`,
      );
  }
}

const KIND_ALIASES = { block: "blocked", unblock: "unblocked", decision: "owner-decision" };
const NEEDS_ITEM = new Set([
  "claim",
  "release",
  "status",
  "blocked",
  "unblocked",
  "link",
  "comment",
]);

async function cmdEvent(positional, flags, env) {
  const kindRaw = positional[0];
  if (!kindRaw) throw new UsageError("rf event needs a kind");
  const kind = KIND_ALIASES[kindRaw] ?? kindRaw;
  const item = positional[1] ?? null;
  if (NEEDS_ITEM.has(kind) && !item) throw new UsageError(`rf event ${kind} needs an item id`);
  // A link reads the item's title, and a comment may answer one written on another machine, so
  // both need the items as they stand now.
  const goesLive = kind === "status" && flags.status === "live";
  const c = await prepare(ctxFor(env), flags, {
    sync: kind === "link" || kind === "comment" || goesLive,
  });
  const lane = resolveLane(flags.lane, c, { required: kind === "claim" || kind === "release" });
  const data = buildEventData(kind, flags);
  if (kind === "comment") {
    if (!data.text?.trim()) throw new UsageError('rf comment <id> "<text>" (or --text "<text>")');
    if (data.to) data.to = [...new Set(data.to.map((t) => resolveMention(t, c.config)))];
    // The text is scrubbed BEFORE it is written: the specs repo never stores a client name or a
    // token. A broken mask list refuses rather than store unmasked text.
    const { names, error } = loadClientNames({ env, home: c.home });
    if (error) throw new UsageError(`${BRIEF_DISABLED_NOTE}; fix it before commenting`);
    data.text = scrubCommentText(data.text, names);
  }
  if (goesLive) {
    const { items } = stateOf(c);
    const open = openChildren(items, item);
    if (open.length) {
      process.stderr.write(
        `refused: ${item} has open child items (${open.join(", ")}); finish or drop them first\n`,
      );
      return 1;
    }
  }
  const events = [makeEvent(c, kind, item, data, lane)];
  if (kind !== "link") return writeCmd(c, flags, events);
  const linked = stateOf(c).items.get(item);
  const problem = flags.force ? null : linkProblem(c, item, linked, data.prs);
  if (problem) {
    if (flags.json)
      process.stdout.write(JSON.stringify({ ok: false, errors: [problem] }, null, 2) + "\n");
    else process.stderr.write(`refused: ${problem}\n`);
    return 1;
  }
  return writeCmd(c, flags, events, linked ? () => `linked ${item} "${linked.title}"` : undefined);
}

/**
 * Why this link looks wrong, or null. A PR title gh cannot read warns and links: this catches a
 * wrong id, and a link must still work with gh down. A bug with no item yet has no title to compare.
 */
function linkProblem(c, id, item, prs = []) {
  if (!item)
    return BUG_ID_RE.test(id) ? null : `unknown item ${id}. Check the id, or pass --force.`;
  for (const pr of prs) {
    const title = readPrTitle(pr, { env: c.env });
    if (title === null) {
      process.stderr.write(`warning: could not read PR #${pr}, so its title was not checked\n`);
    } else if (!linkMatches(item, title)) {
      return `PR #${pr} "${title}" shares no word with ${id} "${item.title}". Check the id, or pass --force.`;
    }
  }
  return null;
}

async function cmdSimple(kind, positional, flags, env) {
  const id = positional[0];
  if (!id) throw new UsageError(`rf ${kind} needs an item id`);
  const rest = [kind, id];
  if (kind === "status") {
    if (!positional[1]) throw new UsageError("rf status <id> <status>");
    flags.status = positional[1];
  }
  if (kind === "comment" && positional.length > 1) {
    if (flags.text !== undefined)
      throw new UsageError("give the comment text once (positional or --text)");
    flags.text = positional.slice(1).join(" ");
  }
  return cmdEvent(rest, flags, env);
}

function fmtItem(it, config) {
  const claim = it.claimedBy ? `  @${claimWords(it, config)}` : "";
  return `${it.id.padEnd(7)} ${it.priority} ${it.status.padEnd(9)} ${it.type.padEnd(8)} ${(it.lane ?? "-").padEnd(10)} ${(it.train ?? "-").padEnd(3)} ${it.title}${claim}`;
}

async function cmdNext(flags, env) {
  if (flags.role !== undefined && !ROLES.includes(flags.role))
    throw new UsageError(`--role must be one of ${ROLES.join(", ")}`);
  const c = await prepare(ctxFor(env), flags, { sync: true, read: !flags.claim });
  const lane = resolveLane(flags.lane, c, { required: true });
  // A member gets work for their role unless --role says otherwise; a lane session sees every role.
  const role = flags.role ?? currentMember(c.config, c.env)?.role;
  const state = stateOf(c);
  const member = currentMember(c.config, c.env)?.id ?? null;
  const ranked = rankCandidates(state, lane, c.config, { now: Date.now(), role, member });
  const top = ranked[0] ?? null;
  const runnersUp = ranked.slice(1, 5);
  const now = laneNow(state, lane);
  let claimed = false;
  let code = 0;
  if (top && flags.claim) {
    const data = flags.branch ? { branch: flags.branch[0] } : {};
    const r = await submit(c, flags, [makeEvent(c, "claim", top.item.id, data, lane)]);
    code = r.code;
    claimed = r.res !== undefined;
    if (!r.res) return code;
  }
  const slim = (x) => ({
    id: x.item.id,
    title: x.item.title,
    priority: x.item.priority,
    reason: x.reason,
  });
  if (flags.json) {
    process.stdout.write(
      JSON.stringify(
        {
          lane,
          role: role ?? null,
          item: top ? slim(top) : null,
          runnersUp: runnersUp.map(slim),
          claimed,
          now,
        },
        null,
        2,
      ) + "\n",
    );
    return code;
  }
  if (!top) {
    process.stdout.write(
      `nothing to pick for ${lane}${role ? ` (${role} work)` : ""}${now.length ? ` (in flight: ${now.join(", ")})` : ""}\n`,
    );
    return code;
  }
  let out = `NEXT ${top.item.id}  ${top.item.title}\n     ${top.reason}${claimed ? "  [claimed]" : ""}\n`;
  for (const r of runnersUp) out += `also ${r.item.id}  ${r.item.title}  (${r.reason})\n`;
  if (now.length) out += `now  ${now.join(", ")}\n`;
  process.stdout.write(out);
  return code;
}

async function cmdItem(positional, flags, env) {
  const sub = positional[0];
  if (sub === "new") {
    const c = await prepare(ctxFor(env), flags, { sync: flags["blocked-by"] !== undefined });
    const fields = itemFields(flags, c);
    if (!fields.title || !fields.type) throw new UsageError("rf item new needs --title and --type");
    // A tester files bugs as drafts; the lead or coordinator triages them (rf triage).
    if (currentMember(c.config, c.env)?.role === "tester") {
      if (fields.type !== "bug")
        throw new UsageError(
          "a tester files bugs: rf item new --type bug (other work comes from the lead)",
        );
      if (fields.status !== undefined && fields.status !== TRIAGE_STATUS)
        throw new UsageError(
          `a tester files a draft (--status ${TRIAGE_STATUS}); the lead or coordinator promotes it (rf triage)`,
        );
      fields.status = TRIAGE_STATUS;
    }
    assertKnownBlockers(c, fields);
    if (needsBusinessStory({ priority: "P2", ...fields }) && (!fields.problem || !fields.impact)) {
      throw new UsageError(
        'a P0/P1 bug, feature or incident needs --problem "<what is wrong, in customer terms>" and --impact "<who it hurts and what it costs>"',
      );
    }
    if (flags.id !== undefined && (flags.id === true || !flags.id))
      throw new UsageError("--id needs a value");
    const lane = defaultLane(c.config, c.env);
    return writeCmd(
      c,
      flags,
      [makeEvent(c, "item.new", flags.id ?? null, fields, lane)],
      (res) => `created item ${res.events[0].item}: ${res.events[0].data.title}`,
    );
  }
  if (sub === "edit") {
    const id = positional[1];
    if (!id) throw new UsageError("rf item edit <id> [fields]");
    const c = await prepare(ctxFor(env), flags, { sync: flags["blocked-by"] !== undefined });
    const fields = itemFields(flags, c);
    if (Object.keys(fields).length === 0)
      throw new UsageError("rf item edit needs at least one field flag");
    assertKnownBlockers(c, fields);
    // A human edit of the story confirms it (clears the "draft" mark the summary import set).
    if (["problem", "impact", "solution"].some((k) => fields[k] !== undefined))
      fields.summaryDraft = false;
    const lane = defaultLane(c.config, c.env);
    return writeCmd(c, flags, [makeEvent(c, "item.edit", id, { fields }, lane)]);
  }
  if (sub === "show") {
    const id = positional[1];
    if (!id) throw new UsageError("rf item show <id>");
    const c = await prepare(ctxFor(env), flags, { sync: true, read: true });
    const state = stateOf(c);
    const it = state.items.get(id);
    if (!it) {
      process.stderr.write(`unknown item ${id}\n`);
      return 1;
    }
    const thread = threadOf(state, id);
    // Comment text prints masked, like rf inbox; a broken mask list prints none of it.
    const { names: clientNames, error: namesError } = loadClientNames({ env, home: c.home });
    const showText = (t) =>
      namesError ? "[hidden: client-names.json unreadable]" : maskText(t, clientNames);
    if (flags.json) {
      const comments = thread.map((r) => ({
        ...r.comment,
        text: showText(r.comment.text),
        depth: r.depth,
      }));
      process.stdout.write(JSON.stringify({ ...it, comments }, null, 2) + "\n");
      return 0;
    }
    const iso = (ms) => (ms ? new Date(ms).toISOString() : "-");
    const lines = [
      `${it.id}  ${it.title}`,
      `type ${it.type}  priority ${it.priority}  status ${it.status}  lane ${it.lane ?? "-"}  train ${it.train ?? "-"}`,
      `area ${it.area ?? "-"}  parent ${it.parent ?? "-"}  eta ${it.eta ?? "-"}  gate ${it.gate ?? "-"}`,
      `assigned to ${it.assignee ? `${it.assignee}${memberName(c.config, it.assignee) ? ` (${memberName(c.config, it.assignee)})` : ""} by ${it.assignedBy ?? "-"}` : "-"}`,
      `claimed by ${claimWords(it, c.config)}${it.claimedAt ? ` since ${iso(it.claimedAt)}` : ""}${it.blocked ? `  BLOCKED by ${it.blocked.by}` : ""}`,
      `links  prs ${it.links.prs.join(",") || "-"}  branches ${it.links.branches.join(",") || "-"}`,
      `children ${it.children.join(",") || "-"}  blocked by ${it.blockedBy.join(",") || "-"}  updated ${iso(it.updatedAt)}`,
      "history:",
      ...it.history
        .slice(-5)
        .map(
          (h) =>
            `  ${iso(h.ts)} ${h.kind}${h.status ? ` ${h.status}` : ""} ${h.lane ?? ""} ${h.actor}`,
        ),
    ];
    if (thread.length) {
      lines.push(`comments (${thread.length}):`);
      for (const { comment: cm, depth } of thread) {
        const to = cm.to.length ? ` → ${cm.to.join(", ")}` : "";
        const body = showText(cm.text).replace(/\s+/g, " ");
        lines.push(
          `${"  ".repeat(depth + 1)}${iso(cm.ts)} ${authorOf(cm)}${to}: ${body}  [${cm.id}]`,
        );
      }
    }
    process.stdout.write(lines.join("\n") + "\n");
    return 0;
  }
  throw new UsageError("rf item <new|edit|show>");
}

/**
 * `rf assign <id> --to <member> [--note N]`: hands the item to one team member. It tops their
 * `rf next` (whatever its lane or role), nobody else is handed it, and it lands in their inbox.
 * `--to -` clears it. Lanes take work through `rf item edit <id> --lane`, not here.
 */
async function cmdAssign(positional, flags, env) {
  const id = positional[0];
  if (!id) throw new UsageError("rf assign <id> --to <member> [--note N]");
  if (typeof flags.to !== "string" || !flags.to.trim())
    throw new UsageError("rf assign needs --to <member id> (or --to - to clear)");
  const c = await prepare(ctxFor(env), flags, { sync: true });
  const raw = flags.to.trim();
  let to = null;
  if (!CLEAR_WORDS.has(raw)) {
    const m = findMember(c.config, raw);
    if (!m) {
      const lane = (c.config.lanes ?? []).some((l) => l.id === raw.toLowerCase());
      throw new UsageError(
        lane
          ? `"${raw}" is a lane: hand work to a lane with rf item edit ${id} --lane ${raw}`
          : `unknown member "${raw}" (members live in the specs ops/config.json)`,
      );
    }
    to = m.id;
  }
  const note = typeof flags.note === "string" && flags.note.trim() ? flags.note.trim() : undefined;
  const lane = defaultLane(c.config, c.env);
  const data = { to, ...(note ? { note } : {}) };
  const name = to ? memberName(c.config, to) : null;
  return writeCmd(c, flags, [makeEvent(c, "assign", id, data, lane)], () =>
    to ? `assigned ${id} to ${to}${name ? ` (${name})` : ""}` : `unassigned ${id}`,
  );
}

/**
 * A note the lead typed (rf lane retire, rf anomaly ack): required, and scrubbed like a comment
 * before it is written. A broken mask list refuses rather than store unmasked text.
 */
function leadNote(flags, env, c, usage) {
  if (typeof flags.note !== "string" || !flags.note.trim())
    throw new UsageError(`${usage} (--note says why, for the history)`);
  const { names, error } = loadClientNames({ env, home: c.home });
  if (error) throw new UsageError(`${BRIEF_DISABLED_NOTE}; fix it before writing a note`);
  return scrubCommentText(flags.note.trim(), names).slice(0, 500);
}

/**
 * rf lane retire <lane> --note T | rf lane unretire <lane> [--note T]: the lead takes a lane off
 * the board (out of the lane-silent alarm and the lanes list; its history stays) or brings it back.
 * The store refuses a retire while the lane still holds a claim. A lane the config no longer lists
 * is accepted when the events know it.
 */
async function cmdLane(positional, flags, env) {
  const [sub, raw] = positional;
  const usage = "rf lane retire <lane> --note T | rf lane unretire <lane> [--note T]";
  if ((sub !== "retire" && sub !== "unretire") || !raw) throw new UsageError(usage);
  if (sub === "retire" && (typeof flags.note !== "string" || !flags.note.trim()))
    throw new UsageError(`rf lane retire ${raw} needs --note T (why, for the history)`);
  const c = await prepare(ctxFor(env), flags, { sync: true });
  const state = stateOf(c);
  const low = String(raw).trim().toLowerCase();
  const lane =
    normalizeLane(raw, c.config) ??
    (state.lanes.has(low) || state.retiredLanes.has(low) ? low : null);
  if (!lane) throw new UsageError(`unknown lane "${raw}" (rf doctor lists the lanes)`);
  const data = { lane };
  if (sub === "retire" || flags.note !== undefined) data.note = leadNote(flags, env, c, usage);
  const kind = sub === "retire" ? "lane.retire" : "lane.unretire";
  const writer = defaultLane(c.config, c.env);
  return writeCmd(c, flags, [makeEvent(c, kind, null, data, writer)], () =>
    sub === "retire" ? `retired lane ${lane}` : `lane ${lane} is back`,
  );
}

/**
 * rf anomaly ls [--all] lists the event anomalies (unacknowledged ones; --all adds the rest).
 * rf anomaly ack <eventId> --note T hides that one anomaly from the alarms; a new anomaly of the
 * same kind still alarms. Claim conflicts are not listed: they clear when the loser releases.
 */
async function cmdAnomaly(positional, flags, env) {
  const [sub, eventId] = positional;
  const usage = "rf anomaly ls [--all] [--json] | rf anomaly ack <eventId> --note T";
  if (sub === "ack") {
    if (!eventId) throw new UsageError(usage);
    if (typeof flags.note !== "string" || !flags.note.trim())
      throw new UsageError(`rf anomaly ack ${eventId} needs --note T (why, for the history)`);
    const c = await prepare(ctxFor(env), flags, { sync: true });
    const data = { eventId, note: leadNote(flags, env, c, usage) };
    const writer = defaultLane(c.config, c.env);
    return writeCmd(
      c,
      flags,
      [makeEvent(c, "anomaly.ack", null, data, writer)],
      () => `acknowledged anomaly ${eventId}`,
    );
  }
  if (sub !== "ls" && sub !== undefined) throw new UsageError(usage);
  const c = await prepare(ctxFor(env), flags, { sync: false });
  const { names: clientNames, error: namesError } = loadClientNames({ env, home: c.home });
  const showText = (t) =>
    namesError ? "[hidden: client-names.json unreadable]" : maskText(t ?? "", clientNames);
  const rows = listedAnomalies(stateOf(c), { all: Boolean(flags.all) }).map((a) => ({
    ...a,
    detail: showText(a.detail),
    acked: a.acked ? { ...a.acked, note: showText(a.acked.note) } : null,
  }));
  const when = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16) + "Z" : "-");
  const text = rows.length
    ? rows
        .map(
          (a) =>
            `${a.eventId ?? "-"}  ${a.kind}  ${a.item ?? "-"}  ${when(a.ts)}  ${a.detail}` +
            (a.acked ? `  (acknowledged by ${a.acked.by}: ${a.acked.note})` : ""),
        )
        .join("\n")
    : flags.all
      ? "no anomalies"
      : "no unacknowledged anomalies (rf anomaly ls --all shows the rest)";
  print(flags, { ok: true, anomalies: rows }, text);
  return 0;
}

/** Seconds from a flag: a positive number, else the default. */
function secondsFlag(flags, name, dflt) {
  if (flags[name] === undefined) return dflt;
  const n = Number(flags[name]);
  if (!Number.isFinite(n) || n <= 0) throw new UsageError(`--${name} must be a number of seconds`);
  return n;
}

export const INBOX_WAIT_TIMEOUT_EXIT = 3;

/**
 * Comments and assignments for you: the unread ones (then marked read), or the last 20 with --all.
 * --wait [--timeout S] [--interval S]: pull the specs repo every --interval seconds (default 45)
 * and EXIT as soon as something unread is there (exit 0), or after --timeout (default 1800; exit
 * 3). An idle agent runs it as one background command: the exit is what wakes it.
 */
async function cmdInbox(flags, env) {
  if (flags.wait) {
    if (flags.all) throw new UsageError("--wait and --all do not mix");
    const timeoutMs = secondsFlag(flags, "timeout", 1800) * 1000;
    const pollMs =
      Number(env.RF_INBOX_POLL_MS) > 0
        ? Number(env.RF_INBOX_POLL_MS) // tests only
        : secondsFlag(flags, "interval", 45) * 1000;
    const until = Date.now() + timeoutMs;
    for (;;) {
      const code = await inboxOnce(flags, env, { quietWhenEmpty: true });
      if (code !== null) return code;
      const left = until - Date.now();
      if (left <= 0) break;
      await new Promise((ok) => setTimeout(ok, Math.min(pollMs, left)));
    }
    const mins = Math.round(timeoutMs / 60000);
    process.stdout.write(
      `no new messages for you in ${mins >= 1 ? `${mins} min` : `${Math.round(timeoutMs / 1000)} s`}; run rf inbox --wait again\n`,
    );
    return INBOX_WAIT_TIMEOUT_EXIT;
  }
  return (await inboxOnce(flags, env, { quietWhenEmpty: false })) ?? 0;
}

/** One inbox read. Returns the exit code, or null when empty and quietWhenEmpty (keep waiting). */
async function inboxOnce(flags, env, { quietWhenEmpty }) {
  const c = await prepare(ctxFor(env), flags, { sync: true, read: true });
  const lane = resolveLane(flags.lane, c);
  const me = meFor(c, lane);
  const state = stateOf(c);
  const { names: clientNames, error } = loadClientNames({ env, home: c.home });
  if (error) {
    // A broken mask list never prints comment text.
    process.stdout.write(`${BRIEF_DISABLED_NOTE}\n`);
    return 0;
  }
  const all = commentsFor(state, me);
  const seen = readInboxSeen(c.home, me);
  const shown = flags.all ? all.slice(-20) : all.filter((x) => isUnread(x.comment, seen));
  if (shown.length === 0 && quietWhenEmpty) return null;
  const now = Date.now();
  const n = shown.length;
  const s = n === 1 ? "" : "s";
  if (flags.json) {
    const comments = shown.map((x) => ({
      ...x.comment,
      text: maskText(x.comment.text, clientNames),
      reason: x.reason,
    }));
    process.stdout.write(JSON.stringify({ me, comments }, null, 2) + "\n");
  } else if (n === 0) {
    process.stdout.write(
      `no new messages for you (${me.actor}); rf inbox --all shows the last 20\n`,
    );
  } else {
    const head = flags.all
      ? `last ${n} comment${s} for you (${me.actor}):`
      : `${inboxHeadline(shown)} for you (${me.actor}):`;
    const lines = shown.map((x) => renderComment(x.comment, state, { now, clientNames }));
    process.stdout.write(`${head}\n${lines.join("\n")}\n`);
  }
  // Marks exactly what was shown, by id (a late arrival is still unread next time).
  if (!flags.keep && !flags.all && n > 0)
    writeInboxSeen(
      c.home,
      me,
      shown.map((x) => x.comment),
    );
  return 0;
}

async function cmdLs(flags, env) {
  const c = await prepare(ctxFor(env), flags, { sync: true, read: true });
  const state = stateOf(c);
  const lane = flags.lane !== undefined ? resolveLane(flags.lane, c) : null;
  const trainItem = flags.train ? state.items.get(flags.train) : null;
  const rows = [...state.items.values()].filter((it) => {
    if (lane && it.lane !== lane && it.claimedBy !== lane) return false;
    if (flags.train && it.train !== flags.train && !trainItem?.members.includes(it.id))
      return false;
    if (flags.status && it.status !== flags.status) return false;
    if (flags.type && it.type !== flags.type) return false;
    if (flags.open && DONE_STATUSES.includes(it.status)) return false;
    return true;
  });
  const num = (id) => (/^\d+$/.test(id) ? Number(id) : Infinity);
  rows.sort(
    (a, b) =>
      a.priority.localeCompare(b.priority) || num(a.id) - num(b.id) || a.id.localeCompare(b.id),
  );
  if (flags.json) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else
    process.stdout.write(
      rows.length ? rows.map((it) => fmtItem(it, c.config)).join("\n") + "\n" : "no items\n",
    );
  return 0;
}

async function cmdWhoami(flags, env) {
  const ctx = ctxFor(env);
  if (flags.machine !== undefined) {
    if (flags.machine === true || !String(flags.machine).trim())
      throw new UsageError("--machine needs a value");
    mkdirSync(ctx.home, { recursive: true });
    writeFileSync(join(ctx.home, "machine"), String(flags.machine).trim() + "\n");
  }
  const config = loadConfig(ctx.dir);
  if (flags.member !== undefined) {
    const raw = typeof flags.member === "string" ? flags.member.trim() : "";
    const file = join(ctx.home, MEMBER_FILE);
    if (CLEAR_WORDS.has(raw)) {
      if (existsSync(file)) writeFileSync(file, "");
    } else {
      const m = findMember(config, raw);
      if (!m)
        throw new UsageError(
          `unknown member "${raw}" (members live in the specs ops/config.json; ask the lead to add you)`,
        );
      mkdirSync(ctx.home, { recursive: true });
      writeFileSync(file, `${m.id}\n`);
    }
  }
  if (flags.lane !== undefined) {
    const lane = typeof flags.lane === "string" ? normalizeLane(flags.lane, config) : null;
    if (!lane) throw new UsageError(`unknown lane "${flags.lane}"`);
    // Record the checkout ROOT (git toplevel), so sub-folders of the checkout inherit the lane.
    const top = await exec("git", ["rev-parse", "--show-toplevel"], {
      cwd: process.cwd(),
      timeoutMs: 15000,
    });
    const root =
      top.code === 0 && top.stdout.trim()
        ? top.stdout.trim()
        : (checkoutRoot(process.cwd()) ?? process.cwd());
    setLane(ctx.home, root, lane);
  }
  const machine = machineId(config, env);
  const lane = defaultLane(config, env);
  const member = currentMember(config, env);
  const info = {
    machine,
    member: member ? { id: member.id, name: member.name, role: member.role } : null,
    lane,
    actor: actorFor({ env, machine, config }, lane),
    specsDir: ctx.dir,
    clone: existsSync(join(ctx.dir, ".git")) ? "present" : "missing",
  };
  print(
    flags,
    info,
    `machine ${info.machine}\nmember ${member ? `${member.id} (${member.name}, ${member.role})` : "-"}\nlane ${info.lane ?? "-"}\nname ${info.actor} (events and comments are written under it)\nspecs ${info.specsDir}\nclone ${info.clone}`,
  );
  // The member is a label, not a login (one shared GitHub account): say so when it looks wrong.
  const warning = memberMachineWarning(config, env, machine);
  if (warning) process.stderr.write(`${warning}\n`);
  return 0;
}

async function loadOptional(rel, label) {
  try {
    return await import(new URL(rel, import.meta.url).href);
  } catch (e) {
    if (e?.code === "ERR_MODULE_NOT_FOUND" && String(e.message).includes(rel.split("/").pop())) {
      process.stderr.write(`${label} module not available\n`);
      return null;
    }
    throw e;
  }
}

async function cmdBackfill(flags, env) {
  const mod = await loadOptional("../lib/backfill.mjs", "backfill");
  if (!mod) return 2;
  const c = await prepare(ctxFor(env), flags, { sync: true });
  const res = await mod.runBackfill({ specsDir: c.dir, boardDir: boardDir(env), dry: !!flags.dry });
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  return 0;
}

async function cmdViews(flags, env) {
  const views = await loadOptional("../lib/views.mjs", "views");
  const snap = views && (await loadOptional("../lib/snapshot.mjs", "views"));
  const coll = snap && (await loadOptional("../lib/collector.mjs", "views"));
  if (!coll) return 2;
  const c = await prepare(ctxFor(env), flags, { sync: true });
  const collector = coll.createCollector({
    repoRoot: REPO_ROOT,
    specsDir: c.dir,
    exec,
    now: Date.now,
    intervals: {},
    onUpdate: () => {},
    log: () => {},
  });
  for (const name of ["specs", "github", "branches", "bugs", "areas"])
    await collector.runOnce(name);
  const snapshot = snap.buildSnapshot({
    sources: collector.sources,
    config: c.config,
    now: Date.now(),
    machine: c.machine,
  });
  const res = await views.writeViews({
    specsDir: c.dir,
    boardDir: boardDir(env),
    snapshot,
    push: !flags["no-push"],
    dry: !!flags.dry,
    registerMode: registerModeOf(c.config),
  });
  process.stdout.write(JSON.stringify(res, null, 2) + "\n");
  return 0;
}

/** One auto-status pass (F8): poll GitHub + Railway once, then plan (dry) or append (--apply). */
export async function cmdAutoStatus(flags, env, { poll } = {}) {
  const ctx = ctxFor(env);
  const { autoStatusOnce } = await import("../lib/auto-status.mjs");
  let collector = null;
  const res = await autoStatusOnce({
    dir: ctx.dir,
    home: ctx.home,
    env,
    apply: Boolean(flags.apply),
    catchUp: Boolean(flags["catch-up"]),
    push: !flags["no-push"],
    poll: poll ?? (async () => pollOnce((collector = await makeCollector(env, ctx.dir)))),
    // PRs past the polled merged window, by number (cached on disk); injected polls bring none
    lookup: poll ? undefined : (n) => collector.lookupPrs(n),
  });
  if (!res.ran) {
    print(flags, res, `auto-status skipped: ${res.reason}`);
    return res.reason === "busy" ? 0 : 1;
  }
  if (res.dry) {
    const lines = res.planned.map((e) =>
      e.kind === "link"
        ? `  ${e.item} linked to #${e.data.prs[0]}${e.data.part ? " as a part" : ""}`
        : `  ${e.item} -> ${e.data.status} (${e.data.note})`,
    );
    const more = res.capped ? `, ${res.capped} more past the cap` : "";
    print(
      flags,
      res,
      `auto-status (dry): ${res.planned.length} change(s)${more}` +
        (lines.length
          ? `\n${lines.join("\n")}\n(re-run with --apply to write them)\n` +
            ["review", "shipping", "live"]
              .map((s) => `${s}: ${res.planned.filter((e) => e.data.status === s).length}`)
              .join(", ")
          : "") +
        (res.deployNote ? `\nNOTE: ${res.deployNote}` : "") +
        "\n(read from the local specs clone without pulling; --apply pulls first and skips moves already written)",
    );
    return 0;
  }
  if (res.pullError) {
    print(
      flags,
      res,
      `auto-status: pull failed, nothing written (${String(res.pullError).slice(0, 120)})`,
    );
    return 1;
  }
  // a failed push keeps the events committed locally; the next pull-then-push sends them, so exit 0
  const pushed = res.pushed
    ? " and pushed"
    : res.appended && !flags["no-push"]
      ? `, NOT pushed yet (${(res.warnings ?? []).join("; ").slice(0, 160) || "push failed"}); the next pass pushes them`
      : "";
  const left = res.capped ? `, ${res.capped} left (capped)` : "";
  const note = res.deployNote ? `\nNOTE: ${res.deployNote}` : "";
  print(flags, res, `auto-status: appended ${res.appended} event(s)${pushed}${left}${note}`);
  return 0;
}

/** The collector's github + railway sources, polled once (no timers), with deploy rows merged as the server does. */
async function makeCollector(env, dir) {
  const { createCollector } = await import("../lib/collector.mjs");
  return createCollector({ repoRoot: env.RF_REPO_ROOT || REPO_ROOT, specsDir: dir, env });
}

async function pollOnce(collector) {
  const { withMergedDeploys } = await import("../lib/collector.mjs");
  await collector.runOnce("github");
  await collector.runOnce("railway");
  return withMergedDeploys(collector.sources);
}

async function cmdSync(flags, env) {
  const c = await prepare(ctxFor(env), flags, { sync: false });
  const bugIds = await loadBugIds(env.RF_REPO_ROOT || REPO_ROOT);
  const res = await runSync({
    dir: c.dir,
    home: c.home,
    env,
    dry: Boolean(flags.dry),
    push: !flags["no-push"],
    bugIds,
  });
  // A skipped pass (a busy lock, the generated register) still reports what is free to start.
  const freed = res.ran ? res.freed : freedItems(stateOf(c));
  const freedText = freed
    .map((f) => {
      const by = f.blockers.map((b) => `${b.id} ${b.status}`).join(", ");
      return `\nFREE TO START: ${f.id} (${by}): ${f.title}`;
    })
    .join("");
  if (!res.ran) {
    print(
      flags,
      { ran: false, reason: res.reason, freed },
      `sync skipped (${res.reason})${freedText}`,
    );
    return 0;
  }
  const s = res.summary;
  const text =
    `sync${flags.dry ? " (dry)" : ""}: ${res.events.length} event(s): ${s.registerNew} new row(s), ` +
    `${s.registerEdits} edited, ${s.answered} answered, ${s.dropped} board item(s) dropped, ` +
    `${s.planNew} plan train(s) new, ${s.planEdits} edited, ${s.planDropped} dropped` +
    (flags.dry
      ? "\n" + res.events.map((e) => `  ${e.kind} ${e.item ?? "-"}`).join("\n")
      : `; appended ${res.appended}${res.pushed ? " and pushed" : ""}`) +
    (s.renamed?.length
      ? `\nrenamed ${s.renamed.length} monitor item(s) off register numbers: ${s.renamed
          .map((r) => `${r.from}->${r.to}`)
          .join(", ")}`
      : "") +
    (res.collisions?.length
      ? `\nREFUSED register row(s) sharing a number with a monitor item: ${res.collisions.join(", ")}`
      : "") +
    (res.refused ? `\nREFUSED the register: ${res.refused}` : "") +
    freedText;
  print(
    flags,
    {
      ran: true,
      dry: Boolean(flags.dry),
      events: res.events,
      summary: s,
      refused: res.refused ?? null,
      collisions: res.collisions ?? [],
      freed,
      appended: res.appended,
      pushed: res.pushed,
      warnings: res.warnings,
      pullError: res.pullError,
    },
    text,
  );
  if (!flags.quiet) for (const w of res.warnings) process.stderr.write(`warning: ${w}\n`);
  return res.appended > 0 && !res.pushed && !flags["no-push"] ? 3 : 0;
}

const tally = (list, keyOf) => {
  const out = {};
  for (const x of list) {
    const k = keyOf(x) ?? "unknown";
    out[k] = (out[k] ?? 0) + 1;
  }
  return out;
};

/** The accuracy counts from a snapshot object (the monitor's last view). */
export function auditFromSnapshot(snap) {
  const q = snap.ownerQueue ?? [];
  const prs = snap.prs ?? {};
  return {
    source: "snapshot",
    at: snap.generatedAt ?? null,
    items: {
      total: (snap.items ?? []).length,
      byStatus: tally(snap.items ?? [], (i) => i.status),
    },
    alarms: { total: (snap.alarms ?? []).length, byKind: tally(snap.alarms ?? [], (a) => a.kind) },
    problems: (snap.problems ?? []).length,
    ownerQueue: {
      open: q.filter((o) => (o.state ?? "open") === "open").length,
      booked: q.filter((o) => o.state === "booked").length,
      answered: (snap.answeredRecently ?? []).filter(
        (a) => !DONE_STATUSES.includes((snap.items ?? []).find((i) => i.id === a.id)?.status),
      ).length,
    },
    untrackedPrs: {
      open: (prs.open ?? []).filter((p) => !p.item).length,
      merged: (prs.merged ?? []).filter((p) => !p.item).length,
    },
    bugs: { total: (snap.bugs ?? []).length, byFix: tally(snap.bugs ?? [], (b) => b.fix?.state) },
  };
}

/** The same counts from the events alone (no PRs, alarms or bugs: those need the collector). */
export function auditFromState(state) {
  const items = [...state.items.values()];
  const queue = items.filter((i) => i.tags?.includes("owner-queue") && i.status !== "dropped");
  const answered = queue.filter((i) => i.answeredAt && !DONE_STATUSES.includes(i.status)).length;
  const unanswered = queue.filter((i) => !i.answeredAt).length;
  return {
    source: "events",
    at: state.lastEventAt ? new Date(state.lastEventAt).toISOString() : null,
    items: { total: items.length, byStatus: tally(items, (i) => i.status) },
    alarms: null,
    problems: items.filter(
      (i) =>
        ["P0", "P1"].includes(i.priority) &&
        !DONE_STATUSES.includes(i.status) &&
        !["release", "decision"].includes(i.type) &&
        !i.tags?.includes("problem") &&
        !i.tags?.includes("owner-ask"),
    ).length,
    ownerQueue: { open: unanswered, booked: 0, answered },
    untrackedPrs: null,
    bugs: null,
  };
}

function printAudit(a) {
  const lines = [`audit (${a.source}${a.at ? `, ${a.at}` : ""})`];
  const kv = (o) =>
    Object.entries(o)
      .sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))
      .map(([k, n]) => `${k} ${n}`)
      .join(", ") || "none";
  lines.push(`items by status (${a.items.total}): ${kv(a.items.byStatus)}`);
  lines.push(
    a.alarms
      ? `alarms by kind (${a.alarms.total}): ${kv(a.alarms.byKind)}`
      : "alarms by kind: n/a (events only)",
  );
  lines.push(`problems: ${a.problems}`);
  lines.push(
    `owner queue: ${a.ownerQueue.open} open, ${a.ownerQueue.booked} booked, ${a.ownerQueue.answered} answered`,
  );
  lines.push(
    a.untrackedPrs
      ? `untracked PRs: ${a.untrackedPrs.open} open, ${a.untrackedPrs.merged} merged`
      : "untracked PRs: n/a (events only)",
  );
  lines.push(
    a.bugs
      ? `bugs by fix state (${a.bugs.total}): ${kv(a.bugs.byFix)}`
      : "bugs by fix state: n/a (events only)",
  );
  return lines.join("\n");
}

async function cmdAudit(flags, env) {
  const ctx = ctxFor(env);
  const explicit = typeof flags.snapshot === "string" ? resolve(flags.snapshot) : null;
  const last = join(ctx.home, "last-snapshot.json");
  let snap = null;
  for (const file of [explicit, existsSync(last) ? last : null]) {
    if (!file) continue;
    try {
      snap = JSON.parse(readFileSync(file, "utf8"));
      break;
    } catch (e) {
      if (file === explicit) throw new Error(`cannot read snapshot ${file}: ${e.message}`);
    }
  }
  let audit;
  if (snap) audit = auditFromSnapshot(snap);
  else {
    const c = await prepare(ctx, flags, { sync: true, read: true });
    audit = auditFromState(stateOf(c));
  }
  process.stdout.write(
    flags.json ? JSON.stringify(audit, null, 2) + "\n" : printAudit(audit) + "\n",
  );
  return 0;
}

/** Plain-words brief + "since" line from the local clone and the last monitor snapshot. */
async function cmdBrief(flags, env) {
  const ctx = ctxFor(env);
  if (flags.refresh) {
    // Pull the clone for next time; skipped when a lane is writing (the lock is busy).
    try {
      const fetched = await fetchSpecs(ctx.dir);
      await tryWithSpecsLock(
        async () => {
          await ensureClone({ dir: ctx.dir, remote: ctx.remote });
          await syncSpecs(ctx.dir, { fetched });
        },
        { home: ctx.home },
      );
    } catch (e) {
      if (!flags.quiet) process.stderr.write(`warning: refresh failed: ${e?.message ?? e}\n`);
    }
    // Lane status files -> this machine's heartbeat events, committed locally and NOT pushed
    // (the monitor timer / `rf status-sync` push; a brief must stay read-mostly and fast).
    try {
      await runStatusSync({ dir: ctx.dir, home: ctx.home, env, push: false });
    } catch {
      // best effort
    }
  }
  if (flags.quiet) return 0;
  if (!existsSync(join(ctx.dir, "events"))) {
    throw new Error(`no ops clone at ${ctx.dir} (run: rf doctor)`);
  }
  const config = loadConfig(ctx.dir);
  const lane =
    flags.lane !== undefined ? resolveLane(flags.lane, { config, env }) : defaultLane(config, env);
  const events = readAllEvents(ctx.dir);
  const state = fold(events);
  let snapshot = null;
  try {
    snapshot = JSON.parse(readFileSync(join(ctx.home, "last-snapshot.json"), "utf8"));
  } catch {
    // no live monitor data here
  }
  const now = Date.now();
  const utcOffsetMin = -new Date(now).getTimezoneOffset();
  const { names: clientNames, error: namesError } = loadClientNames({ env, home: ctx.home });
  if (namesError) {
    // A broken mask list never prints item text: one note, nothing else.
    process.stdout.write(`${BRIEF_DISABLED_NOTE}
`);
    return 0;
  }
  const me = meFor({ env, machine: machineId(config, env), config }, lane);
  const text = renderBrief(state, {
    lane,
    now,
    snapshot,
    config,
    clientNames,
    utcOffsetMin,
    me,
    inboxSeen: readInboxSeen(ctx.home, me),
  });
  let since = "";
  if (typeof flags.since === "string") {
    const marker = /^\d{4}-\d\d-\d\d/.test(flags.since)
      ? { ts: Date.parse(flags.since) }
      : { lastEventId: flags.since };
    if (marker.ts !== undefined && !Number.isFinite(marker.ts))
      throw new UsageError(`--since needs an event id or an ISO time, got "${flags.since}"`);
    const { before, sorted } = splitAtMarker(events, marker);
    since = renderSince(fold(before), fold(sorted), {
      lane,
      nowMs: now,
      utcOffsetMin,
      config,
      clientNames,
    });
    if (marker.lastEventId && !sorted.some((e) => e.id === marker.lastEventId))
      throw new UsageError(`--since: no event with id ${marker.lastEventId}`);
  }
  if (flags.json) {
    const out = {
      lane,
      text,
      since,
      lastEventId: lastEventId(events),
      snapshot: snapshot !== null,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
  } else {
    process.stdout.write(`${since ? `${since}\n` : ""}${text}\n`);
  }
  return 0;
}

const BUG_MINTER_LANES = new Set(["lead", "coordinator"]);

/** The minter lane this process runs as (lead or coordinator), else { refused: words }. */
function minterCheck(config, env, what) {
  const raw = String(env.RF_LANE ?? "")
    .trim()
    .toLowerCase();
  const lane = raw ? laneId(undefined, config, env) : defaultLane(config, env);
  if (BUG_MINTER_LANES.has(lane) || BUG_MINTER_LANES.has(raw)) return { lane: lane ?? raw };
  return {
    refused:
      `refused: ${what} is limited to the lanes lead and coordinator (one minter: a single lane ` +
      "mints bug numbers so two lanes can never file the same one). " +
      `Your lane is ${lane ?? (raw || "not set (RF_LANE)")}. Ask the lead to file it.\n`,
  };
}

/** Runs scripts/campaign/bugs.mjs with args; { code, stdout, stderr } (stdout captured). */
function runBugsScript(repo, args, env) {
  const script = join(repo, "scripts", "campaign", "bugs.mjs");
  if (!existsSync(script))
    return Promise.resolve({ code: 1, stdout: "", stderr: `${script} not found` });
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: repo,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done({ code: 1, stdout, stderr: stderr + e.message }));
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
  });
}

/**
 * The tree a filing runs in (lib/bug-tree.mjs: its own scratch worktree, never the ops tree), or
 * null after printing why not. Says once on stderr where the filing will sit.
 */
function filingTree(env) {
  const got = bugFilingTree({ env, repoRoot: env.RF_REPO_ROOT || REPO_ROOT });
  if (got.refused) {
    process.stderr.write(got.refused);
    return null;
  }
  process.stderr.write(
    `filing in ${got.tree}${got.created ? " (new scratch tree)" : ""}; it stays uncommitted there until a docs PR lands it\n`,
  );
  return got.tree;
}

/**
 * `rf bug file …`: a thin wrapper over `node scripts/campaign/bugs.mjs file …` in the filing tree
 * (filingTree), args passed through unchanged. Only the lanes lead and coordinator may run it (one
 * minter, so two lanes can never file the same bug number).
 */
async function cmdBug(rest, env) {
  if (rest[0] !== "file")
    throw new UsageError("rf bug file <args passed to scripts/campaign/bugs.mjs>");
  const config = loadConfig(specsDir(env));
  const minter = minterCheck(config, env, "rf bug file");
  if (minter.refused) {
    process.stderr.write(minter.refused);
    return 1;
  }
  const repo = filingTree(env);
  if (!repo) return 1;
  const script = join(repo, "scripts", "campaign", "bugs.mjs");
  if (!existsSync(script)) {
    process.stderr.write(`error: ${script} not found\n`);
    return 1;
  }
  return new Promise((done) => {
    const child = spawn(process.execPath, [script, ...rest], { cwd: repo, stdio: "inherit", env });
    child.on("error", (e) => {
      process.stderr.write(`error: ${e.message}\n`);
      done(1);
    });
    child.on("close", (code) => done(code ?? 1));
  });
}

/** A mention for the reporter, when their actor id is a lane or a member (else no --to). */
function reporterMention(it, config) {
  const who = it.reportedBy;
  if (!who) return [];
  if (findMember(config, who)) return [findMember(config, who).id];
  return (config.lanes ?? []).some((l) => l.id === who) ? [who] : [];
}

/**
 * `rf triage pull [--dry] [--json]`: the tester reports waiting in the Ops service's inbox become
 * drafts (one appendEvents under the specs lock), then they are acknowledged. The address is
 * RF_OPS_URL, the token the one line in <ops home>/intake-pull-token. Lead and coordinator only.
 * A failed write acknowledges nothing and exits 1; the reports stay in the inbox.
 */
async function cmdTriagePull(flags, env) {
  const c = await prepare(ctxFor(env), flags, { sync: false });
  const minter = minterCheck(c.config, c.env, "rf triage pull");
  if (minter.refused) {
    process.stderr.write(minter.refused);
    return 1;
  }
  const fail = (text) => {
    process.stderr.write(`error: rf triage pull: ${text}\n`);
    return 1;
  };
  let r;
  try {
    r = await runIntakePull({
      dir: c.dir,
      home: c.home,
      env: c.env,
      machine: c.machine,
      dry: Boolean(flags.dry),
      push: !flags["no-push"],
      pull: !(flags["no-sync"] || c.env.RF_NO_SYNC),
      bugIds: await loadBugIds(c.env.RF_REPO_ROOT || REPO_ROOT),
    });
  } catch (e) {
    return fail(`${e.message} (nothing was acknowledged; the reports stay in the inbox)`);
  }
  if (!r.ran) return fail(r.error);
  if (r.pullError)
    return fail(`the specs clone could not be updated (${r.pullError}); nothing written`);
  if (r.ackError)
    process.stderr.write(
      `warning: the drafts are written but the inbox was not told (${r.ackError}); the next pull acknowledges them\n`,
    );
  for (const w of r.warnings ?? []) process.stderr.write(`warning: ${w}\n`);
  for (const bad of r.plan.invalid)
    process.stderr.write(
      `warning: a report could not become a draft and was left in the inbox: ${bad.error}\n`,
    );
  const { toWrite, toAckOnly, invalid } = r.plan;
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
  if (flags.json) {
    print(flags, {
      ok: true,
      dry: r.dry,
      written: r.written,
      acked: r.acked,
      ids: r.ids,
      toWrite: toWrite.map((w) => ({ reportId: w.reportId, title: w.title })),
      toAckOnly,
      invalid,
    });
  } else if (r.dry) {
    process.stdout.write(
      `dry run: ${plural(toWrite.length, "report")} would become drafts, ${toAckOnly.length} already have one; nothing written or acknowledged\n`,
    );
  } else if (toWrite.length + toAckOnly.length === 0) {
    process.stdout.write("no new reports in the inbox\n");
  } else {
    const n = toWrite.length + toAckOnly.length;
    process.stdout.write(
      `pulled ${plural(n, "report")}: ${plural(r.written, "draft")} written${r.ids.length ? ` (${r.ids.join(", ")})` : ""}, ${toAckOnly.length} already had one; ${r.acked} acknowledged\n`,
    );
  }
  return 0;
}

/**
 * `rf triage`: tester drafts waiting for the lead. `rf triage promote <id> --location L --severity S`
 * files it in the bug registry (scripts/campaign/bugs.mjs, minter lanes only) and closes the draft;
 * `rf triage reject <id> --reason R` closes it with the reason. The reporter gets a comment either way.
 */
async function cmdTriage(positional, flags, env) {
  const sub = positional[0];
  if (sub === undefined) {
    const c = await prepare(ctxFor(env), flags, { sync: true, read: true });
    const state = stateOf(c);
    const drafts = draftsOf(state);
    const { names: clientNames, error } = loadClientNames({ env, home: c.home });
    if (error) {
      process.stdout.write(`${BRIEF_DISABLED_NOTE}\n`);
      return 0;
    }
    const mask = (t) => maskText(t, clientNames);
    if (flags.json) {
      const rows = drafts.map((it) => ({
        id: it.id,
        title: mask(it.title),
        reportedBy: it.reportedBy,
        reportedByName: memberName(c.config, it.reportedBy),
        createdAt: new Date(it.createdAt).toISOString(),
        screen: it.screen,
        evidence: it.evidence,
        steps: it.steps === null ? null : mask(it.steps),
      }));
      process.stdout.write(JSON.stringify({ drafts: rows }, null, 2) + "\n");
      return 0;
    }
    if (!drafts.length) {
      process.stdout.write("no drafts waiting for triage\n");
      return 0;
    }
    const now = Date.now();
    const lines = drafts.map((it) => {
      const who = memberName(c.config, it.reportedBy) ?? it.reportedBy ?? "unknown";
      const age = Math.max(0, Math.round((now - it.createdAt) / 60000));
      const ago =
        age < 60
          ? `${age} min ago`
          : age < 2880
            ? `${Math.round(age / 60)} h ago`
            : `${Math.round(age / 1440)} days ago`;
      return `- ${it.id.padEnd(7)} ${mask(it.title)}  (${who}, ${ago}${it.screen ? `, ${it.screen}` : ""})`;
    });
    const n = drafts.length;
    process.stdout.write(
      `${n} draft${n === 1 ? "" : "s"} waiting for triage (rf triage promote <id> --location L --severity S | reject <id> --reason R):\n${lines.join("\n")}\n`,
    );
    return 0;
  }
  if (sub === "pull") return cmdTriagePull(flags, env);
  if (sub !== "promote" && sub !== "reject")
    throw new UsageError(
      "rf triage [pull | promote <id> --location L --severity S | reject <id> --reason R]",
    );
  const id = positional[1];
  if (!id) throw new UsageError(`rf triage ${sub} <id>`);
  if (sub === "promote") {
    if (typeof flags.location !== "string" || !flags.location.trim())
      throw new UsageError("rf triage promote needs --location (where the bug lives, for routing)");
    if (typeof flags.severity !== "string" || !flags.severity.trim())
      throw new UsageError("rf triage promote needs --severity critical|high|medium|low");
  } else if (typeof flags.reason !== "string" || !flags.reason.trim()) {
    throw new UsageError("rf triage reject needs --reason (the reporter reads it)");
  }
  const c = await prepare(ctxFor(env), flags, { sync: true });
  const minter = minterCheck(c.config, c.env, `rf triage ${sub}`);
  if (minter.refused) {
    process.stderr.write(minter.refused);
    return 1;
  }
  const state = stateOf(c);
  const it = state.items.get(id);
  if (!it) throw new UsageError(`unknown item ${id}`);
  if (it.status !== TRIAGE_STATUS)
    throw new UsageError(`${id} is not a draft (status ${it.status}); only drafts are triaged`);
  const to = reporterMention(it, c.config);
  const lane = minter.lane;
  if (sub === "reject") {
    const reason = flags.reason.trim().slice(0, 400);
    return writeCmd(
      c,
      flags,
      [
        makeEvent(
          c,
          "item.edit",
          id,
          {
            fields: {
              tags: [...new Set([...it.tags, REJECTED_TAG])],
              rejectReason: reason,
            },
          },
          lane,
        ),
        makeEvent(
          c,
          "status",
          id,
          { status: "dropped", note: `triage: not filed: ${reason}` },
          lane,
        ),
        makeEvent(
          c,
          "comment",
          id,
          { text: `Not filed: ${reason}`, ...(to.length ? { to } : {}) },
          lane,
        ),
      ],
      () => `rejected ${id}${to.length ? ` (told ${to.join(", ")})` : ""}`,
    );
  }
  // Promote: the registry lives in the product repo (public during deploy windows), so the title
  // and symptom are masked first, and a broken names list refuses rather than leaks.
  const { names: clientNames, error } = loadClientNames({ env, home: c.home });
  if (error) {
    process.stderr.write(`refused: ${BRIEF_DISABLED_NOTE}\n`);
    return 1;
  }
  const severity = flags.severity.trim();
  const repo = filingTree(c.env);
  if (!repo) return 1;
  const ran = await runBugsScript(
    repo,
    [
      "file",
      maskText(it.title, clientNames),
      "--location",
      flags.location.trim(),
      "--severity",
      severity,
      "--symptom",
      promotionSymptom(it, clientNames),
    ],
    c.env,
  );
  const bug = ran.code === 0 ? filedBugId(ran.stdout) : null;
  if (!bug) {
    process.stderr.write(
      `error: bugs.mjs file did not file a bug (exit ${ran.code})\n${ran.stderr}${ran.stdout}`,
    );
    return 1;
  }
  flags.savedSome = true; // the registry file above is written whatever happens next
  return writeCmd(
    c,
    flags,
    [
      makeEvent(
        c,
        "item.edit",
        id,
        {
          fields: {
            related: [...new Set([...it.related, bug])],
            tags: [...new Set([...it.tags, PROMOTED_TAG])],
          },
        },
        lane,
      ),
      makeEvent(c, "status", id, { status: "dropped", note: `triage: promoted to ${bug}` }, lane),
      makeEvent(
        c,
        "comment",
        id,
        {
          text: `Filed as ${bug} (${severity}). Thanks; it is tracked there now.`,
          ...(to.length ? { to } : {}),
        },
        lane,
      ),
    ],
    () => `promoted ${id} to ${bug}${to.length ? ` (told ${to.join(", ")})` : ""}`,
  );
}

async function cmdDoctor(flags, env) {
  const ctx = ctxFor(env);
  const rows = [];
  const row = (ok, name, msg) => rows.push({ ok, name, msg });
  const g = await exec("git", ["--version"]);
  row(g.code === 0, "git", g.code === 0 ? g.stdout.trim() : "git not found");
  const gh = await exec("gh", ["auth", "status"]);
  row(
    true,
    "gh",
    gh.code === 127
      ? "not installed (optional)"
      : gh.code === 0
        ? "authenticated"
        : "not authenticated (optional)",
  );
  const cloned = existsSync(join(ctx.dir, ".git"));
  row(
    cloned,
    "clone",
    cloned ? ctx.dir : `missing at ${ctx.dir} (created on first use from ${ctx.remote})`,
  );
  const config = loadConfig(ctx.dir);
  row(true, "config", `${config.lanes.length} lanes, machine ${machineId(config, env)}`);
  const members = membersOf(config);
  const byRole = ROLES.map((r) => `${members.filter((m) => m.role === r).length} ${r}`).join(", ");
  const problems = memberProblems(config);
  row(
    problems.length === 0,
    "members",
    `${members.length} members (${byRole})${problems.length ? `; ignored: ${problems.join("; ")}` : ""}`,
  );
  const machineWarning = memberMachineWarning(config, env, machineId(config, env));
  const me = currentMember(config, env)?.id ?? "none set";
  row(!machineWarning, "member", machineWarning ?? `${me} (a label, not a login)`);
  try {
    const bugs = await loadBugIds(env.RF_REPO_ROOT || REPO_ROOT);
    row(
      bugs.size > 0,
      "bugs",
      bugs.size ? `${bugs.size} registry bug ids on origin/master` : "none found in the register",
    );
  } catch (e) {
    if (!(e instanceof RegistryUnavailable)) throw e;
    row(false, "bugs", e.message);
  }
  if (cloned) {
    const last = await exec("git", ["log", "-1", "--format=%cI %s", "--", "events"], {
      cwd: ctx.dir,
    });
    row(true, "last push", last.stdout.trim() || "no events yet");
  }
  const code = await codeRow();
  row(code.ok, "code", code.msg);
  if (flags.json) process.stdout.write(JSON.stringify(rows, null, 2) + "\n");
  else
    for (const r of rows)
      process.stdout.write(`${r.ok ? "ok  " : "WARN"} ${r.name.padEnd(10)} ${r.msg}\n`);
  return rows[0].ok && code.ok ? 0 : 1;
}

/** Is the copy of this program that is running behind origin/master? Not red when it cannot tell. */
async function codeRow() {
  const fetched = await exec("git", ["fetch", "--quiet", "origin", "master"], {
    cwd: REPO_ROOT,
    timeoutMs: 30_000,
  });
  const behind = fetched.code === 0 ? codeBehind(REPO_ROOT) : null;
  if (behind === null)
    return { ok: true, msg: `couldn't check ${REPO_ROOT} against origin/master` };
  return behind > 0
    ? { ok: false, msg: behindLine(REPO_ROOT, behind) }
    : { ok: true, msg: `current (${REPO_ROOT})` };
}

export async function main(argv, env = process.env) {
  let code = 0;
  try {
    // `rf bug file …` hands its args to bugs.mjs untouched, so they bypass rf's own flag parser.
    if (argv[0] === "bug") return await cmdBug(argv.slice(1), env);
    const { positional, flags } = parseArgs(argv);
    const cmd = positional.shift();
    if (!cmd || cmd === "help" || flags.help) {
      process.stdout.write(USAGE + "\n");
      return cmd || flags.help ? 0 : 2;
    }
    switch (cmd) {
      case "event":
        code = await cmdEvent(positional, flags, env);
        break;
      case "claim":
      case "release":
      case "status":
        code = await cmdSimple(cmd, positional, flags, env);
        break;
      case "block":
        code = await cmdSimple("blocked", positional, flags, env);
        break;
      case "unblock":
        code = await cmdSimple("unblocked", positional, flags, env);
        break;
      case "comment":
        code = await cmdSimple("comment", positional, flags, env);
        break;
      case "inbox":
        code = await cmdInbox(flags, env);
        break;
      case "assign":
        code = await cmdAssign(positional, flags, env);
        break;
      case "lane":
        code = await cmdLane(positional, flags, env);
        break;
      case "anomaly":
        code = await cmdAnomaly(positional, flags, env);
        break;
      case "triage":
        code = await cmdTriage(positional, flags, env);
        break;
      case "next":
        code = await cmdNext(flags, env);
        break;
      case "item":
        code = await cmdItem(positional, flags, env);
        break;
      case "ls":
        code = await cmdLs(flags, env);
        break;
      case "whoami":
        code = await cmdWhoami(flags, env);
        break;
      case "backfill":
        code = await cmdBackfill(flags, env);
        break;
      case "views":
        code = await cmdViews(flags, env);
        break;
      case "sync":
        code = await cmdSync(flags, env);
        break;
      case "auto-status":
        code = await cmdAutoStatus(flags, env);
        break;
      case "status-sync": {
        const r = await runStatusSync({ env, push: !flags["no-push"], lockWaitMs: 5000 });
        print(
          flags,
          r,
          !r.ran
            ? "status-sync skipped (busy)"
            : r.pullError
              ? `status-sync skipped: pull failed (${String(r.pullError).slice(0, 120)})`
              : `status-sync: appended ${r.appended} heartbeat(s)${r.capped ? `, ${r.capped} left (capped)` : ""}`,
        );
        code = 0;
        break;
      }
      case "audit":
        code = await cmdAudit(flags, env);
        break;
      case "brief":
        code = await cmdBrief(flags, env);
        break;
      case "doctor":
        code = await cmdDoctor(flags, env);
        break;
      case "hash-password": {
        // Prints only the scrypt hash of a password typed on stdin (the owner pastes the hash into
        // the monitor's Railway variables; the password itself is never stored).
        const { hashPasswordCli } = await import("../lib/auth.mjs");
        await hashPasswordCli();
        code = process.exitCode ?? 0;
        break;
      }
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (e) {
    if (e?.code === "SPECS_BUSY") {
      const what = e.partial ? "The rest was not saved" : "Nothing was saved";
      process.stderr.write(
        `${what}: another RouteFlow Ops write kept the lock too long; run the same command again.\n`,
      );
      return 1;
    }
    if (e instanceof UsageError) {
      process.stderr.write(`usage error: ${e.message}\n${USAGE}\n`);
      return 2;
    }
    if (e instanceof RegistryUnavailable) {
      // fail closed: no register is an error, never "zero bugs"
      process.stderr.write(`error: ${e.message}\n`);
      return 2;
    }
    process.stderr.write(`error: ${e?.message ?? e}\n`);
    return 1;
  }
  return code;
}

/**
 * `rf` typed in an old checkout runs the current tree's program, the one the hooks already run
 * (.claude/hooks/ops-run.mjs chooses it; RF_OPS_TREE=local keeps this copy).
 */
async function runCurrent(argv, env = process.env) {
  let current = null;
  try {
    const ops = await import("../../../.claude/hooks/ops-run.mjs");
    let chosen = ops.chooseTree({ env });
    // A person's command can wait for a slow git; a hook cannot.
    if (chosen.unknown)
      chosen = ops.chooseTree({
        env,
        check: (t) => ops.treeProblem(t, { timeoutMs: ops.SCHEDULER_GIT_TIMEOUT_MS }),
      });
    if (chosen.problem)
      process.stderr.write(`rf: ${chosen.problem}; running this checkout's copy\n`);
    const file = chosen.tree && join(chosen.tree, "tools", "ops-monitor", "bin", "rf.mjs");
    if (file && !sameTree(chosen.tree, REPO_ROOT) && existsSync(file)) {
      current = await import(pathToFileURL(file).href);
      env.RF_BOARD_DIR ??= boardDir(env); // board files stay with the checkout rf was typed in
    }
  } catch {
    current = null; // fail open: this copy
  }
  return (current?.main ?? main)(argv, env);
}

void STATUSES;
void TYPES;
void PRIORITIES;
void PR_ACTIONS;

if (
  process.argv[1] &&
  fileURLToPath(import.meta.url) === fileURLToPath(pathToFileURL(process.argv[1]))
) {
  runCurrent(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
