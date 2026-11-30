#!/usr/bin/env node
/**
 * M11 count only. Stop hook: count lines of the closing assistant message that ask the owner a question in prose
 * (a line ending in "?" outside code fences) and append {ts, session, count} to <home>/question-count.jsonl.
 * Never blocks, never prints, never stores the message text. The Stop payload carries last_assistant_message in
 * current Claude Code; older ones only transcript_path, whose last assistant text block is read as a fallback.
 * Lead sessions only (a builder's questions go to the lead, not the owner).
 */
import { closeSync, fstatSync, openSync, readSync } from "node:fs";
import { appendJsonl, isEntry, isLead, join, main } from "./lib/rf.mjs";

export function countQuestions(text) {
  let fenced = false;
  let n = 0;
  for (const raw of String(text).split("\n")) {
    const l = raw.trim();
    if (l.startsWith("```")) fenced = !fenced;
    else if (
      !fenced &&
      /\?\s*[)"*_]*$/.test(l) &&
      !l.startsWith(">") &&
      !/https?:\/\/\S*\?\S*$/.test(l)
    )
      n++;
  }
  return n;
}

export function lastAssistantText(p) {
  if (typeof p.last_assistant_message === "string") return p.last_assistant_message;
  if (typeof p.transcript_path !== "string") return null;
  try {
    // Read only the last 256 KB so a long transcript stays inside the time budget.
    const fd = openSync(p.transcript_path, "r");
    const size = fstatSync(fd).size;
    const len = Math.min(size, 256 * 1024);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    closeSync(fd);
    const rows = buf.toString("utf8").trim().split("\n").slice(-60).reverse();
    for (const r of rows) {
      let m;
      try {
        m = JSON.parse(r);
      } catch {
        continue; // first row may be cut by the tail read
      }
      if (m.type !== "assistant") continue;
      const c = m.message?.content;
      const t = Array.isArray(c)
        ? c
            .filter((b) => b.type === "text")
            .map((b) => b.text)
            .join("\n")
        : String(c ?? "");
      if (t.trim()) return t;
    }
  } catch {
    /* unreadable transcript: skip */
  }
  return null;
}

export function run(p, ctx) {
  if (!isLead(ctx.cwd, ctx.env)) return "";
  const text = lastAssistantText(p);
  if (text == null) return "";
  appendJsonl(join(ctx.home, "question-count.jsonl"), {
    ts: new Date(ctx.now).toISOString(),
    session: p.session_id ?? null,
    count: countQuestions(text),
  });
  return "";
}

if (isEntry(import.meta.url)) main("question-count", run);
