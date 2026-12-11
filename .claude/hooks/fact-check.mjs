#!/usr/bin/env node
/**
 * PreToolUse (matcher: SendMessage|mcp__ccd_session_mgmt__send_message) adapter for the R0 fact-check
 * (scripts/fact-check.mjs). Before a message goes out it verifies every PR number, sha, branch, HH:MMZ stamp and
 * "gate-complete/ready" claim in it against gh, git and the clock.
 *
 * DENY / WARN SPLIT (W-1955, owner OK 2026-12-11): a PR-bound sha mismatch ("#N is at <sha>" while #N's head is another
 * sha) and a PR-state mismatch (a "#N ready / gate-complete / CI green" claim while its CI is not green) are DENIED
 * (permissionDecision "deny", the reason names each bad token and its truth). Every other check (PR exists, bare sha,
 * branch, HH:MMZ stamp) stays WARN: additionalContext only, never a permissionDecision. A message that carries
 * `# factcheck:allow <reason>` (a non-empty reason) downgrades the denial to a warning, and the log row says "allowed".
 *
 * Every checked send appends one row to <main checkout>/local-assets/fact-check/log.jsonl
 * {ts, sessionId, tool, to, ms, tokens, hits, unverified, mode, decision}: the flip review reads hit rates, false
 * positives and latency (p95) from it.
 *
 * FACT_CHECK_LOG_DIR overrides the log directory (the spec points it at a temp dir).
 *
 * Fail-open: empty message, no tokens, any exception -> exit 0, print nothing.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CORE = pathToFileURL(path.join(HERE, "..", "..", "scripts", "fact-check.mjs")).href;

/**
 * Pure apart from deps: { core, sources(text) -> sources, append(row), now() -> ms, startedAt? }. Returns hook stdout
 * or "". `ms` runs from startedAt (the process start in main) so the log shows what the sender waited.
 */
/** A hit that denies: a sha bound to a PR that is not at it, or a ready claim whose CI is not green. */
export const isDenyHit = (h) =>
  h.kind === "ready" || (h.kind === "sha" && /^#\d+ is at /.test(h.claim));
const ALLOW_RE = /#\s*factcheck:allow\s+\S/i;

export function runHook(payload, deps) {
  const message = payload?.tool_input?.message;
  if (typeof message !== "string" || !message.trim()) return "";
  const t = deps.core.extractTokens(message);
  const count = t.prs.length + t.shas.length + t.branches.length + t.stamps.length + t.ready.length;
  if (!count) return "";
  const started = deps.startedAt ?? deps.now();
  const result = deps.core.checkFacts(message, deps.sources(message));
  const mode = deps.core.FACT_CHECK_MODE;
  const hard = result.hits.filter(isDenyHit);
  const allowed = ALLOW_RE.test(message);
  const denied = hard.length > 0 && !allowed;
  deps.append({
    ts: new Date(started).toISOString(),
    sessionId: payload.session_id ?? null,
    tool: payload.tool_name ?? null,
    to: payload.tool_input.to ?? payload.tool_input.session_id ?? null,
    ms: deps.now() - started,
    tokens: count,
    hits: result.hits,
    unverified: result.unverified.length,
    mode,
    decision: !result.hits.length
      ? "clean"
      : denied
        ? "denied"
        : allowed && hard.length
          ? "allowed"
          : "warned",
  });
  if (!result.hits.length) return "";
  if (denied) {
    const reason =
      `FACT-CHECK (deny): this message to a lane states ${hard.length} PR sha or PR state fact(s) that do not match their source right now. ` +
      `Not sent. Fix the message (or add \`# factcheck:allow <reason>\` if the claim is deliberate):\n${deps.core.formatReport(result)}`;
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    });
  }
  const context =
    `FACT-CHECK (${mode}): this message states ${result.hits.length} fact(s) that do not match their source right now. ` +
    `Send a correction:\n${deps.core.formatReport(result)}`;
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: context },
  });
}

async function main() {
  const startedAt = Date.now();
  try {
    const payload = JSON.parse(readFileSync(0, "utf8") || "{}");
    const core = await import(CORE);
    const root = core.mainCheckoutRoot(payload.cwd || process.cwd());
    const logDir = process.env.FACT_CHECK_LOG_DIR || path.join(root, "local-assets", "fact-check");
    const out = runHook(payload, {
      core,
      sources: (text) => core.liveSources(text, root),
      now: () => Date.now(),
      startedAt,
      append: (row) => {
        mkdirSync(logDir, { recursive: true });
        appendFileSync(path.join(logDir, "log.jsonl"), JSON.stringify(row) + "\n");
      },
    });
    if (out) process.stdout.write(out);
  } catch {
    /* fail open: a checker fault must never stop a send */
  }
  process.exitCode = 0; // not process.exit: let stdout drain
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
