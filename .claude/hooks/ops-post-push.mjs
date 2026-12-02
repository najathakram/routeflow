#!/usr/bin/env node
/**
 * PostToolUse (matcher: Bash|PowerShell) recorder for the ops monitor. When the command that just
 * ran was a REAL `git push` or `gh pr create|ready|merge|close|edit` against
 * najathakram/routeflow, it (1) appends the action to this session's turn-actions file (the
 * Stop gate, ops-stop.mjs, reads it) and (2) spawns `rf event push|pr` DETACHED so the event
 * is written without slowing the tool call.
 *
 * Truth, not output text: a push counts only when the local tracking ref
 * (refs/remotes/<remote>/<branch>) equals the commit that was pushed, which git updates only on
 * a successful push. A gh merge/create counts only when its own success line / URL is in the
 * output. A background call (run_in_background) has no output yet: only its pushes count, through a
 * detached waiter that records each once its tracking ref reaches the pushed sha (up to 3 h).
 *
 * Fail-open contract: any exception, missing file, CI environment or RF_OPS_GATE=off -> exit 0
 * and print nothing. This hook runs in every session of the repo, so a false positive costs
 * more than a missed record.
 *
 * Every export above the "── IO" marker is pure and tested directly.
 */
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_URL_RE = /najathakram\/routeflow(\.git)?\/?$/i;
const PR_VERBS = ["create", "ready", "merge", "close", "edit"];
// Fast path only: on a TTY gh prints "✓ Squashed and merged pull request owner/repo#N (title)";
// without a TTY (every Claude Bash call) it prints NOTHING on success, so a merge without that
// line is a candidate the detached recorder confirms with `gh pr view`.
const MERGED_RE =
  /(?:Squashed and merged|Merged|Rebased and merged) pull request (?:[\w.-]+\/[\w.-]+)?#(\d+)/i;
// Only auto-merge text rules a merge out up front: for anything else `gh pr view` is the authority.
const MERGE_AUTO_RE = /auto-merge|automatically merged/i;
// `gh pr merge` flags whose next word is a value, never a PR number.
const VALUE_FLAGS = new Set([
  "-b",
  "--body",
  "-t",
  "--subject",
  "-F",
  "--body-file",
  "-R",
  "--repo",
  "-A",
  "--author-email",
  "--match-head-commit",
]);
// Same as the Stop gate's status window (WINDOW_MS in ops-stop.mjs): the two must agree.
const FRESH_MERGE_MS = 5 * 60 * 1000;
// `git push` flags that, with no branch refspec, push no branch: nothing to record.
const PUSH_NO_BRANCH_FLAGS = new Set(["--tags", "--all", "--mirror", "--prune"]);
const PR_URL_RE = /github\.com\/najathakram\/routeflow\/pull\/(\d+)/;
const PR_ERROR_RE = /^(GraphQL|HTTP \d{3}|error|failed|no pull requests? found)/im;

// ════════════════════════════════════════════════════════════════════════
// PURE
// ════════════════════════════════════════════════════════════════════════

/** Removes heredoc bodies (`<<[-~]?'WORD'` ... line equal to WORD); the opener line stays. */
function stripHeredocs(cmd) {
  const out = [];
  const pending = [];
  for (const line of String(cmd ?? "").split("\n")) {
    if (pending.length) {
      const cur = pending[0];
      if ((cur.dash ? line.trim() : line.replace(/\r$/, "")) === cur.word) pending.shift();
      continue;
    }
    out.push(line);
    for (const m of line.matchAll(/(?<!<)<<(?!<)([-~]?)\s*(?:'([^']*)'|"([^"]*)"|(\w+))/g)) {
      pending.push({ dash: m[1] !== "", word: m[2] ?? m[3] ?? m[4] });
    }
  }
  return out.join("\n");
}

/** Index just past the `)` closing the `$(` whose `(` is at i (parens counted; else the end). */
function skipSubstitution(s, i) {
  let depth = 1; // the `(` at i is already open; the loop starts after it
  for (let j = i + 1; j < s.length; j++) {
    if (s[j] === "(") depth++;
    else if (s[j] === ")" && --depth === 0) return j + 1;
  }
  return s.length;
}

/**
 * Command segments: heredoc bodies removed; split on `&& || ; | &` and newlines only OUTSIDE
 * quotes; `$(...)` and backtick spans dropped entirely (they run, but are not the command).
 */
