#!/usr/bin/env node
/**
 * Start gate (J4). PreToolUse on Agent / Task and mcp__ccd_session__start_session, lead session only.
 * Every builder start carries `role: builder` in the first 3 lines of its brief; every reviewer start carries
 * `role: reviewer`. The role is read ONLY from such a line (a whole line, any case) within the first 3 non-empty lines
 * of the prompt, brief or message; a role line deeper in the body is ignored. With no role line, Agent/Task
 * subagent_type "builder" is a builder and "feature-reviewer" / "qa-engineer" a reviewer. No name or title guessing.
 * Only a builder is counted: refused (warn mode: warned) beyond the seat cap for its machine, when its brief names
 * no item id from the ranked list, or when the named item has a risk class (money, db, tenancy, signin) and no
 * `decision` path to an existing architect-panel decision.md (absolute, or relative to <home>): "run /architect-panel
 * <id>". A start with no role that names a ranked item gets a one-line note, never a deny.
 * Machine: tool_input host/target; absent, "local" or "this" = seats.machine; other names map through seats.hosts or
 * must be a caps key, else a note and not counted. Local files the lead writes under <home>/:
 *   seats.json  {"machine":"pc","caps":{"pc":4,"laptop":2},"hosts":{"win-laptop":"laptop"},
 *                "seats":[{"session":"..","item":"bk-01","machine":"pc"}]}
 *   ranked.json {"items":["bk-01","W-1437",...]} or {"items":[{"id":"bk-01","risk":"money","decision":"<path>"}]}
 * A missing or unreadable file never refuses; it prints one note.
 */
import { existsSync } from "node:fs";
import { isAbsolute } from "node:path";
import { isEntry, isLead, join, main, readJson, seatsAgeLine, verdict } from "./lib/rf.mjs";

export const ID = "start-gate";
const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const str = (x) => (typeof x === "string" ? x : "");
const ROLE_LINE = /^role:\s*(builder|reviewer)$/i;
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
      typeof x === "string" ? { id: x } : { id: x?.id, risk: x?.risk, decision: x?.decision },
    )
    .filter((x) => typeof x.id === "string" && x.id);
export const rankedIds = (home) => rankedItems(home).map((x) => x.id);

/** money | db | tenancy | signin for a risk word that needs an architect-panel ruling, else null. */
const RISK_ALIAS = {
  money: "money",
  db: "db",
  database: "db",
  tenancy: "tenancy",
  signin: "signin",
  "sign-in": "signin",
};
export const riskClass = (risk) => RISK_ALIAS[str(risk).trim().toLowerCase()] ?? null;

/** The panel problem for a ranked item, or null: a risky item needs a decision path whose file exists. */
export function panelProblem(item, home) {
  const risk = item && riskClass(item.risk);
  if (!risk) return null;
  const run = `run /architect-panel ${item.id}`;
  const rel = str(item.decision).trim();
  if (!rel)
    return `${item.id} has risk class ${risk} and no architect-panel decision record: ${run}`;
  if (!existsSync(isAbsolute(rel) ? rel : join(home, rel)))
    return `${item.id} decision record ${rel} not found: ${run}`;
  return null;
}
const namedIn = (ids, text) =>
  ids.find((id) => new RegExp(`(^|[^\\w-])${esc(id)}($|[^\\w-])`, "i").test(text));

/** The seats.json machine a start lands on, or null when the name is unknown. */
export function machineOf(p, seats) {
  const i = p.tool_input ?? {};
  const raw = (str(i.host) || str(i.target)).trim();
  if (!raw || /^(local|this)$/i.test(raw)) return seats.machine;
  const mapped = seats.hosts?.[raw];
  if (typeof mapped === "string" && mapped) return mapped;
  return seats.caps && Object.hasOwn(seats.caps, raw) ? raw : null;
}

export function problems(p, home) {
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
  const named = namedIn(
    items.map((x) => x.id),
    briefOf(p),
  );
  if (!items.length) notes.push("no ranked.json, item id not checked");
  else if (!named) out.push("the brief names no item id from the ranked list");
  else {
    const panel = panelProblem(
      items.find((x) => x.id === named),
      home,
    );
    if (panel) out.push(panel);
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
  const { out, notes } = problems(p, ctx.home);
  const age = seatsAgeLine(ctx.home, ctx.now);
  if (age) notes.push(age);
  if (out.length)
    return verdict({
      id: ID,
      what: `builder start refused: ${out.join("; ")}${notes.length ? ` (${notes.join("; ")})` : ""}`,
      why: "The owner caps builders per machine and orders work from the ranked list; risky items build only from a panel decision.",
      home: ctx.home,
      now: ctx.now,
      root: ctx.root,
    });
  return notes.length ? note(notes.join("; ")) : "";
}

if (isEntry(import.meta.url)) main("start-gate", run);
