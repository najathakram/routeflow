// Pure helpers for the compact lane start: who is this session (lead or a builder/reviewer lane) and what a
// builder/reviewer sees of the ops brief. Fail open everywhere: an unknown role is the lead's full output.
export const LEAN_ROLES = ["builder", "reviewer", "infra"];
// Session-title prefixes the fleet names its lanes by: bk-12-14, pc-6, rv-2, builder-..., reviewer-..., plan-w1475.
const TITLE_PREFIX = /^(?:bk|pc|rv|rev|builder|reviewer|infra|plan)\b[-\s_]?/i;

/** "builder" | "reviewer" | "infra" | "lead" | "unknown". RF_ROLE wins, then RF_LANE, then the session title. */
export function laneRole(env = {}) {
  const explicit = String(env.RF_ROLE ?? "")
    .trim()
    .toLowerCase();
  if (LEAN_ROLES.includes(explicit) || explicit === "lead") return explicit;
  const lane = String(env.RF_LANE ?? "").trim();
  if (/^lead\b/i.test(lane)) return "lead";
  const title = String(env.CLAUDE_SESSION_TITLE ?? "").trim();
  if (/^(?:routeflow\s+)?lead\b/i.test(title)) return "lead";
  const m = (lane || title).match(TITLE_PREFIX);
  if (!m) return "unknown";
  const w = m[0].toLowerCase();
  if (w.startsWith("rv") || w.startsWith("rev") || w.startsWith("pc") || w.startsWith("plan"))
    return "reviewer";
  if (w.startsWith("infra")) return "infra";
  return "builder";
}

export const isLeanRole = (env) => LEAN_ROLES.includes(laneRole(env));

/**
 * Cuts the ops brief for a builder or reviewer to "Hurting now" (top `top` items) and "Your queue", dropping the
 * inbox comment dump, the comment count line and every other section. Text in, text out; unrecognised input is kept.
 */
export function leanBrief(text, { top = 3 } = {}) {
  const out = [];
  let keep = null; // null = not in a section, else {limit, n}
  for (const line of String(text ?? "").split("\n")) {
    if (/^- \[board data/.test(line) || /new comments? for you/i.test(line)) continue;
    if (/^Hurting now/i.test(line)) {
      keep = { limit: top, n: 0 };
      out.push(line.replace(/\(showing \d+ of (\d+)\)/, `(showing ${top} of $1)`));
      continue;
    }
    if (/^Your queue/i.test(line)) {
      keep = { limit: Infinity, n: 0 };
      out.push(line);
      continue;
    }
    if (/^[A-Z][^-].*:\s*$|^[A-Z][A-Za-z ]+ \(showing/.test(line) && !/^\s/.test(line)) {
      keep = null;
      continue;
    }
    if (keep && /^\s*-/.test(line)) {
      if (keep.n < keep.limit) out.push(line);
      keep.n++;
    }
  }
  return out.join("\n");
}