export function splitCommand(cmd) {
  const s = stripHeredocs(cmd);
  const segs = [];
  let cur = "";
  let q = null;
  const cut = () => {
    segs.push(cur);
    cur = "";
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q === "'") {
      cur += c;
      if (c === "'") q = null;
      continue;
    }
    if (c === "\\") {
      cur += s[i + 1] === "\n" ? " " : c + (s[i + 1] ?? "");
      i++;
      continue;
    }
    if (c === "`") {
      const end = s.indexOf("`", i + 1);
      i = end < 0 ? s.length : end;
      continue;
    }
    if (c === "$" && s[i + 1] === "(") {
      i = skipSubstitution(s, i + 1) - 1;
      continue;
    }
    if (q === '"') {
      cur += c;
      if (c === '"') q = null;
      continue;
    }
    if (c === "'" || c === '"') {
      q = c;
      cur += c;
    } else if (c === ";" || c === "\n") cut();
    else if (c === "|") {
      if (s[i + 1] === "|") i++;
      cut();
    } else if (c === "&" && s[i + 1] === "&") {
      i++;
      cut();
    } else if (c === "&" && s[i + 1] !== ">" && s[i - 1] !== ">" && s[i - 1] !== "<") cut();
    else cur += c;
  }
  cut();
  return segs.filter((x) => x.trim() !== "");
}

/** Words of one segment, quotes resolved; each is { text, quoted }. */
function lex(segment) {
  const out = [];
  let tok = null;
  let q = null;
  const open = () => (tok ??= { text: "", quoted: false });
  const s = String(segment);
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === q) q = null;
      else if (c === "\\" && q === '"' && /["\\$`]/.test(s[i + 1] ?? "")) tok.text += s[++i];
      else tok.text += c;
    } else if (c === "'" || c === '"') {
      open().quoted = true;
      q = c;
    } else if (c === "\\") {
      if (i + 1 < s.length && s[i + 1] !== "\n") open().text += s[i + 1];
      i++;
    } else if (/\s/.test(c)) {
      if (tok) out.push(tok);
      tok = null;
    } else open().text += c;
  }
  if (tok) out.push(tok);
  return out;
}

/**
 * Words of a segment: quotes resolved (`VAR="a b"` is one word), leading `NAME=value` words
 * and unquoted redirections (`2>&1`, `>f`, `> f`, `<f`, `&>f`) dropped.
 */
export function tokenize(segment) {
  const toks = lex(segment);
  const words = [];
  let leading = true;
  for (let i = 0; i < toks.length; i++) {
    const { text, quoted } = toks[i];
    if (leading && /^[A-Za-z_][A-Za-z0-9_]*=/.test(text)) continue;
    leading = false;
    const r = quoted ? null : /^(?:\d*|&)(?:>>|>\||>|<)(.*)$/.exec(text);
    if (r) {
      if (r[1] === "") i++; // `> file`: the file word goes too
      continue;
    }
    words.push(text);
  }
  return words;
}

/** Strips `git -C <dir>` and `git -c k=v`; null when the words are not a git command. */
function normalizeGit(tokens) {
  if (tokens[0] !== "git") return null;
  let i = 1;
  let dir = null;
  while (i < tokens.length) {
    if (tokens[i] === "-C" && i + 1 < tokens.length) {
      dir = tokens[i + 1];
      i += 2;
    } else if (tokens[i] === "-c" && i + 1 < tokens.length) {
      i += 2;
    } else break;
  }
  return { rest: tokens.slice(i), dir };
}

function pushAction(args, dir) {
  const positional = [];
  let noBranch = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--delete" || a === "-d" || a === "--dry-run" || a === "-n") return null;
    if (PUSH_NO_BRANCH_FLAGS.has(a)) noBranch = true;
    if (a === "-o" || a === "--push-option" || a === "--repo" || a === "--receive-pack") i++;
    else if (!a.startsWith("-")) positional.push(a);
  }
  const refspec = positional[1] ?? null;
  if (refspec && (refspec.startsWith(":") || refspec.includes("refs/tags/"))) return null;
  if (refspec === "tag") return null; // `git push origin tag v1`
  if (refspec && refspec.includes("*")) return null; // glob refspec: no single branch
  // --tags / --all / --mirror / --prune push no named branch; with a branch refspec they are a
  // normal push of it, and --follow-tags never changes which branch goes up.
  if (noBranch && !refspec) return null;
  const action = { kind: "push", remote: positional[0] ?? null, refspec };
  if (dir) action.dir = dir;
  return action;
}

/** First numeric word (or /pull/N URL) among a gh command's arguments, skipping flag values. */
function prArgNumber(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (/^\d+$/.test(a)) return Number(a);
    const u = /\/pull\/(\d+)/.exec(a);
    if (u) return Number(u[1]);
  }
  return null;
}

