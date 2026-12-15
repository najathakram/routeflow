#!/usr/bin/env node
/**
 * Start gate (J4). PreToolUse on Agent / Task and mcp__ccd_session__start_session, lead session only.
 * Every builder start carries `role: builder` in the first 3 lines of its brief; every reviewer start carries
 * `role: reviewer`. The role is read ONLY from a line that STARTS with it (any case, trailing text allowed:
 * `role: builder (W-1955)`) within the first 3 non-empty lines of the prompt, brief or message; a role line deeper in the body is ignored. With no role line, Agent/Task
 * subagent_type "builder" is a builder and "feature-reviewer" / "qa-engineer" a reviewer. No name or title guessing.
 * Only a builder is counted: refused (warn mode: warned) beyond the seat cap for its machine, when its brief names
 * no item id from the ranked list, or when ANY ranked item the brief names (every one, even "do not touch bk-9") has
 * a risk class (money, db, tenancy, signin; aliases in RISK_ALIAS; a string or an array) and no `decision` path to an
 * existing architect-panel decision.md file (absolute, or relative to <home>): "run /architect-panel <id>". Any other
 * non-empty risk word gets a note.
 * Step 0 (W-1955): a builder start is also refused (warn mode: warned) when neither its prompt nor a brief file it
 * names (a `...briefs/<name>.md` path; `_common.md` is the template and never counts) carries a `Step 0 (KNOW)`
 * section, and, when a named ranked item has a panel risk class or is a screen item (`screen: true` or
 * `kind: "screen"` in ranked.json, or risk word "screen"), a `Variation map` section. A start with no role that names a ranked item gets a one-line note, never a deny.
 * Machine: tool_input host/target; absent, "local" or "this" = seats.machine; other names map through seats.hosts or
 * must be a caps key, else a note and not counted. Local files the lead writes under <home>/:
 *   seats.json  {"machine":"pc","caps":{"pc":4,"laptop":2},"hosts":{"win-laptop":"laptop"},
 *                "seats":[{"session":"..","item":"bk-01","machine":"pc"}]}
 *   ranked.json {"items":["bk-01","W-1437",...]} or {"items":[{"id":"bk-01","risk":"money","decision":"<path>"}]}
 * A missing or unreadable file never refuses; it prints one note.
 */
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import {
  REPO_ROOT,
  isEntry,
  isLead,
  join,
  localHome,
  main,
  readJson,
  seatsAgeLine,
  verdict,
} from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

export const ID = "start-gate";
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const str = (x) => (typeof x === "string" ? x : "");
const ROLE_LINE = /^role:\s*(builder|reviewer)(?![\w-])/i;
// R-3173: a LINE-START heading, with real content under it. The builder card (injected by brief.mjs) names the
// sections inside a bullet, which neither starts a line with "#" nor has two lines of content, so it never counts.
const STEP0 = /^#{1,6}[ \t]+Step 0 \(KNOW\)[ \t]*$/i;
const VARMAP = /^#{1,6}[ \t]+Variation map\b.*$/i;
const HEADING = /^#{1,6}[ \t]+\S/;
const PLACEHOLDER = /<[^>\n]+>|\bTODO\b/i;

/** True when `text` has a line-start heading matching `re` with 2 or more non-empty lines before the next heading, none a placeholder. */
export function hasSection(text, re) {
  const lines = String(text).split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    if (!re.test(lines[i].trim())) continue;
    const body = [];
    for (let j = i + 1; j < lines.length && !HEADING.test(lines[j]); j++)
      if (lines[j].trim()) body.push(lines[j]);
    if (body.length >= 2 && !body.some((l) => PLACEHOLDER.test(l))) return true;
  }
  return false;
}
/** null when `re`'s section is fine, else why the first matching heading fails: "line N: ...". No heading: "no heading". */
export function sectionIssue(text, re) {
  const lines = String(text).split(/\r?\n/);
  const at = lines.findIndex((l) => re.test(l.trim()));
  if (at < 0) return "no heading";
  const body = [];
  let closer = 0;
  for (let j = at + 1; j < lines.length; j++) {
    if (HEADING.test(lines[j])) {
      closer = j + 1;
      break;
    }
    if (lines[j].trim()) body.push({ n: j + 1, l: lines[j] });
  }
  const ph = body.find((b) => PLACEHOLDER.test(b.l));
  if (ph) return `line ${ph.n}: placeholder \`${ph.l.trim().slice(0, 40)}\``;
  if (body.length >= 2) return null;
  return closer
    ? `line ${closer}: a heading closes the section after ${body.length} real line(s), need 2`
    : `line ${at + 1}: only ${body.length} real line(s), need 2`;
}
const BRIEF_PATH = /[\w./\\:~-]*briefs[\\/][\w.-]+\.md/gi;
const TYPE_ROLE = { builder: "builder", "feature-reviewer": "reviewer", "qa-engineer": "reviewer" };

