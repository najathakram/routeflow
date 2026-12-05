// wt-root.mjs — where session trees live, and whether a folder is inside one. No git process: hooks call this on
// every Bash command, so the common git dir is read from the checkout's own `.git` (a folder in the main checkout,
// a `gitdir: <common>/worktrees/<name>` file in a worktree).
//
// The wt root is RF_WT_ROOT, else the folder beside the main checkout named `wt`:
//   PC   C:/ClaudeCode/routeflow  -> C:/ClaudeCode/wt
//   Mac  ~/code/routeflow         -> ~/code/wt
// (the same rule as scripts/fleet/session-tree.mjs).
import fs from "node:fs";
import path from "node:path";

/** Forward slashes, no trailing slash, MSYS `/c/x` as `c:/x`, lower-case drive letter. */
export function normPath(p) {
  let s = String(p ?? "")
    .trim()
    .replace(/\\/g, "/");
  const msys = /^\/([a-zA-Z])(\/|$)/.exec(s);
  if (msys) s = `${msys[1]}:/${s.slice(3)}`;
  s = s.replace(/^([a-zA-Z]):/, (_, d) => `${d.toLowerCase()}:`);
  s = s.replace(/\/{2,}/g, "/");
  return s.length > 1 && !/^[a-z]:\/$/.test(s) ? s.replace(/\/+$/, "") : s;
}

const isAbs = (s) => s.startsWith("/") || /^[a-z]:\//.test(s);

/** Join + resolve `.`/`..` on normalised paths, on any host (a Mac path is tested on Windows too). */
export function resolveNorm(base, rel) {
  const r = normPath(rel);
  const full = isAbs(r) ? r : `${normPath(base)}/${r}`;
  const drive = /^[a-z]:/.exec(full)?.[0] ?? "";
  const out = [];
  for (const part of full.slice(drive.length).split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `${drive}/${out.join("/")}`;
}

/** The main checkout's `.git` folder, from a checkout root (`read` is injectable for tests). */
export function commonGitDir(repoRoot, read = (p) => fs.readFileSync(p, "utf8")) {
  const dotGit = resolveNorm(repoRoot, ".git");
  let text = null;
  try {
    text = read(path.normalize(dotGit));
  } catch {
    return dotGit; // a folder (the main checkout) or unreadable
  }
  const m = /^gitdir:\s*(.+)$/m.exec(text);
  if (!m) return dotGit;
  const gd = resolveNorm(repoRoot, m[1]);
  const at = gd.lastIndexOf("/worktrees/");
  return at === -1 ? gd : gd.slice(0, at);
}

export function wtRootFor({ env = process.env, repoRoot, read } = {}) {
  if (env.RF_WT_ROOT) return normPath(env.RF_WT_ROOT);
  const common = commonGitDir(repoRoot, read); // <parent>/routeflow/.git
  return resolveNorm(common, "../../wt");
}

/** The session tree `dir` is in (`<wtRoot>/<name>`), or null when it is not inside one. */
export function wtTreeOf(dir, wtRoot) {
  const d = normPath(dir).toLowerCase();
  const r = normPath(wtRoot).toLowerCase();
  if (!d.startsWith(`${r}/`)) return null;
  const name = normPath(dir)
    .slice(r.length + 1)
    .split("/")[0];
  return name ? `${normPath(wtRoot)}/${name}` : null;
}