/**
 * What `gh pr merge|ready` was told to act on: the first non-flag positional. { number } for a
 * number or /pull/N URL, { branch } for anything else (a branch name, passed verbatim to
 * `gh pr view`), null when there is none (the current branch's PR).
 */
function prSelector(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (VALUE_FLAGS.has(a)) {
      i++;
      continue;
    }
    if (a.startsWith("-")) continue;
    if (/^\d+$/.test(a)) return { number: Number(a) };
    const u = /\/pull\/(\d+)/.exec(a);
    return u ? { number: Number(u[1]) } : { branch: a };
  }
  return null;
}

/**
 * The PR number a gh call really acted on, or null when its output does not show success.
 * `merge` may return { candidate: true, number|null }: no TTY, so gh printed nothing and the
 * detached recorder must confirm the merge with `gh pr view`.
 */
function prNumber(verb, args, stdout, text) {
  if (verb === "merge") {
    const m = MERGED_RE.exec(text);
    if (m) return { number: Number(m[1]), candidate: true, trusted: true };
    if (args.some((a) => a === "--auto" || a === "--disable-auto")) return null;
    if (MERGE_AUTO_RE.test(text)) return null;
    return { number: prArgNumber(args), candidate: true };
  }
  if (verb === "create") {
    const m = PR_URL_RE.exec(stdout);
    return m ? { number: Number(m[1]) } : null;
  }
  // ready / close / edit: a PR reference in the output and no error line.
  if (PR_ERROR_RE.test(text)) return null;
  const ref = /#(\d+)/.exec(text) ?? PR_URL_RE.exec(text);
  if (!ref) return null;
  return { number: prArgNumber(args) ?? Number(ref[1]) };
}

/** Branch named by `--head <b>` / `-H <b>` / `--head=<b>` (an `owner:` prefix dropped), or null. */
function headArg(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    let v = null;
    if (a === "--head" || a === "-H") v = args[i + 1];
    else if (a.startsWith("--head=")) v = a.slice(7);
    if (typeof v === "string" && v !== "") return v.replace(/^[^:/]+:/, "");
  }
  return null;
}

function prAction(tokens, stdout, text) {
  const i = tokens.indexOf("pr");
  const verb = tokens[i + 1];
  if (!PR_VERBS.includes(verb)) return null;
  const args = tokens.slice(i + 2);
  for (let k = 0; k < args.length; k++) {
    let repo = null;
    if (args[k] === "--repo" || args[k] === "-R") repo = args[k + 1];
    else if (args[k].startsWith("--repo=")) repo = args[k].slice(7);
    if (repo && !/najathakram\/routeflow$/i.test(repo)) return null;
  }
  const n = prNumber(verb, args, stdout, text);
  if (n === null) return null;
  const a = { kind: "pr", action: verb, number: n.number };
  const sel = verb === "merge" || verb === "ready" ? prSelector(args) : null;
  // A merge awaiting proof, or a PR named to `ready`, is confirmed by `gh pr view` (which also
  // supplies the PR's head branch) before anything is recorded.
  if (n.candidate || (verb === "ready" && sel)) a.verify = true;
  if (n.trusted) a.trusted = true;
  if (sel?.branch) a.selector = sel.branch;
  if (verb === "create") {
    const head = headArg(args);
    if (head) a.head = head;
  }
  // The command named its PR (number or URL): the current branch says nothing about it.
  if (verb !== "create" && (sel ? true : prArgNumber(args) !== null)) a.named = true;
  return a;
}

/**
 * A PowerShell command in the form splitCommand reads: `{` and `}` outside quotes become command
 * breaks, a backtick line continuation becomes a space and any other backtick escape yields its
 * character (an escaped `"` stays escaped), and a backslash (a literal in PowerShell) is doubled
 * outside single quotes. Quoted text is otherwise left as it is.
 */
