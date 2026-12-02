// LT-4 token diet (spec 7270787825 rows 11-12): one brief generator, the 12-line hand-back, the CI failure digest
// and the start-load meter. Pure functions apart from the file reads named on each one; no network, no git.
//
//   buildBrief      T3: the shared block first, byte for byte, then the role, then the item, then map pointers.
//                   Agents 2..N of a fan-out share the same first bytes, so the prompt cache holds them.
//   mapPointers     T9: the code-map lines that name the files the item touches, at most 2 KB.
//   checkHandback   T4: a report back is at most 12 lines and 1,500 characters, with every field and test counts.
//   digestFailedLog T8: a failed CI log cut to its failure lines, at most 2 KB, so no model reads a raw log.
//   startLoad       T2: the bytes of standing rules a session loads at start, one line for the SessionStart hook.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isHandMapPath } from "../lib/bookkeeping-trailer.mjs";

const KB = 1024;
export const POINTERS_MAX_BYTES = 2 * KB;
export const DIGEST_MAX_BYTES = 2 * KB;
export const HANDBACK_MAX_LINES = 12;
export const HANDBACK_MAX_CHARS = 1500;
export const HANDBACK_FIELDS = ["Verdict", "Sha", "Files", "Tests", "Risks", "Next"];

const bytes = (s) => Buffer.byteLength(s, "utf8");

/** T3. The shared block is copied unchanged: never trimmed, dated or templated, or the cache misses. */
export function buildBrief({ shared, role, item, pointers = [] }) {
  if (typeof shared !== "string" || !shared.trim())
    throw new Error("brief: the shared block is empty");
  if (typeof role !== "string" || !role.trim()) throw new Error("brief: the role is empty");
  if (typeof item !== "string" || !item.trim()) throw new Error("brief: the item is empty");
  const sep = shared.endsWith("\n") ? "\n" : "\n\n";
  let text = `${shared}${sep}## Role\n${role.trim()}\n\n## Item\n${item.trim()}\n`;
  if (pointers.length) text += `\n## Where to look (code map)\n${pointers.join("\n")}\n`;
  return { text, bytes: bytes(text), sharedBytes: bytes(shared) };
}

function listMapFiles(dir) {
  const out = [];
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const n of names.sort()) {
    const p = join(dir, n);
    let st;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) out.push(...listMapFiles(p));
    else if (n.endsWith(".md") && !/^(CHANGELOG|INDEX)/.test(n)) out.push(p);
  }
  return out;
}

/**
 * T9. Lines of the hand-written `.claude/code-map/**.md` (not INDEX or CHANGELOG, not the fleet job's
 * generated/**, which names every file and would fill the cap first) that name one of `paths`, each
 * prefixed with its file.
 */
export function mapPointers(repoDir, paths, cap = POINTERS_MAX_BYTES) {
  const files = listMapFiles(join(repoDir, ".claude", "code-map")).filter((f) =>
    isHandMapPath(relative(repoDir, f)),
  );
  const wanted = (paths ?? []).filter(Boolean);
  const lines = [];
  let used = 0;
  let truncated = false;
  for (const f of files) {
    let text;
    try {
      text = readFileSync(f, "utf8");
    } catch {
      continue;
    }
    const rel = relative(repoDir, f).replace(/\\/g, "/");
    for (const raw of text.split("\n")) {
      if (!wanted.some((w) => raw.includes(w))) continue;
      const line = `${rel}: ${raw.trim()}`;
      const add = bytes(line) + (lines.length ? 1 : 0);
      if (used + add > cap) {
        truncated = true;
        break;
      }
      lines.push(line);
      used += add;
    }
    if (truncated) break;
  }
  return { lines, truncated };
}

