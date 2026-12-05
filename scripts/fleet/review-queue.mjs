#!/usr/bin/env node
// The review queue: every open PR that still needs a read, fed from GitHub every 5 minutes by the fleet scheduler.
// Readers self-claim from it the moment a PR opens (CI need not be green), both readers of a two-read PR at once.
//   review-queue.mjs build [--publish]        poll GitHub, write ~/.routeflow/fleet/review-queue.{json,md};
//                                             --publish also rewrites the queue issue body when it changed
//   review-queue.mjs next --seat S            the item this seat should take next (its own delta reads first);
//                                             reads the published review-queue.json, never calls GitHub
//   review-queue.mjs claim --pr N --seat S [--reviewer R-n] [--dry-run]
//                                             posts "CLAIM R-n · S · #N at <head sha> · slot <k>" on the PR; reads PR N only
//                                             (its head, files, status, comments), never the other open PRs
//   review-queue.mjs verdict-line --pr N --seat S --reviewer R-n --verdict PASS|FAIL --sha <sha read>
//                                             prints the canonical VERDICT first line; refused if the head moved
// Reads needed: the desk's own rule (read-rule.mjs marksNeeded) on every path, old and new (renames included).
// Risk class comes from scripts/review-tier.mjs, run as a child process and cached per head sha.
// Claims and verdicts live as PR comments (first line), so every machine sees the same queue.
// GitHub budget (the shared REST limit is 5000/h for every session on the machine): only the scheduler's `build`
// scans the open PRs; it keeps pulls/N/files per head sha, reads each PR's comments once, and refuses to start
// below config.reviewQueueRateFloor calls left. `next`, `claim` and `verdict-line` cost a small constant.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  appendLog,
  builderFromStatuses,
  fleetDir,
  ghJson,
  ghRun,
  loadConfig,
  writeAtomic,
} from "./lib.mjs";
import { isDocsOnly, listFiles, marksNeeded, prPaths } from "./read-rule.mjs";
import {
  R_ID,
  R_ID_RE,
  TRUSTED_AUTHORS,
  independentPasses,
  listVerdicts,
  readsAt,
} from "./verdicts.mjs";

export const CLAIM_TTL_MIN = 90;
/** `next` warns when the published queue is older than this (the scheduler builds it every 5 min). */
export const NEXT_STALE_MIN = 20;
export const DEFAULT_RATE_FLOOR = 1000;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SEP = String.raw`\s*[·|]\s*`;
export const CLAIM_RE = new RegExp(
  String.raw`^\**\s*CLAIM\s+(${R_ID})(?![\w-])` +
    SEP +
    String.raw`([\w.-]+)` +
    SEP +
    String.raw`#(\d+)\s+at\s+([0-9a-f]{40})(?:` +
    SEP +
    String.raw`slot\s+(1|2|delta))?`,
);

export function parseClaim(body = "") {
  const m = CLAIM_RE.exec(String(body).split(/\r?\n/, 1)[0].trim());
  return m ? { reviewer: m[1], seat: m[2], pr: Number(m[3]), sha: m[4], slot: m[5] ?? null } : null;
}

/** The desk's own rule (read-rule.mjs), on every path old and new: never a second copy. */
export const readsNeeded = ({ paths, tier, config }) =>
  marksNeeded({ tier, docsOnly: isDocsOnly(paths, config), paths, config });

/**
 * One fetch per PR's comment list: claims and verdicts parse the same comments, so a second read of the same
 * list is served from memory. Posts (no "?" in the path) and every other call pass straight through.
 */
export const onceComments = (gh) => {
  const seen = new Map();
  return (args) => {
    if (!args.some((a) => /\/issues\/\d+\/comments\?/.test(a))) return gh(args);
    const k = args.join(" ");
    if (!seen.has(k)) seen.set(k, gh(args));
    return seen.get(k);
  };
};

/** The [lo, hi] R id block for a seat: an exact key, else the longest "prefix*" key; null = no block. */
export function blockFor(config, seat) {
  const blocks = config.reviewerIdBlocks ?? {};
  if (Array.isArray(blocks[seat])) return blocks[seat];
  let best = null;
  for (const [k, v] of Object.entries(blocks))
    if (k.endsWith("*") && seat.startsWith(k.slice(0, -1)) && (!best || k.length > best[0].length))
      best = [k, v];
  return best ? best[1] : null;
}