export function fromPowerShell(cmd) {
  const s = String(cmd ?? "");
  let out = "";
  let q = null;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (!q) {
      // A here-string (@' or @" to end of line, closed by '@ or "@ at a line start) is one quoted
      // value: its body, apostrophes and all, never reaches the lexer.
      const here = /^@(['"])[ \t]*\r?\n/.exec(s.slice(i, i + 4));
      if (here) {
        const close = s.slice(i).search(new RegExp(`\\n${here[1]}@`));
        out += "''";
        if (close < 0) break;
        i += close + 2; // onto the closing @; the loop steps past it
        continue;
      }
      // Comments: <# ... #> blocks, and # to the end of the line where # starts a word.
      if (c === "<" && s[i + 1] === "#") {
        const end = s.indexOf("#>", i + 2);
        if (end < 0) break;
        out += " ";
        i = end + 1;
        continue;
      }
      if (c === "#" && (i === 0 || /\s/.test(s[i - 1]))) {
        const nl = s.indexOf("\n", i);
        if (nl < 0) break;
        i = nl - 1;
        continue;
      }
    }
    if (c === "`" && q !== "'") {
      const n = s[i + 1];
      if (n === "\r" && s[i + 2] === "\n") i++;
      if (n === "\n" || n === "\r") out += " ";
      else if (n !== undefined) out += n === '"' ? '\\"' : n;
      i++;
      continue;
    }
    if (c === "\\" && q !== "'") {
      out += "\\\\"; // a literal in PowerShell; doubled so the shell lexer keeps one
      continue;
    }
    if (q) {
      if (c === q) q = null;
      out += c;
    } else if (c === "'" || c === '"') {
      q = c;
      out += c;
    } else out += c === "{" || c === "}" ? "\n" : c;
  }
  return out;
}

const LEAD_WORDS = new Set(["then", "do", "else", "elif", "if", "while", "until", "!"]);
const PS_LEAD_WORDS = new Set(["if", "elseif", "else", "while", "try", "finally"]);

/** Drops the control words in front of a command (`then git push`, `if ($?) git push`). */
function stripLeadWords(tokens, shell) {
  let t = tokens;
  for (;;) {
    const w = t[0]?.toLowerCase();
    if (shell === "powershell" ? PS_LEAD_WORDS.has(w) : LEAD_WORDS.has(t[0])) {
      t = t.slice(1);
      continue;
    }
    if (shell === "powershell" && t[0]?.startsWith("(")) {
      let depth = 0;
      let i = 0;
      for (; i < t.length; i++) {
        for (const ch of t[i]) depth += ch === "(" ? 1 : ch === ")" ? -1 : 0;
        if (depth <= 0) break;
      }
      t = t.slice(i + 1);
      continue;
    }
    break;
  }
  // `env A=1 git push`: the command after env's assignments.
  if (t[0] === "env") {
    t = t.slice(1);
    while (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t[0] ?? "")) t = t.slice(1);
  }
  // `node scripts/heavy-slot.mjs run ... -- git push ...`: the wrapped command.
  if (t[0] === "node" && /(?:^|[\\/])heavy-slot\.mjs$/.test(t[1] ?? "") && t[2] === "run") {
    const at = t.indexOf("--");
    if (at < 0) return [];
    return stripLeadWords(t.slice(at + 1), shell);
  }
  // `& "C:\Program Files\Git\cmd\git.exe" push`: the program by its base name.
  const m = /(?:^|[\\/])(git|gh)(?:\.exe)?$/i.exec(t[0] ?? "");
  return m ? [m[1].toLowerCase(), ...t.slice(1)] : t;
}

/**
 * Candidate actions in one Bash or PowerShell command (pushes still need the tracking-ref check
 * in IO). response = { stdout, stderr, interrupted }. Background calls are filtered by the caller.
 */
export function detectOpsActions(command, response = {}, shell = "bash") {
  if (response?.interrupted) return [];
  const stdout = String(response?.stdout ?? "");
  const text = `${stdout}\n${String(response?.stderr ?? "")}`;
  const out = [];
  const cmd = shell === "powershell" ? fromPowerShell(command) : command;
  let here = ""; // where earlier cd / Set-Location / pushd segments moved the command
  let lost = false; // a move the hook cannot follow: later pushes are not checked anywhere
  for (const raw of splitCommand(cmd)) {
    const tokens = stripLeadWords(tokenize(raw), shell);
    const to = cdTarget(tokens);
    if (to !== undefined) {
      if (to === null) lost = true;
      else here = joinDir(here, to);
      continue;
    }
    const g = normalizeGit(tokens);
    if (g && g.rest[0] === "push") {
      if (lost) continue; // checking it in the wrong tree could record a push that never happened
      const a = pushAction(g.rest.slice(1), here ? joinDir(here, g.dir ?? "") : g.dir);
      if (a) out.push(a);
    } else if (tokens[0] === "gh" && tokens[1] === "pr") {
      const a = prAction(tokens.slice(1), stdout, text);
      if (a && here && !lost) a.dir = here;
      if (a) out.push(a);
    }
  }
  return out;
}

const CD_WORDS = new Set([
  "cd",
  "chdir",
  "pushd",
  "push-location",
  "set-location",
  "sl",
  "popd",
  "pop-location",
]);

/**
 * Where a directory-changing segment goes: undefined when it is not one, null when the hook cannot
 * know (cd -, popd, a $VAR or ~ path, a flag it does not read), else the path as written.
 */
