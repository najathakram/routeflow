#!/usr/bin/env node
/**
 * M16 double-assignment guard. PreToolUse on SendMessage / mcp__ccd_session_mgmt__send_message, lead session. A send is
 * an assignment ONLY through a line that starts with "ASSIGN:" or "TAKE:" followed by an item id (case-insensitive);
 * nothing else is read or recorded. When such an item was assigned to a DIFFERENT session within the last 2 hours,
 * warn (deny in enforce mode). Keeps <home>/assignments.jsonl {ts, to, item}; message text is never stored.
 * Item ids: bk-12, bk-12-14, W-1437, B1520, SA-1332.
 */
import { appendJsonl, isEntry, isLead, join, main, readJsonl, verdict } from "./lib/rf.mjs";
import { recordFireOnExit } from "../../scripts/lib/hook-fired.mjs";

export const ID = "assign-guard";
export const WINDOW = 2 * 3600_000;
const ITEM = /\b(?:bk-\d+(?:-\d+)?|[WB]-?\d{2,5}|SA-\d+)\b/gi;
const ASSIGN_LINE = /^\s*(?:ASSIGN|TAKE):\s*(.*)$/gim;

const norm = (x) => x.toLowerCase().replace(/^([wb])(\d)/, "$1-$2");
export const itemsIn = (t) => [...new Set((String(t).match(ITEM) ?? []).map(norm))];

/** Item ids named on ASSIGN:/TAKE: lines only. */
export function assignedItems(msg) {
  const out = new Set();
  for (const m of String(msg).matchAll(ASSIGN_LINE)) for (const id of itemsIn(m[1])) out.add(id);
  return [...out];
}

export function run(p, ctx) {
  const msg = p.tool_input?.message;
  const to = p.tool_input?.to ?? p.tool_input?.session_id;
  if (typeof msg !== "string" || !to || !isLead(ctx.cwd, ctx.env)) return "";
  const items = assignedItems(msg);
  if (!items.length) return "";
  const file = join(ctx.home, "assignments.jsonl");
  const recent = readJsonl(file).filter((r) => ctx.now - r.ts < WINDOW);
  const clash = items.filter((i) => recent.some((r) => r.item === i && r.to !== to));
  const record = () => items.forEach((item) => appendJsonl(file, { ts: ctx.now, to, item }));
  if (!clash.length) return (record(), "");
  const who = clash
    .map((i) => `${i} -> ${recent.find((r) => r.item === i && r.to !== to).to}`)
    .join(", ");
  const out = verdict({
    id: ID,
    what: `item already assigned to another session in the last 2 hours (${who})`,
    why: "One task is held by one session; reassign explicitly or pick another item.",
    home: ctx.home,
    now: ctx.now,
    root: ctx.root,
  });
  // A denied send (enforce mode) assigned nothing, so it is not recorded.
  if (!out.includes('"permissionDecision":"deny"')) record();
  return out;
}

if (isEntry(import.meta.url)) {
  recordFireOnExit("assign-guard");
  main("assign-guard", run);
}
