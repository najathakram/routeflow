// How far a checkout's ops program is behind origin/master, as last fetched (rf doctor, ops-brief).
import { spawnSync } from "node:child_process";

/** Commits on origin/master touching tools/ops-monitor that `root` does not have; null = unknown. */
export function codeBehind(root, { timeoutMs = 10_000 } = {}) {
  const git = (...args) => {
    const r = spawnSync("git", ["-C", root, ...args], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
    });
    return r.status === 0 ? r.stdout.trim() : null;
  };
  // A shallow clone (GitHub's) lacks the history, so its count is wrong.
  if (git("rev-parse", "--is-shallow-repository") !== "false") return null;
  const n = git("rev-list", "--count", "HEAD..origin/master", "--", "tools/ops-monitor");
  return n === null ? null : Number(n);
}

export const behindLine = (root, n) =>
  `RouteFlow Ops code in ${root} is ${n} commit(s) behind origin/master; update that checkout`;