/**
 * The next R id from the seat's own block: after the seat's last id (kept in review-ids.json), skipping any id
 * already used on this PR, wrapping at the end of the block. No global max lookup: a seat's block is its own.
 * Returns { id, n } or null (block full on this PR).
 */
export function nextBlockId({ block, last, used }) {
  const [lo, hi] = block;
  const size = hi - lo + 1;
  const first = Number.isInteger(last) && last >= lo && last < hi ? last + 1 : lo;
  for (let i = 0; i < size; i++) {
    const n = lo + ((first - lo + i) % size);
    if (!used.has(`R-${n}`)) return { id: `R-${n}`, n };
  }
  return null;
}

/** R id -> seats that used it on PR n, in claims and verdicts. */
export function usedIds(gh, repo, n) {
  const used = new Map();
  for (const x of [...listClaims(gh, repo, n), ...listVerdicts(gh, repo, n)])
    used.set(x.reviewer, (used.get(x.reviewer) ?? new Set()).add(x.seat));
  return used;
}

/** Trusted CLAIM comments on PR n. */
export function listClaims(gh, repo, n) {
  const out = gh([
    "api",
    "--paginate",
    `repos/${repo}/issues/${n}/comments?per_page=100`,
    "--jq",
    ".[] | [.id, .created_at, .author_association, .body] | @json",
  ]);
  const rows = [];
  for (const l of String(out).split("\n")) {
    if (!l.trim()) continue;
    const [id, at, assoc, body] = JSON.parse(l);
    if (!TRUSTED_AUTHORS.has(assoc)) continue;
    const c = parseClaim(body);
    if (c && c.pr === Number(n)) rows.push({ ...c, at, id });
  }
  return rows;
}

/**
 * One PR's queue entry from its facts. verdicts/claims: parsed comments (oldest first). Returns
 * { pr, sha, cls, tier, need, done: [...], fails: [...], items: [{ kind, slot, seat?, claimedBy? }], state }.
 * state: "read" (open items), "claimed" (all slots claimed), "fail" (a FAIL on the head: the builder fixes),
 * "done" (enough independent PASSes on the head).
 */
export function entryFor({ pr, sha, cls, tier, need, verdicts, claims, now }) {
  const { passes, fails } = readsAt(verdicts, sha);
  const done = independentPasses(passes);
  const base = { pr, sha, cls, tier, need, done: done.map((v) => `${v.reviewer}/${v.seat}`) };
  if (fails.length)
    return {
      ...base,
      fails: fails.map((v) => `${v.reviewer}/${v.seat}`),
      items: [],
      state: "fail",
    };
  if (done.length >= need) return { ...base, fails: [], items: [], state: "done" };
  const live = claims.filter(
    (c) =>
      c.sha === sha &&
      now - Date.parse(c.at) < CLAIM_TTL_MIN * 60_000 &&
      !verdicts.some(
        (v) => v.sha === sha && v.seat === c.seat && Date.parse(v.at) >= Date.parse(c.at),
      ),
  );
  const doneSeats = new Set(passes.map((v) => v.seat));
  // Delta: a seat that read an OLDER sha of this PR and has no verdict on the head re-reads its own delta.
  const priorSeats = new Map();
  for (const v of verdicts) if (v.sha !== sha) priorSeats.set(v.seat, v);
  const items = [];
  for (const [seat, v] of priorSeats) {
    if (doneSeats.has(seat) || verdicts.some((x) => x.sha === sha && x.seat === seat)) continue;
    if (items.length + done.length >= need) break;
    const c = live.find((x) => x.seat === seat);
    items.push({
      kind: "delta",
      slot: "delta",
      seat,
      from: v.sha,
      prior: `${v.reviewer} ${v.verdict}`,
      claimedBy: c ? `${c.reviewer}/${c.seat}` : null,
    });
  }
  const otherClaims = live.filter(
    (c) => !items.some((i) => i.seat === c.seat) && !doneSeats.has(c.seat),
  );
  for (let k = done.length + items.length + 1; k <= need; k++) {
    const c = otherClaims.shift();
    items.push({ kind: "read", slot: String(k), claimedBy: c ? `${c.reviewer}/${c.seat}` : null });
  }
  return {
    ...base,
    fails: [],
    items,
    state: items.some((i) => !i.claimedBy) ? "read" : "claimed",
  };
}