export function briefOf(p) {
  const i = p.tool_input ?? {};
  return [i.prompt, i.brief, i.message, i.description, i.title, i.name].map(str).join("\n");
}

/** The role from a `role: ...` line in the first 3 non-empty lines of prompt, brief or message, else null. */
export function roleLine(p) {
  const i = p.tool_input ?? {};
  for (const field of [i.prompt, i.brief, i.message]) {
    const head = str(field)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean)
      .slice(0, 3);
    for (const l of head) {
      const m = l.match(ROLE_LINE);
      if (m) return m[1].toLowerCase();
    }
  }
  return null;
}

/** "builder" | "reviewer" | "none" | "skip" (not a start tool). */
export function classify(p) {
  const tool = str(p.tool_name);
  const isAgent = tool === "Agent" || tool === "Task";
  if (!isAgent && !/start_session$/.test(tool)) return "skip";
  const role = roleLine(p);
  if (role) return role;
  if (isAgent) return TYPE_ROLE[str(p.tool_input?.subagent_type)] ?? "none";
  return "none";
}
export const isBuilderStart = (p) => classify(p) === "builder";

/** Ranked items as [{ id, risk, decision }]; a bare string is an item with no risk class. */
export const rankedItems = (home) =>
  (readJson(join(home, "ranked.json"))?.items ?? [])
    .map((x) =>
      typeof x === "string"
        ? { id: x }
        : { id: x?.id, risk: x?.risk, decision: x?.decision, screen: x?.screen, kind: x?.kind },
    )
    .filter((x) => typeof x.id === "string" && x.id);
export const rankedIds = (home) => rankedItems(home).map((x) => x.id);

/** Risk words (lower case, runs of space/underscore as one space) that need an architect-panel ruling. */
const RISK_ALIAS = {
  money: "money",
  billing: "money",
  payment: "money",
  invoice: "money",
  ledger: "money",
  db: "db",
  database: "db",
  migration: "db",
  schema: "db",
  prisma: "db",
  tenancy: "tenancy",
  tenant: "tenancy",
  "multi-tenant": "tenancy",
  signin: "signin",
  "sign-in": "signin",
  "sign in": "signin",
  auth: "signin",
  login: "signin",
};
const riskWord = (w) =>
  str(w)
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, " ");
/** { risk: the first panel class among the item's risk word(s) or null, risks: all of them, unknown: other non-empty words }. */
export function riskOf(raw) {
  const words = (Array.isArray(raw) ? raw : [raw]).map(riskWord).filter(Boolean);
  const classes = words.map((w) => RISK_ALIAS[w]).filter(Boolean);
  return {
    risk: classes[0] ?? null,
    risks: classes,
    unknown: words.filter((w) => !Object.hasOwn(RISK_ALIAS, w)),
  };
}
/** A ranked item whose brief must carry a variation map: a panel risk class, or a screen item. */
export function needsVariationMap(item) {
  if (riskOf(item?.risk).risk) return true;
  if (item?.screen === true || /^screen$/i.test(str(item?.kind))) return true;
  return (Array.isArray(item?.risk) ? item.risk : [item?.risk]).some(
    (w) => riskWord(w) === "screen",
  );
}

/** The text of every brief file the prompt names (`...briefs/<name>.md`, not _common.md), tried against each base dir. */
export const namedBriefText = (p, bases) =>
  namedBriefs(p, bases)
    .map((b) => "\n" + b.text)
    .join("");
/** [{ name, text }] for every named brief file that could be read. */
export function namedBriefs(p, bases) {
  const text = briefOf(p);
  const out = [];
  for (const m of text.match(BRIEF_PATH) ?? []) {
    if (/_common\.md$/i.test(m)) continue;
    for (const b of bases) {
      try {
        const file = isAbsolute(m) ? m : resolve(b, m);
        out.push({ name: m, text: readFileSync(file, "utf8").slice(0, 400_000) });
        break;
      } catch {
        /* try the next base */
      }
    }
  }
  return out;
}
const isFile = (p) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

// Decision records written before this date are grandfathered (no seat check).
const SEAT_CUTOFF_MS = Date.parse("2026-12-15T00:00:00Z");

