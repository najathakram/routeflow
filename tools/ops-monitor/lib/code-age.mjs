// How far a checkout's ops program is behind origin/master, as last fetched (rf doctor, ops-brief).
import { spawnSync } from "node:child_process";

/** Commits on origin/master touching tools/ops-monitor that `root` does not have; null = unknown. */
export function codeBehind(root, { timeoutMs = 10_000 } = {}) {
  if (process.env.RF_OPS_TREE === "local") return null; // this copy was chosen on purpose
  const r = spawnSync(
    "git",
    ["-C", root, "rev-list", "--count", "HEAD..origin/master", "--", "tools/ops-monitor"],
    { encoding: "utf8", timeout: timeoutMs, windowsHide: true },
  );
  return r.status === 0 ? Number(r.stdout.trim()) : null;
}

export const behindLine = (root, n) =>
  `RouteFlow Ops code in ${root} is ${n} commit(s) behind origin/master; update that checkout`;