function defaultTier(n, sha, cache) {
  if (cache[sha]) return cache[sha];
  try {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts", "review-tier.mjs"), "--pr", String(n), "--json"],
      {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        windowsHide: true,
      },
    );
    const j = JSON.parse(out.trim().split("\n").pop());
    cache[sha] = { tier: j.tier === 2 ? 2 : 1, cls: j.cls ?? "?", reason: j.reason ?? "" };
  } catch {
    return { tier: 1, cls: "unknown", reason: "classifier gave no answer" };
  }
  return cache[sha];
}

export function render(entries, at) {
  const open = entries.filter((e) => e.state === "read" || e.state === "claimed");
  const lines = [
    `# Review queue`,
    ``,
    `Built ${at} from GitHub by the fleet scheduler (scripts/fleet/review-queue.mjs, every 5 min). Do not edit by hand.`,
    ``,
    `Take work: \`node scripts/fleet/review-queue.mjs next --seat <seat>\`, then \`claim --pr N --seat <seat>\`. Post the verdict as a PR comment whose FIRST line is \`VERDICT R-<n> · <seat> · #<pr> at <40-char head sha> · PASS|FAIL · sess=<session id>\` (\`verdict-line --sha <the sha you read>\` prints it with your session, and refuses if the head moved). R ids are never shared between seats. The merge desk counts only that line, on the exact head sha, and never a read from the session that pushed the head. Two-read PRs: both slots may be claimed at once, by different seats. Never read a PR your own seat built; \`claim\` refuses one your session pushed. A claim lapses after ${CLAIM_TTL_MIN} min without a verdict.`,
    ``,
    `| PR | head | class | reads | done at head | open items | builder |`,
    `|---|---|---|---|---|---|---|`,
  ];
  // builder: whether the head carries a fleet/builder record. "unknown" means the desk cannot tell the builder's
  // session from a reader's on this head (and, with requireVerdictSession, counts no read on it).
  for (const e of open)
    lines.push(
      `| #${e.pr} | \`${e.sha.slice(0, 10)}\` | ${e.cls} | ${e.need} | ${e.done.join(", ") || "-"} | ${e.items
        .map((i) =>
          i.kind === "delta"
            ? `delta for ${i.seat} (${i.prior} at ${i.from.slice(0, 10)})${i.claimedBy ? ` claimed ${i.claimedBy}` : ""}`
            : `slot ${i.slot}${i.claimedBy ? ` claimed ${i.claimedBy}` : " OPEN"}`,
        )
        .join("; ")} | ${e.builderKnown ? "recorded" : "**unknown**"} |`,
    );
  if (!open.length) lines.push(`| - | | | | | nothing waiting | |`);
  const fail = entries.filter((e) => e.state === "fail");
  const done = entries.filter((e) => e.state === "done");
  lines.push(
    ``,
    `Waiting for a fix (FAIL on the head): ${fail.map((e) => `#${e.pr} (${e.fails.join(", ")})`).join(", ") || "none"}`,
  );
  lines.push(`Reads complete on the head: ${done.map((e) => `#${e.pr}`).join(", ") || "none"}`);
  return lines.join("\n") + "\n";
}

const readJson = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8")) ?? {};
  } catch {
    return {};
  }
};