/** T4. `{ ok, problems }`; each problem names what to fix. */
export function checkHandback(text) {
  const t = String(text ?? "")
    .replace(/\r\n/g, "\n")
    .trimEnd();
  const problems = [];
  if (!t.trim()) return { ok: false, problems: ["empty hand-back"] };
  const lines = t.split("\n");
  for (const f of HANDBACK_FIELDS) {
    if (!lines.some((l) => l.startsWith(`${f}:`))) problems.push(`missing field: ${f}`);
  }
  if (lines.length > HANDBACK_MAX_LINES) {
    problems.push(`${lines.length} lines (limit ${HANDBACK_MAX_LINES})`);
  }
  if (t.length > HANDBACK_MAX_CHARS) {
    problems.push(`${t.length} characters (limit ${HANDBACK_MAX_CHARS})`);
  }
  const testsLine = lines.find((l) => l.startsWith("Tests:"));
  if (testsLine && !/\d/.test(testsLine)) problems.push("Tests line has no counts");
  return { ok: problems.length === 0, problems };
}

const ANSI = /\u001b\[[0-9;]*m/g;
// gh `--log` lines are "<job>\t<step>\t<ISO time> <text>"; the job and step are kept once in the header.
const GH_PREFIX = /^[^\t]*\t[^\t]*\t\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
const FAILURE = [
  /✖ (?!failing tests:)/,
  /\bFAIL\b/,
  /(^|\s)●(?! Console)/,
  /\bnot ok\b/,
  /error TS\d+/,
  /##\[error\]/,
  /\bERR!/,
  /(^|\s)(AssertionError|Error|TypeError)\b[^\n]*:/,
  /\bFAILED:/,
];

/** T8. The failure lines of a CI log, deduplicated, in order, at most `cap` bytes with a cut note. */
export function digestFailedLog(log, cap = DIGEST_MAX_BYTES) {
  const seen = new Set();
  const keep = [];
  for (const raw of String(log ?? "").split("\n")) {
    const line = raw.replace(GH_PREFIX, "").replace(ANSI, "").replace(/\s+$/, "");
    if (!line.trim() || !FAILURE.some((re) => re.test(line))) continue;
    const key = line.trim().replace(/\(\d+(\.\d+)?m?s\)$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    keep.push(line.length > 240 ? `${line.slice(0, 240)}…` : line);
  }
  if (!keep.length)
    return {
      text: "CI digest: no failure lines found in the log.\n",
      failures: 0,
      truncated: false,
    };
  const head = `CI digest: ${keep.length} failure line(s)\n`;
  const out = [head.trimEnd()];
  let used = bytes(head);
  let shown = 0;
  for (const l of keep) {
    const rest = keep.length - shown - 1;
    const note = rest > 0 ? `… ${rest} more failure lines not shown` : "";
    if (used + bytes(l) + 1 + (note ? bytes(note) + 1 : 0) > cap) break;
    out.push(l);
    used += bytes(l) + 1;
    shown++;
  }
  const truncated = shown < keep.length;
  if (truncated) out.push(`… ${keep.length - shown} more failure lines not shown`);
  return { text: `${out.join("\n")}\n`, failures: keep.length, truncated };
}

/** The harness's project folder: every non-alphanumeric character of the working path becomes "-". */
export function memoryIndexPath(projectDir, claudeHome) {
  const slug = String(projectDir).replace(/[^A-Za-z0-9]/g, "-");
  return join(claudeHome, "projects", slug, "memory", "MEMORY.md");
}

const kb = (n) => `${(n / KB).toFixed(1)} KB`;

/** T2. `files`: [{ label, file }]; missing files are skipped. Returns the parts and one printable line. */
export function startLoad(files) {
  const parts = [];
  for (const { label, file } of files ?? []) {
    try {
      parts.push({ label, file, bytes: statSync(file).size });
    } catch {
      /* not on this machine */
    }
  }
  const totalBytes = parts.reduce((a, p) => a + p.bytes, 0);
  const line = `[start load] ${kb(totalBytes)} of standing rules: ${parts.map((p) => `${p.label} ${kb(p.bytes)}`).join(", ")}`;
  return { totalBytes, parts, line };
}
