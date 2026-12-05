// Test helper: run the REAL gate-delta.jq over a synthetic PR (no re-implementation of the count rule).
// Uses a jq binary when there is one (CI runners have jq but no gh login), else `gh api rate_limit --jq` (the filter
// ignores its input). Returns the output line.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JQ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fleet", "gate-delta.jq");

const hasJq = () => spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;
export const ghSignedIn = () =>
  spawnSync("gh", ["api", "rate_limit", "--jq", "."], { stdio: "ignore" }).status === 0;
/** True when the gate filter can run here. */
export const ghAvailable = () => hasJq() || ghSignedIn();

export function gateLine({ number, head, comments }) {
  const src = readFileSync(JQ, "utf8").trimEnd().split(/\r?\n/).slice(0, -1).join("\n"); // drop the trailing call
  const pr = JSON.stringify({ number, headRefOid: head, statusCheckRollup: [], comments });
  const prog = `${src}\n${pr} | gate`;
  const r = hasJq()
    ? spawnSync("jq", ["-n", "-r", prog], { encoding: "utf8" })
    : spawnSync("gh", ["api", "rate_limit", "--jq", prog], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
}
export const betaOf = (line) => Number(/beta=(\d+)/.exec(line)?.[1]);