/** The per-sha caches (risk tier, file paths) and the one-PR entry both `build` and `claim` use. */
function makeReader({ gh, config, dir, now, tierOf }) {
  const tierFile = path.join(dir, "review-tier-cache.json");
  const filesFile = path.join(dir, "review-files-cache.json");
  const tiers = readJson(tierFile);
  const files = readJson(filesFile);
  const tier = tierOf ?? ((n, sha) => defaultTier(n, sha, tiers));
  /** Old AND new path of each rename, from the REST files API, kept per head sha: a head's files never change. */
  const pathsAt = (n, sha) => {
    if (Array.isArray(files[sha])) return files[sha];
    files[sha] = prPaths(listFiles(gh, config.repo, n));
    return files[sha];
  };
  const entryOf = (p) => {
    const t = tier(p.number, p.headRefOid);
    // Saved per PR: a SIGKILL at the job timeout keeps every answer so far (the next run starts warm).
    if (!tierOf) writeAtomic(tierFile, tiers);
    const paths = pathsAt(p.number, p.headRefOid);
    const need = readsNeeded({ paths, tier: t.tier, config });
    const st = ghJson(gh, [
      "api",
      `repos/${config.repo}/commits/${p.headRefOid}/status?per_page=100`,
    ]);
    const once = onceComments(gh);
    return {
      entry: {
        ...entryFor({
          pr: p.number,
          sha: p.headRefOid,
          cls: t.cls,
          tier: t.tier,
          need,
          verdicts: listVerdicts(once, config.repo, p.number),
          claims: listClaims(once, config.repo, p.number),
          now: now(),
        }),
        builderKnown: builderFromStatuses(st.statuses) !== null,
      },
      statuses: st.statuses,
      once,
    };
  };
  const save = (keep) => {
    writeAtomic(
      filesFile,
      keep ? Object.fromEntries(Object.entries(files).filter(([k]) => keep.has(k))) : files,
    );
    if (keep && !tierOf)
      writeAtomic(tierFile, Object.fromEntries(Object.entries(tiers).filter(([k]) => keep.has(k))));
  };
  return { entryOf, save };
}

export function build({
  gh = ghRun,
  config = loadConfig(),
  dir = fleetDir(),
  now = () => Date.now(),
  tierOf,
} = {}) {
  const reader = makeReader({ gh, config, dir, now, tierOf });
  const prs = ghJson(gh, [
    "pr",
    "list",
    "--repo",
    config.repo,
    "--state",
    "open",
    "--base",
    "master",
    "--limit",
    "200",
    "--json",
    "number,headRefOid,isDraft",
  ])
    .filter((p) => !p.isDraft && !(config.neverMerge ?? []).includes(p.number))
    .sort((a, b) => a.number - b.number);
  const entries = prs.map((p) => reader.entryOf(p).entry);
  reader.save(new Set(prs.map((p) => p.headRefOid)));
  const at = new Date(now()).toISOString();
  writeAtomic(path.join(dir, "review-queue.json"), { at, entries });
  const md = render(entries, at);
  writeAtomic(path.join(dir, "review-queue.md"), md);
  return { at, entries, md };
}

/**
 * Before any multi-PR scan: how many REST calls are left (the rate_limit read itself is free). Returns null when
 * the scan may run, else the message that refuses it. A failed read refuses too (fail closed).
 */
export function rateRefusal(gh, config) {
  const floor = config.reviewQueueRateFloor ?? DEFAULT_RATE_FLOOR;
  let core;
  try {
    core = ghJson(gh, ["api", "rate_limit"]).resources.core;
    if (!Number.isFinite(core.remaining)) throw new Error("no core.remaining in the answer");
  } catch (e) {
    const why = String(e?.message ?? e).split(/\r?\n/)[0];
    return `review-queue: GitHub rate limit unknown (${why}); not scanning`;
  }
  if (core.remaining >= floor) return null;
  const reset = Number.isFinite(core.reset) ? new Date(core.reset * 1000).toISOString() : "later";
  return `review-queue: GitHub REST core has ${core.remaining} left (floor ${floor}), resets ${reset}; not scanning, the last published queue stands`;
}

/** Rewrite the queue issue body only when the table (not the timestamp) changed. */
export function publish({ gh = ghRun, config = loadConfig(), md }) {
  const issue = config.reviewQueueIssue;
  if (!issue) return "no reviewQueueIssue in config.json; not published";
  const strip = (s) => String(s).replace(/^Built .*$/m, "");
  const cur = ghJson(gh, ["api", `repos/${config.repo}/issues/${issue}`]).body ?? "";
  if (strip(cur).trim() === strip(md).trim()) return `issue #${issue} unchanged`;
  gh(["api", "-X", "PATCH", `repos/${config.repo}/issues/${issue}`, "-f", `body=${md}`]);
  return `issue #${issue} updated`;
}

