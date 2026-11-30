#!/usr/bin/env node
/**
 * M3 state reprint. SessionStart with source compact or resume, lead session: print the newest handoff card's state
 * lines, the open owner asks, the builder seat count (with the age of seats.json) and the last-24h count of owner
 * questions asked outside the box. Other SessionStart hooks print their own brief; this prints only what a context
 * reset loses.
 */
import { readdirSync, statSync } from "node:fs";
import {
  contextOut,
  isEntry,
  isLead,
  join,
  main,
  readJson,
  readJsonl,
  seatsAgeLine,
  tailText,
} from "./lib/rf.mjs";
import { renderOpen } from "./ask-record.mjs";

const dateOf = (f) => f.match(/^(\d{4}-\d{2}-\d{2})/)?.[1] ?? "";

/** Newest card: the date in its filename first, modification time second; next-lead prompt files are not cards. */
export function newestCard(dir) {
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md") && !/prompt/i.test(f))
    .map((f) => ({ f, d: dateOf(f), m: statSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => a.d.localeCompare(b.d) || a.m - b.m || a.f.localeCompare(b.f))
    .at(-1)?.f;
}

export function handoffState(root) {
  try {
    const dir = join(root, ".claude", "handoffs");
    const last = newestCard(dir);
    if (!last) return "";
    const lines = tailText(join(dir, last), 64 * 1024)
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
    const state = lines.filter((l) =>
      /^(\*\*|-\s*)?(state|status|now|next|in flight|open|blocked)\b/i.test(l),
    );
    // The last 4 state lines (newest last), up to 600 characters each; no state lines: the first 4 lines.
    const pick = state.length ? state.slice(-4) : lines.slice(0, 4);
    const cut = pick.map((l) => l.slice(0, 600));
    return `NEWEST HANDOFF CARD ${last}:\n${cut.join("\n")}`;
  } catch {
    return "";
  }
}

export function seatLine(home, now) {
  const s = readJson(join(home, "seats.json"));
  if (!s) return "SEATS: no seats.json in ~/.routeflow (start gate cannot count).";
  const machine = s.machine ?? "?";
  const used = (Array.isArray(s.seats) ? s.seats : []).filter(
    (x) => !x?.machine || x.machine === machine,
  ).length;
  const age = seatsAgeLine(home, now);
  return `SEATS: ${used} of ${s.caps?.[machine] ?? "?"} builders on ${machine}.${age ? ` ${age}.` : ""}`;
}

export function questionLine(home, now) {
  const rows = readJsonl(join(home, "question-count.jsonl")).filter(
    (r) => now - Date.parse(r.ts) < 24 * 3600_000,
  );
  if (!rows.length) return "";
  const n = rows.reduce((a, r) => a + (Number(r.count) || 0), 0);
  return `QUESTIONS OUTSIDE THE BOX, last 24 h: ${n} in ${rows.length} closing messages.`;
}

export function run(p, ctx) {
  if (p.hook_event_name !== "SessionStart" || !["compact", "resume"].includes(p.source)) return "";
  if (!isLead(ctx.cwd, ctx.env)) return "";
  const parts = [
    handoffState(ctx.root),
    renderOpen(ctx.home, ctx.now),
    seatLine(ctx.home, ctx.now),
    questionLine(ctx.home, ctx.now),
  ].filter(Boolean);
  return contextOut("SessionStart", `STATE AFTER ${p.source.toUpperCase()}:\n${parts.join("\n")}`);
}

if (isEntry(import.meta.url)) main("state-reprint", run);