/** { problem, note } for one ranked item: a risky item needs a decision path to an existing file. */
export function panelCheck(item, home) {
  const { risk, risks, unknown } = riskOf(item?.risk);
  if (!risk)
    return unknown.length
      ? {
          note: `${item.id} risk "${unknown.join(", ")}" is not a panel class (money, db, tenancy, signin)`,
        }
      : {};
  const run = `run /architect-panel ${item.id}`;
  const rel = str(item.decision).trim();
  if (!rel)
    return {
      problem: `${item.id} has risk class ${risk} and no architect-panel decision record: ${run}`,
    };
  if (!isFile(isAbsolute(rel) ? rel : join(home, rel)))
    return { problem: `${item.id} decision record ${rel} not found: ${run}` };
  const seatClass = risks.find((r) => r === "money" || r === "db");
  const file = isAbsolute(rel) ? rel : join(home, rel);
  if (seatClass && statSync(file).mtimeMs >= SEAT_CUTOFF_MS) {
    const dir = dirname(file);
    const count = (d, re) => {
      try {
        return readdirSync(d, { withFileTypes: true }).filter((e) => e.isFile() && re.test(e.name))
          .length;
      } catch {
        return 0;
      }
    };
    const full = readFileSync(file, "utf8")
      .split(/\r?\n/, 5)
      .some((l) => /^\W*tier:\s*Full\b/i.test(l));
    const seats = count(dir, /^seat-/i) + count(join(dir, "seats"), /./);
    if (!full && seats < 5)
      return {
        problem: `${item.id} is ${seatClass}: decision folder ${dir} has ${seats} of 5 seat-* files (or a seats/ folder, or "tier: Full" in the first 5 lines; a Lens or lead-only ruling is not a full panel run): ${run}`,
      };
  }
  return {};
}
const names = (id, text) => new RegExp(`(^|[^\\w-])${esc(id)}($|[^\\w-])`, "i").test(text);
const namedIn = (ids, text) => ids.find((id) => names(id, text));

/** The seats.json machine a start lands on, or null when the name is unknown. */
export function machineOf(p, seats) {
  const i = p.tool_input ?? {};
  const raw = (str(i.host) || str(i.target)).trim();
  if (!raw || /^(local|this)$/i.test(raw)) return seats.machine;
  const mapped = seats.hosts?.[raw];
  if (typeof mapped === "string" && mapped) return mapped;
  return seats.caps && Object.hasOwn(seats.caps, raw) ? raw : null;
}

const norm = (id) =>
  str(id)
    .toLowerCase()
    .replace(/^([wb])-/, "$1");
/**
 * W-2075: items the brief names that are not ranked but the board (ops/last-snapshot.json) says may start: a P0/P1 bug,
 * or a child of a ranked item. Risk words come from the board item's tags and area, so a risky one still needs its
 * decision path. An unreadable board gives [] (today's behaviour).
 */
export function boardEligible(home, brief, ranked) {
  const snap = readJson(join(home, "ops", "last-snapshot.json"));
  const board = snap?.items;
  // A snapshot older than 24 h is not trusted: today's behaviour.
  if (!Array.isArray(board) || !(Date.now() - Date.parse(snap.generatedAt) < 24 * 3600_000))
    return [];
  const rankedKeys = new Set(ranked.map((x) => norm(x.id)));
  return board
    .filter((b) => b && typeof b.id === "string" && names(b.id, brief))
    .filter((b) => !["live", "verified", "parked", "dropped"].includes(b.status))
    .filter(
      (b) =>
        (b.type === "bug" && (b.priority === "P0" || b.priority === "P1")) ||
        rankedKeys.has(norm(b.parent)),
    )
    .map((b) => ({
      id: b.id,
      risk: [...(Array.isArray(b.tags) ? b.tags : []), str(b.area).split(":").pop()].filter(
        (w) => riskOf(w).risk,
      ),
    }));
}

const wordRe = (id) => `(^|[^A-Za-z0-9-])${esc(id)}($|[^A-Za-z0-9-])`;
/** The newest origin/master commit whose SUBJECT names `id` ("<sha> <subject>"), or null (none, or no git here). Squash subjects carry the PR title and number. */
export function shippedOn(root, id) {
  try {
    const out = execFileSync(
      "git",
      ["-C", root, "log", "origin/master", "-i", "-E", `--grep=${wordRe(id)}`, "--format=%h %s"],
      { encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] },
    );
    const re = new RegExp(wordRe(id), "i");
    // --grep also reads bodies; only the subject (a squash title) counts.
    return (
      out
        .split(/\r?\n/)
        .find((l) => re.test(l.slice(l.indexOf(" ") + 1)))
        ?.trim() ?? null
    );
  } catch {
    return null;
  }
}
const FOLLOW_UP = /follow-up-of:\s*#\d+/i;

/** Why a required section fails, per source ("prompt" or a named brief file), with the line number. */
function sectionProblem(label, sources, re, tail) {
  if (sources.some((x) => hasSection(x.text, re))) return null;
  const why = sources
    .map((x) => [x.name, sectionIssue(x.text, re)])
    .filter(([, w]) => w && w !== "no heading")
    .map(([n, w]) => `${n} ${w}`);
  return `${label}${why.length ? ` (${why.join("; ")})` : ""}${tail}`;
}

