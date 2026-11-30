// Shared helpers for the fleet routine hooks (infra-l3). Not a hook itself.
// Everything here is local and offline: files under the user's home .routeflow/ (never in the repo) plus the
// committed .claude/routines/*.json. Every hook wraps its body in main() so an internal error exits 0.
import {
  appendFileSync,
  closeSync,
  existsSync,
  fstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const HOUR = 3600_000;

export const localHome = (env = process.env) => env.RF_LOCAL_HOME || join(homedir(), ".routeflow");

/** A leading byte-order mark (PowerShell writes one) is not JSON. */
export const stripBom = (t) => String(t).replace(/^\uFEFF/, "");

export function readJson(file, fallback = null) {
  try {
    return JSON.parse(stripBom(readFileSync(file, "utf8")));
  } catch {
    return fallback;
  }
}

/** The last `bytes` of a file as text (whole file when smaller), so a long log stays inside the time budget. */
export function tailText(file, bytes = 256 * 1024) {
  const fd = openSync(file, "r");
  try {
    const size = fstatSync(fd).size;
    const len = Math.min(size, bytes);
    const buf = Buffer.alloc(len);
    readSync(fd, buf, 0, len, size - len);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** Rows of a JSONL file from its last 256 KB; a row cut by the tail read (or any bad row) is skipped. */
export function readJsonl(file, bytes = 256 * 1024) {
  try {
    return stripBom(tailText(file, bytes))
      .split("\n")
      .filter(Boolean)
      .flatMap((l) => {
        try {
          return [JSON.parse(l)];
        } catch {
          return [];
        }
      });
  } catch {
    return [];
  }
}

export function appendJsonl(file, row) {
  mkdirSync(dirname(file), { recursive: true });
  appendFileSync(file, JSON.stringify(row) + "\n");
}

/** Lead session: RF_LANE=lead, else (no RF_LANE) a cwd that is a main checkout (.git is a directory, not a worktree file). */
export function isLead(cwd, env = process.env) {
  if (env.RF_LANE) return env.RF_LANE === "lead";
  try {
    return statSync(join(cwd || process.cwd(), ".git")).isDirectory();
  } catch {
    return false;
  }
}

/** Mode of a hook from .claude/routines/modes.json: "enforce" | "warn" | "off". Unknown or unreadable = warn. */
export function modeOf(id, root = REPO_ROOT) {
  const m = readJson(join(root, ".claude", "routines", "modes.json"), {})?.[id];
  return m === "enforce" || m === "off" ? m : "warn";
}

/**
 * Override: one object in <home>/overrides.json {"<hook id>": {"reason": "...", "created": ms, "expires": ms}}.
 * Valid only with a reason, and an expiry at most one hour after its creation. Every use is appended to
 * <home>/override-log.jsonl.
 */
export function overrideFor(id, home, now) {
  const o = readJson(join(home, "overrides.json"), {})?.[id];
  if (!o || typeof o.reason !== "string" || !o.reason.trim()) return null;
  if (!(o.expires > now) || !(o.created <= now) || o.expires - o.created > HOUR) return null;
  appendJsonl(join(home, "override-log.jsonl"), {
    ts: new Date(now).toISOString(),
    hook: id,
    reason: o.reason,
  });
  return o;
}

export const WAY_THROUGH = (id, home) =>
  `Way through (logged, one hour at most): write ${join(home, "overrides.json")} with {"${id}": {"reason": "<why>", "created": <ms now>, "expires": <ms, at most +3600000>}}.`;

/**
 * A refusing hook's verdict. mode off -> nothing. override -> nothing (logged). warn -> additionalContext naming what
 * would be refused. enforce -> permissionDecision deny with the reason. Never silent when it fires.
 */
export function verdict({ id, what, why, home, now, root = REPO_ROOT, event = "PreToolUse" }) {
  const mode = modeOf(id, root);
  if (mode === "off") return "";
  if (overrideFor(id, home, now)) return "";
  const text = `${id} (${mode}): ${what}. ${why} ${WAY_THROUGH(id, home)}`;
  if (mode === "enforce")
    return JSON.stringify({
      hookSpecificOutput: {
        hookEventName: event,
        permissionDecision: "deny",
        permissionDecisionReason: text,
      },
    });
  return JSON.stringify({
    hookSpecificOutput: {
      hookEventName: event,
      additionalContext: `WARN-ONLY, not blocked: ${text}`,
    },
  });
}

export const contextOut = (event, text) =>
  text
    ? JSON.stringify({ hookSpecificOutput: { hookEventName: event, additionalContext: text } })
    : "";

export function ageOf(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 90 ? `${m} min` : m < 2880 ? `${Math.round(m / 60)} h` : `${Math.round(m / 1440)} d`;
}

/** Entry point wrapper: parse stdin JSON, run fn(payload, ctx) -> stdout text; any error = exit 0 with one line on stderr. */
export function main(name, fn) {
  try {
    let raw = "";
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      /* no stdin */
    }
    raw = stripBom(raw);
    const payload = raw.trim() ? JSON.parse(raw) : {};
    const ctx = {
      home: localHome(),
      now: Date.now(),
      root: REPO_ROOT,
      env: process.env,
      cwd: payload.cwd || process.cwd(),
    };
    const out = fn(payload, ctx);
    if (out) process.stdout.write(out);
  } catch (e) {
    process.stderr.write(`${name}: skipped (${String(e?.message ?? e).slice(0, 120)})\n`);
  }
  process.exitCode = 0;
}

/** True when this module is the script node was started with (real paths, so a symlinked or short path matches). */
export function isEntry(url) {
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
  } catch {
    return false;
  }
}

/** Age line for the lead's seats.json: "" when fresh, a recount warning past 2 hours, "" when missing. */
export function seatsAgeLine(home, now) {
  try {
    const ms = now - statSync(join(home, "seats.json")).mtimeMs;
    return ms > 2 * HOUR
      ? `seats.json is ${Math.round(ms / HOUR)} h old: recount before trusting`
      : "";
  } catch {
    return "";
  }
}
export { existsSync, join };
