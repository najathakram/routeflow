#!/usr/bin/env node
/**
 * M1 owner-ask recorder. UserPromptSubmit in a lead session: append the message to <home>/asks.jsonl (machine-local,
 * append-only, never in the repo). SessionStart (startup/clear): print the open asks with their age. After compact or
 * resume state-reprint.mjs prints them, so this hook stays quiet there. Close an ask: node ask-record.mjs --close <id>.
 * Scheduled prompts and messages from other sessions (a leading lower-case tag such as <task-notification>, a
 * [SYSTEM NOTIFICATION ...] line, hook output, or a known cron title) are not owner asks. Only a message with a "?" or
 * of 3 words or more ("merge it now") is an ask. SessionStart shows at most the 15 newest open asks younger than 72 h (older rows stay
 * in the file).
 */
import { randomBytes } from "node:crypto";
import {
  appendJsonl,
  ageOf,
  contextOut,
  isEntry,
  isLead,
  join,
  main,
  readJsonl,
} from "./lib/rf.mjs";

// Tags are case-sensitive on purpose: harness tags are lower-case, so an owner message opening with <Note> is kept.
const NOT_OWNER_TAG = /^\s*<[a-z][a-z0-9-]*[ >/]/;
const NOT_OWNER =
  /^\s*(\[SYSTEM NOTIFICATION|UserPromptSubmit hook|IDLE SWEEP|OPS WATCH|\[scheduled|\[cron|Lead overnight sweep|Lean lead sweep|Lead usage check|USAGE CHECK \(lead|LEAD SWEEP \(owner away)/i;
export const SHOW_MAX = 15;
export const SHOW_AGE = 72 * 3600_000;
export const asksFile = (home) => join(home, "asks.jsonl");

export const isOwnerAsk = (text) =>
  !!text.trim() &&
  !NOT_OWNER_TAG.test(text) &&
  !NOT_OWNER.test(text) &&
  (text.includes("?") || text.trim().split(/\s+/).length >= 3);

export function openAsks(home) {
  const rows = readJsonl(asksFile(home));
  const closed = new Set(rows.filter((r) => r.type === "close").map((r) => r.id));
  return rows.filter((r) => r.type === "ask" && !closed.has(r.id));
}

export function renderOpen(home, now) {
  const open = openAsks(home).filter((a) => now - a.ts < SHOW_AGE);
  if (!open.length) return "";
  const lines = open
    .slice(-SHOW_MAX)
    .map(
      (a) =>
        `- ${a.id} (${ageOf(now - a.ts)} old): ${String(a.text).replace(/\s+/g, " ").slice(0, 160)}`,
    );
  return `OPEN OWNER ASKS (${open.length} under 72 h, machine-local ${asksFile("~/.routeflow")}); close with: node .claude/hooks/ask-record.mjs --close <id>\n${lines.join("\n")}`;
}

export function run(p, ctx) {
  if (!isLead(ctx.cwd, ctx.env)) return "";
  const ev = p.hook_event_name;
  if (ev === "UserPromptSubmit") {
    const text = typeof p.prompt === "string" ? p.prompt : "";
    if (!isOwnerAsk(text)) return "";
    appendJsonl(asksFile(ctx.home), {
      type: "ask",
      id: `a${ctx.now.toString(36)}${randomBytes(2).toString("hex")}`,
      ts: ctx.now,
      session: p.session_id ?? null,
      text: text.slice(0, 2000),
    });
    return "";
  }
  if (ev === "SessionStart" && p.source !== "compact" && p.source !== "resume")
    return contextOut("SessionStart", renderOpen(ctx.home, ctx.now));
  return "";
}

if (isEntry(import.meta.url)) {
  const i = process.argv.indexOf("--close");
  if (i > 0 && process.argv[i + 1]) {
    try {
      const { localHome } = await import("./lib/rf.mjs");
      appendJsonl(asksFile(localHome()), {
        type: "close",
        id: process.argv[i + 1],
        ts: Date.now(),
      });
      console.log(`closed ${process.argv[i + 1]}`);
    } catch (e) {
      console.error(`ask-record: ${e.message}`);
    }
  } else main("ask-record", run);
}