export function problems(p, home, bases = [], shipped = (id) => null) {
  const out = [];
  const notes = [];
  const seats = readJson(join(home, "seats.json"));
  if (!seats) notes.push("no seats.json, seat cap not checked");
  else {
    const machine = machineOf(p, seats);
    if (!machine) {
      const raw = str(p.tool_input?.host) || str(p.tool_input?.target);
      notes.push(`unknown machine ${raw}: not counted, add it to seats.json hosts`);
    } else {
      const cap = seats.caps?.[machine];
      const list = Array.isArray(seats.seats) ? seats.seats : [];
      const used = list.filter((s) => (s?.machine || seats.machine) === machine).length;
      if (Number.isFinite(cap) && used >= cap)
        out.push(`${used} builders already hold seats on ${machine}, cap is ${cap}`);
    }
  }
  const items = rankedItems(home);
  const brief = briefOf(p);
  let named = items.filter((x) => names(x.id, brief));
  if (!named.length) named = boardEligible(home, brief, items);
  if (!items.length) notes.push("no ranked.json, item id not checked");
  else if (!named.length) out.push("the brief names no item id from the ranked list");
  for (const item of named) {
    const { problem, note } = panelCheck(item, home);
    if (problem) out.push(problem);
    if (note) notes.push(note);
  }
  const sources = [{ name: "prompt", text: brief }, ...namedBriefs(p, bases)];
  const s0 = sectionProblem(
    "the brief has no `## Step 0 (KNOW)` section with content",
    sources,
    STEP0,
    " (2 or more real lines of graph radius output and code-map rows, no <placeholder> or TODO)",
  );
  if (s0) out.push(s0);
  const mapItem = named.find(needsVariationMap);
  const vm =
    mapItem &&
    sectionProblem(
      `${mapItem.id} is a risky or screen item and the brief has no \`## Variation map\` with content`,
      sources,
      VARMAP,
      " (entry points x roles x undo/repeat/twice x phone width x old data)",
    );
  if (vm) out.push(vm);
  if (!FOLLOW_UP.test(sources.map((x) => x.text).join("\n")))
    for (const item of named) {
      const hit = shipped(item.id);
      if (hit)
        out.push(
          `${item.id} already shipped (${hit}): add "follow-up-of: #N" to the brief if this is a follow-up, else the item is done`,
        );
    }
  return { out, notes };
}

const note = (text) =>
  JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: `${ID}: ${text}.` },
  });

export function run(p, ctx) {
  const kind = classify(p);
  if (kind === "skip" || kind === "reviewer" || !isLead(ctx.cwd, ctx.env)) return "";
  if (kind === "none") {
    const item = namedIn(rankedIds(ctx.home), briefOf(p));
    return item
      ? note(`names ${item} but has no \`role: builder\` / \`role: reviewer\` line: not counted`)
      : "";
  }
  const { out, notes } = problems(
    p,
    ctx.home,
    [ctx.cwd, ctx.root].filter(Boolean),
    ctx.shipped ?? ((id) => shippedOn(ctx.root, id)),
  );
  const age = seatsAgeLine(ctx.home, ctx.now);
  if (age) notes.push(age);
  if (out.length)
    return verdict({
      id: ID,
      what: `builder start refused: ${out.join("; ")}${notes.length ? ` (${notes.join("; ")})` : ""}`,
      why: "The owner caps builders per machine and orders work from the ranked list; risky items build only from a panel decision; every builder brief carries Step 0 (KNOW) and, for risky or screen items, a Variation map.",
      home: ctx.home,
      now: ctx.now,
      root: ctx.root,
    });
  return notes.length ? note(notes.join("; ")) : "";
}

/** Dry run: `start-gate.mjs --check <brief file>` prints PASS or FAIL with reasons, starts nothing. Returns the exit code. */
export function check(file, home = localHome(), root = REPO_ROOT, write = console.log) {
  const text = readFileSync(file, "utf8");
  const p = { tool_name: "Agent", tool_input: { prompt: text, subagent_type: "builder" } };
  const { out, notes } = problems(p, home, [process.cwd(), root], (id) => shippedOn(root, id));
  write(out.length ? `FAIL ${file}\n- ${out.join("\n- ")}` : `PASS ${file}`);
  for (const n of notes) write(`note: ${n}`);
  return out.length ? 1 : 0;
}

if (isEntry(import.meta.url)) {
  const at = process.argv.indexOf("--check");
  if (at > 0) process.exitCode = check(process.argv[at + 1]);
  else {
    recordFireOnExit("start-gate");
    main("start-gate", run);
  }
}