/** The next item for a seat: its own delta first, then the oldest open slot on a PR this seat has not read. */
export function nextFor(entries, seat) {
  for (const e of entries)
    for (const i of e.items)
      if (i.kind === "delta" && i.seat === seat && !i.claimedBy)
        return { pr: e.pr, sha: e.sha, item: i };
  for (const e of entries) {
    if (e.state !== "read") continue;
    if (e.done.some((d) => d.endsWith(`/${seat}`))) continue;
    if (
      e.items.some(
        (i) => i.claimedBy?.endsWith(`/${seat}`) || (i.kind === "delta" && i.seat === seat),
      )
    )
      continue;
    const i = e.items.find((x) => x.kind === "read" && !x.claimedBy);
    if (i) return { pr: e.pr, sha: e.sha, item: i };
  }
  return null;
}

function args(argv) {
  const o = { _: argv[0] };
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--publish" || a === "--dry-run") o[a.slice(2)] = true;
    else if (a.startsWith("--")) o[a.slice(2)] = argv[++i];
  }
  return o;
}

export function main(
  argv,
  {
    gh = ghRun,
    config = loadConfig(),
    dir = fleetDir(),
    log = console,
    now = () => Date.now(),
    tierOf,
    session = process.env.CLAUDE_CODE_SESSION_ID ?? null,
  } = {},
) {
  const o = args(argv);
  // This reader's session, appended to CLAIM and VERDICT lines so the desk can tell it from the builder's.
  const sess = /^[\w-]{4,60}$/.test(session ?? "") ? ` · sess=${session}` : "";
  if (o._ === "build") {
    const refused = rateRefusal(gh, config);
    if (refused) return (log.error(refused), 3);
    const r = build({ gh, config, dir, now, tierOf });
    const open = r.entries.filter((e) => e.state === "read").length;
    let pub = "";
    if (o.publish) pub = `; ${publish({ gh, config, md: r.md })}`;
    log.log(`review-queue: ${r.entries.length} open PRs, ${open} with an open read${pub}`);
    return 0;
  }
  if (o._ === "next") {
    if (!/^[\w.-]+$/.test(o.seat ?? "")) return (log.error("--seat is required"), 2);
    // The scheduler's published queue, never a rebuild: a rebuild pages every open PR's files and comments.
    const file = path.join(dir, "review-queue.json");
    const q = readJson(file);
    if (!Array.isArray(q.entries))
      return (
        log.error(
          `review-queue: no published queue at ${file} (the scheduler job review-queue builds it every 5 min; the same table is in issue #${config.reviewQueueIssue})`,
        ),
        2
      );
    const age = Math.round((now() - Date.parse(q.at)) / 60_000);
    if (!(age <= NEXT_STALE_MIN))
      log.error(
        `review-queue: the published queue is ${age} min old (built ${q.at}); the scheduler may be down. claim re-checks the PR live.`,
      );
    const pick = nextFor(q.entries, o.seat);
    log.log(pick ? JSON.stringify(pick) : "review-queue: nothing for this seat");
    return 0;
  }
  if (o._ === "claim") {
    if (!/^[\w.-]+$/.test(o.seat ?? "")) return (log.error("--seat is required"), 2);
    const n = Number(o.pr);
    if (!Number.isInteger(n) || n < 1) return (log.error("--pr N is required"), 2);
    // PR N only: its head, files (cached per head), status and comments. Never the other open PRs.
    const view = ghJson(gh, [
      "pr",
      "view",
      String(n),
      "--repo",
      config.repo,
      "--json",
      "number,headRefOid,isDraft,state",
    ]);
    if (view.state !== "OPEN" || view.isDraft || (config.neverMerge ?? []).includes(n))
      return (log.error(`#${o.pr} is not in the queue (closed, draft or never-merge)`), 2);
    const reader = makeReader({ gh, config, dir, now, tierOf });
    const { entry: e, statuses, once } = reader.entryOf({ number: n, headRefOid: view.headRefOid });
    reader.save();
    const own = e.items.find((i) => i.kind === "delta" && i.seat === o.seat && !i.claimedBy);
    const item =
      own ??
      (e.state === "read" && !e.items.some((i) => i.kind === "delta" && i.seat === o.seat)
        ? e.items.find((i) => i.kind === "read" && !i.claimedBy)
        : null);
    if (!item) return (log.error(`#${n}: no open item for ${o.seat} (state ${e.state})`), 2);
    if (
      e.done.some((d) => d.endsWith(`/${o.seat}`)) ||
      e.items.some((i) => i.claimedBy?.endsWith(`/${o.seat}`))
    )
      return (log.error(`#${n}: ${o.seat} already holds a read here; two reads need two seats`), 2);
    // R ids are the desk's read keys: never shared between seats. Default: epoch ms, bumped past any id in use.
    const used = usedIds(once, config.repo, n);
    let reviewer = o.reviewer;
    let blockN = null;
    if (!reviewer) {
      // A seat with a block in config.reviewerIdBlocks takes its next id there (no lookup of other seats' ids).
      const block = blockFor(config, o.seat);
      const pick = block
        ? nextBlockId({ block, last: readJson(path.join(dir, "review-ids.json"))[o.seat], used })
        : null;
      if (block && !pick)
        return (
          log.error(
            `#${n}: every id in ${o.seat}'s block R-${block[0]}..R-${block[1]} is used here; pass --reviewer`,
          ),
          2
        );
      if (pick) {
        reviewer = pick.id;
        blockN = pick.n;
      } else {
        let ms = now();
        while (used.has(`R-${ms}`)) ms++;
        reviewer = `R-${ms}`;
      }
    }
    if (!R_ID_RE.test(reviewer))
      return (log.error("--reviewer must look like R-123 or a delta id like R-123d"), 2);
    const other = [...(used.get(reviewer) ?? [])].filter((s) => s !== o.seat);
    if (other.length)
      return (log.error(`${reviewer} is already used on #${n} by ${other.join(", ")}`), 2);
    if (sess && builderFromStatuses(statuses) === session)
      return (
        log.error(`#${n}: head ${e.sha.slice(0, 10)} was built by this session; read another PR`),
        2
      );
    if (!sess)
      log.error(
        `claim: CLAUDE_CODE_SESSION_ID is unset: the builder check was skipped and this CLAIM carries no sess= (run it from a Claude session)`,
      );
    const line = `CLAIM ${reviewer} · ${o.seat} · #${n} at ${e.sha} · slot ${item.slot}${sess}`;
    if (o["dry-run"]) return (log.log(`would post: ${line}`), 0);
    gh([
      "api",
      `repos/${config.repo}/issues/${n}/comments`,
      "-f",
      `body=${line}\n\nSelf-claimed from the review queue.`,
    ]);
    if (blockN !== null) {
      const idsFile = path.join(dir, "review-ids.json");
      writeAtomic(idsFile, { ...readJson(idsFile), [o.seat]: blockN });
    }
    appendLog(path.join(dir, "review-claims.jsonl"), {
      pr: n,
      sha: e.sha,
      seat: o.seat,
      reviewer,
      slot: item.slot,
    });
    log.log(line);
    return 0;
  }
  if (o._ === "verdict-line") {
    if (
      !R_ID_RE.test(o.reviewer ?? "") ||
      !/^[\w.-]+$/.test(o.seat ?? "") ||
      !/^(PASS|FAIL)$/.test(o.verdict ?? "") ||
      !/^[0-9a-f]{40}$/.test(o.sha ?? "")
    )
      return (
        log.error(
          "needs --pr N --seat S --reviewer R-n --verdict PASS|FAIL --sha <40-char sha you read>",
        ),
        2
      );
    const head = ghJson(gh, [
      "pr",
      "view",
      String(o.pr),
      "--repo",
      config.repo,
      "--json",
      "headRefOid",
    ]).headRefOid;
    // The line names the sha READ, never whatever the head is now: a push in between must not turn a PASS
    // onto unread code.
    if (head !== o.sha)
      return (
        log.error(
          `head moved since your read (${o.sha.slice(0, 10)} -> ${String(head).slice(0, 10)}); read the delta`,
        ),
        2
      );
    const other = [...(usedIds(onceComments(gh), config.repo, o.pr).get(o.reviewer) ?? [])].filter(
      (s) => s !== o.seat,
    );
    if (other.length)
      return (log.error(`${o.reviewer} is already used on #${o.pr} by ${other.join(", ")}`), 2);
    log.log(`VERDICT ${o.reviewer} · ${o.seat} · #${o.pr} at ${o.sha} · ${o.verdict}${sess}`);
    return 0;
  }
  log.error(
    "usage: review-queue.mjs build [--publish] | next --seat S | claim --pr N --seat S [--reviewer R-n] [--dry-run] | verdict-line --pr N --seat S --reviewer R-n --verdict PASS|FAIL --sha <sha read>",
  );
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