function cdTarget(tokens) {
  const w = tokens[0]?.toLowerCase();
  if (!CD_WORDS.has(w)) return undefined;
  if (w === "popd" || w === "pop-location") return null;
  let dir = tokens[1];
  if (/^-(?:path|literalpath)$/i.test(dir ?? "")) dir = tokens[2];
  else if (dir?.startsWith("-")) return null;
  if (!dir || /[$~%`]/.test(dir)) return null;
  return dir;
}

/** `b` taken from `a` (either may be empty); an absolute `b` stands alone. */
function joinDir(a, b) {
  if (!b) return a;
  if (!a || /^(?:[A-Za-z]:)?[\\/]/.test(b)) return b;
  return `${a.replace(/[\\/]+$/, "")}/${b}`;
}

/** Pushed branch name from a refspec; null when it names the current branch (or nothing). */
export function branchFromRefspec(refspec) {
  if (!refspec) return null;
  const dst = refspec.replace(/^\+/, "").split(":").pop();
  if (!dst || dst === "HEAD") return null;
  return dst.replace(/^refs\/heads\//, "");
}

/** Source ref of a push refspec (`+src:dst` -> src); HEAD when none. */
export function sourceFromRefspec(refspec) {
  const src = refspec ? refspec.replace(/^\+/, "").split(":")[0] : "";
  return src || "HEAD";
}

/** { number, state, branch, mergedAt } from `gh pr view --json ...` output, else null (garbled). */
export function prFromView(text) {
  try {
    const v = JSON.parse(String(text));
    if (typeof v?.state !== "string" || !Number.isInteger(v.number)) return null;
    const mergedAt = Date.parse(v.mergedAt);
    return {
      number: v.number,
      state: v.state,
      branch: typeof v.headRefName === "string" ? v.headRefName : null,
      mergedAt: Number.isNaN(mergedAt) ? null : mergedAt,
    };
  } catch {
    return null;
  }
}

/**
 * { number, branch, mergedAt } when `gh pr view --json number,state,mergedAt,headRefName` output shows
 * a MERGED PR, else null (open, closed, garbled: fail open = record nothing).
 */
export function mergedFromView(text) {
  try {
    const v = JSON.parse(String(text));
    if (v?.state !== "MERGED" || !Number.isInteger(v.number)) return null;
    const mergedAt = Date.parse(v.mergedAt);
    return {
      number: v.number,
      branch: typeof v.headRefName === "string" ? v.headRefName : null,
      mergedAt: Number.isNaN(mergedAt) ? null : mergedAt,
    };
  } catch {
    return null;
  }
}

/**
 * Arguments for scripts/fleet/record-builder.mjs (the `fleet/builder` status the merge desk compares readers
 * against), or null: a verified push of a non-default branch, or `gh pr create` with a number, by a session
 * with a usable id.
 */
export function builderRecordArgs(action, verified, session) {
  if (!/^[\w-]{4,60}$/.test(session ?? "")) return null;
  if (action.kind === "push" && verified && !["master", "main"].includes(verified.branch))
    return ["--branch", verified.branch, "--sha", verified.sha, "--session", session];
  if (action.kind === "pr" && action.action === "create" && Number.isInteger(action.number))
    return ["--pr", String(action.number), "--session", session];
  return null;
}

// ════════════════════════════════════════════════════════════════════════
// ── IO ─────────────────────────────────────────────────────────────────
// ════════════════════════════════════════════════════════════════════════

function git(cwd, args) {
  try {
    return execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      // git can take ~2 s per process on a loaded Windows host (antivirus); 2 s dropped real pushes.
      timeout: 10000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "";
  }
}

/**
 * { branch, sha } when the tracking ref equals the commit that was pushed, else null. One
 * rev-parse when the refspec names the destination; one extra call to learn the current branch
 * otherwise (`--abbrev-ref` cannot share a call: it abbreviates every later argument).
 */
function verifiedPush(cwd, remote, refspec) {
  let branch = branchFromRefspec(refspec);
  if (!branch) {
    const head = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!head || head === "HEAD") return null;
    branch = head;
  }
  const [pushed, tracked] = git(cwd, [
    "rev-parse",
    sourceFromRefspec(refspec),
    `refs/remotes/${remote}/${branch}`,
  ]).split(/\r?\n/);
  if (!/^[0-9a-f]{40}$/.test(pushed ?? "") || pushed !== tracked) return null;
  return { branch, sha: pushed };
}

/** { branch, sha } a push of `refspec` sends, read from the checkout now; null when unknown. */
function pushTarget(cwd, refspec) {
  let branch = branchFromRefspec(refspec);
  if (!branch) {
    const head = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
    if (!head || head === "HEAD") return null;
    branch = head;
  }
  const sha = git(cwd, ["rev-parse", sourceFromRefspec(refspec)]);
  return /^[0-9a-f]{40}$/.test(sha) ? { branch, sha } : null;
}

/**
 * The branch an unnamed `gh pr merge` acted on, captured before gh moves the checkout: HEAD, or
 * the previously checked-out branch when gh (--delete-branch) already switched to master/main.
 */
function unnamedMergeBranch(cwd) {
  const head = git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const trunk = head === "master" || head === "main";
  if (head && head !== "HEAD" && !trunk) return head;
  if (!trunk) return null;
  const prev = git(cwd, ["rev-parse", "--abbrev-ref", "@{-1}"]);
  return !prev || prev === "HEAD" || prev === "master" || prev === "main" || prev.startsWith("@")
    ? null
    : prev;
}

/** `gh pr view` JSON text ("" on any failure). RF_OPS_GH may name a .mjs/.js stand-in (tests). */
function ghView(cwd, number) {
  const gh = process.env.RF_OPS_GH || "gh";
  const script = /.(?:mjs|js)$/.test(gh);
  const args = ["pr", "view", ...(number == null ? [] : [String(number)])];
  args.push("--json", "number,state,mergedAt,headRefName");
  try {
    return execFileSync(script ? process.execPath : gh, script ? [gh, ...args] : args, {
      cwd,
      encoding: "utf8",
      timeout: 20000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return "";
  }
}

/**
 * Detached half of a `gh pr merge|ready` action: confirm with `gh pr view` (the branch selector
 * the command named, else the PR number, else the current branch) and record only what the PR
 * really did. job = { ts, action, number, branch, named, trusted, cwd, file }. `deps` is
 * injectable for tests: view(cwd, selector) -> JSON text, seen(number) -> the clone already holds
 * a merge event, owns(job) -> the actions file still holds this job's pending line.
 */
export function confirmMerge(job, deps = { view: ghView, append: null, record: null }) {
  const ready = job.action === "ready";
  const v = prFromView(deps.view(job.cwd, job.branch ?? job.number ?? null));
  let m = null;
  if (ready) {
    // ready needs no state check beyond OPEN or MERGED (the command itself succeeded)
    if (v && (v.state === "OPEN" || v.state === "MERGED")) m = v;
  } else if (v?.state === "MERGED") {
    m = v;
  } else if (!v && job.trusted && job.number != null) {
    // gh printed the success line but `gh pr view` failed: record the merge without a branch.
    m = { number: job.number, branch: null, mergedAt: null };
  }
  // Only a fresh merge counts: a PR re-merged by mistake merged nothing now.
  if (m && !ready && m.mergedAt !== null && job.ts - m.mergedAt > FRESH_MERGE_MS) m = null;
  // The turn's actions file may have been archived by the Stop gate while gh was running: then
  // this confirmer must not start a new file (it would leak into the next turn).
  let owns = true;
  try {
    owns = deps.owns ? deps.owns(job) !== false : true;
  } catch {
    owns = true;
  }
  const release = (number) => {
    if (owns) deps.append?.(job.file, { ts: job.ts, kind: "pr-pending-done", number });
  };
  if (m && !ready) {
    // The local clone already holds this merge (a re-run, or another recorder): record nothing.
    let dup = false;
    try {
      dup = deps.seen?.(m.number) === true;
    } catch {
      dup = false; // cannot read the clone: fail open, record
    }
    if (dup) m = null;
  }
  if (!m) {
    // Release the Stop gate's wait; nothing is recorded.
    release(job.number ?? null);
    return null;
  }
  // The PR's own head branch is kept (`named` only silences the checkout's HEAD, which the
  // synchronous path decides); trunk names no PR branch.
  const branch = !m.branch || ["master", "main"].includes(m.branch) ? null : m.branch;
  const action = ready ? "ready" : "merge";
  // A merge is stamped with when it happened, not when we got around to confirming it.
  const ts = !ready && m.mergedAt !== null ? m.mergedAt : job.ts;
  if (owns) deps.append?.(job.file, { ts, kind: "pr", action, number: m.number, branch });
  release(m.number);
  const args = ["event", "pr", "--number", String(m.number), "--action", action];
  if (branch) args.push("--branch", branch);
  deps.record?.([...args, "--quiet"]);
  // R1-b: a confirmed merge gets its landing row (route, review rounds, rework, cost) while the facts are fresh.
  if (!ready) {
    try {
      deps.land?.(m.number);
    } catch {
      // best effort: `landing-telemetry.mjs --since` back-fills a missed row
    }
  }
  return { number: m.number, branch };
}

function spawnLanding(number, env) {
  try {
    const script = join(ROOT, "scripts", "landing-telemetry.mjs");
    const child = spawn(process.execPath, [script, "--pr", String(number)], {
      cwd: ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.unref();
  } catch {
    // best effort
  }
}

/**
 * The detached `rf event` recorder. It starts in the session's own tree (`cwd`): rf takes the lane
 * from its cwd, and under ops-run ROOT is the ops tree, which belongs to no lane. RF_OPS_RF swaps
 * the recorder (tests), as RF_OPS_GH swaps gh.
 */
function spawnRecorder(args, env, cwd) {
  try {
    const rf = process.env.RF_OPS_RF || join(ROOT, "tools", "ops-monitor", "bin", "rf.mjs");
    const child = spawn(process.execPath, [rf, ...args], {
      cwd: cwd && existsSync(cwd) ? cwd : ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.unref();
  } catch {
    // best effort
  }
}

/** Detached record-builder.mjs run; trees cut before it existed have no script and record nothing. */
function spawnBuilderRecord(args, env) {
  const script = join(ROOT, "scripts", "fleet", "record-builder.mjs");
  if (!args || !existsSync(script)) return;
  try {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: ROOT,
      detached: true,
      stdio: "ignore",
      windowsHide: true,
      env,
    });
    child.unref();
  } catch {
    // best effort
  }
}

const lib = (name) => pathToFileURL(join(ROOT, "tools", "ops-monitor", "lib", name)).href;

/** True when `ancestor` is `sha` or one of its ancestors (exit code, not output). */
function contains(cwd, sha, ancestor) {
  if (sha === ancestor) return true;
  try {
    execFileSync("git", ["merge-base", "--is-ancestor", ancestor, sha], {
      cwd,
      timeout: 10000,
      windowsHide: true,
      stdio: "ignore",
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * A background push (often a heavy-slot wrapper waiting for its slot) has not run when the hook
 * fires, and a background `commit && push` has not even made its commit. This detached waiter
 * records it once the local tracking ref MOVES from where it stood at spawn (`job.before`) to a
 * commit that contains HEAD at hook time (`job.sha`), and records the sha the ref then holds. A push
 * that never lands, or a ref moved by something unrelated, records nothing.
 */
async function runAwaitPush(raw) {
  if (process.env.RF_OPS_GATE === "off" || process.env.CI) return;
  const job = JSON.parse(raw);
  const poll = Number(process.env.RF_AWAIT_PUSH_POLL_MS) || 20_000;
  const end = Date.now() + (Number(process.env.RF_AWAIT_PUSH_MAX_MS) || 3 * 3_600_000);
  const ref = `refs/remotes/${job.remote}/${job.branch}`;
  while (Date.now() < end) {
    const now = git(job.cwd, ["rev-parse", "--verify", "-q", ref]);
    if (
      /^[0-9a-f]{40}$/.test(now) &&
      now !== (job.before ?? "") &&
      contains(job.cwd, now, job.sha)
    ) {
      const { appendAction } = await import(lib("turn-actions.mjs"));
      appendAction(job.file, { ts: Date.now(), kind: "push", branch: job.branch, sha: now });
      const args = ["event", "push", "--branch", job.branch, "--sha", now];
      spawnRecorder(
        [...args, "--repo", "najathakram/routeflow", "--quiet"],
        { ...process.env, RF_ACTOR: job.actor },
        job.cwd,
      );
      return;
    }
    await new Promise((r) => setTimeout(r, poll));
  }
}

function spawnAwaitPush(job) {
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), "--await-push", JSON.stringify(job)],
      { detached: true, stdio: "ignore", windowsHide: true, env: process.env },
    );
    child.unref();
  } catch {
    // best effort
  }
}

async function runConfirm(raw) {
  if (process.env.RF_OPS_GATE === "off" || process.env.CI) return;
  const job = JSON.parse(raw);
  const { appendAction } = await import(lib("turn-actions.mjs"));
  const env = { ...process.env, RF_ACTOR: job.actor };
  const { ownsPending } = await import(lib("turn-actions.mjs"));
  // Has the local clone already recorded this merge? Unreadable clone -> undefined -> record.
  let seen;
  try {
    const { readAllEvents } = await import(lib("store.mjs"));
    const { specsDir } = await import(lib("config.mjs"));
    seen = (number) =>
      readAllEvents(specsDir()).some(
        (e) => e?.kind === "pr" && e.data?.action === "merge" && e.data?.number === number,
      );
  } catch {
    seen = undefined;
  }
  confirmMerge(job, {
    view: ghView,
    seen,
    owns: (j) => ownsPending(j.file, j.ts),
    append: (file, entry) => appendAction(file, entry),
    record: (args) => spawnRecorder(args, env, job.cwd),
    land: (number) => spawnLanding(number, env),
  });
}

function spawnConfirm(job) {
  try {
    const child = spawn(
      process.execPath,
      [fileURLToPath(import.meta.url), "--confirm-merge", JSON.stringify(job)],
      { detached: true, stdio: "ignore", windowsHide: true, env: process.env },
    );
    child.unref();
  } catch {
    // best effort
  }
}

async function main() {
  if (process.argv[2] === "--confirm-merge") return runConfirm(process.argv[3] ?? "{}");
  if (process.argv[2] === "--await-push") return runAwaitPush(process.argv[3] ?? "{}");
  let payload;
  try {
    payload = JSON.parse(readFileSync(0, "utf8") || "{}");
  } catch {
    return;
  }
  if (process.env.RF_OPS_GATE === "off" || process.env.CI) return;
  // A background call has no output yet: only its pushes count, through the detached waiter.
  const background = payload?.tool_input?.run_in_background === true;
  const command = payload?.tool_input?.command;
  if (typeof command !== "string" || !/\bgit\b|\bgh\b/.test(command)) return;
  if (!existsSync(join(ROOT, "tools", "ops-monitor", "bin", "rf.mjs"))) return;

  const shell = payload.tool_name === "PowerShell" ? "powershell" : "bash";
  const actions = detectOpsActions(
    command,
    background ? {} : (payload.tool_response ?? {}),
    shell,
  ).filter((a) => !background || a.kind === "push");
  if (actions.length === 0) return;

  const { opsHome } = await import(lib("config.mjs"));
  const { actionsFile, appendAction } = await import(lib("turn-actions.mjs"));
  const session = String(payload.session_id ?? "");
  const file = actionsFile(opsHome(), session);
  const env = { ...process.env, RF_ACTOR: `hook:${session.slice(0, 8) || "unknown"}` };

  for (const a of actions) {
    const base = payload.cwd ?? process.cwd();
    const cwd = a.dir ? resolve(base, a.dir) : base;
    const remote = a.kind === "push" ? (a.remote ?? "origin") : "origin";
    // Only the product repo; routeflow-specs (or any other remote) never counts.
    if (!REPO_URL_RE.test(git(cwd, ["config", "--get", `remote.${remote}.url`]))) continue;
    const ts = Date.now();
    if (a.kind === "push" && background) {
      const t = pushTarget(cwd, a.refspec);
      if (t) {
        // The tracking ref as it stands now: the waiter records only a move away from it.
        const before = git(cwd, [
          "rev-parse",
          "--verify",
          "-q",
          `refs/remotes/${remote}/${t.branch}`,
        ]);
        spawnAwaitPush({ ...t, before, cwd, remote, file, actor: env.RF_ACTOR });
      }
    } else if (a.kind === "push") {
      const v = verifiedPush(cwd, remote, a.refspec);
      if (!v) continue;
      appendAction(file, { ts, kind: "push", branch: v.branch, sha: v.sha });
      const args = ["event", "push", "--branch", v.branch, "--sha", v.sha];
      spawnRecorder([...args, "--repo", "najathakram/routeflow", "--quiet"], env, cwd);
      spawnBuilderRecord(builderRecordArgs(a, v, session), env);
    } else if (a.verify) {
      // No TTY: gh printed nothing. The detached recorder confirms before anything is recorded.
      // A pending line goes in synchronously so the Stop gate waits for the confirmation.
      appendAction(file, { kind: "pr-pending", ts, number: a.number ?? null });
      spawnConfirm({
        ts,
        action: a.action,
        number: a.number,
        // gh pr view's selector: the branch the command named, else (no PR named at all) the
        // branch checked out before gh moved the checkout.
        branch: a.selector ?? (a.number == null ? unnamedMergeBranch(cwd) : null),
        named: a.named === true,
        trusted: a.trusted === true,
        cwd,
        file,
        actor: env.RF_ACTOR,
      });
    } else {
      // After a merge the checkout may already be back on master; that names no PR branch. A
      // command that named its PR (number/URL) says nothing about the current branch either.
      const head = a.head ?? (a.named ? "" : git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]));
      const branch = head && !["HEAD", "master", "main"].includes(head) ? head : null;
      appendAction(file, { ts, kind: "pr", action: a.action, number: a.number, branch });
      const args = ["event", "pr", "--number", String(a.number), "--action", a.action];
      if (branch) args.push("--branch", branch);
      spawnRecorder([...args, "--quiet"], env, cwd);
      spawnBuilderRecord(builderRecordArgs(a, null, session), env);
    }
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  try {
    await main();
  } catch {
    // swallow everything: exit 0, silently.
  }
  process.exit(0);
}
