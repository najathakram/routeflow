// Test helper: run the REAL gate-delta.jq over a synthetic PR (no re-implementation of the count rule), through
// `gh api rate_limit --jq` (the filter ignores its input; no jq binary needed). Returns the output line.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JQ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fleet", "gate-delta.jq");

export const ghAvailable = () => spawnSync("gh", ["--version"], { stdio: "ignore" }).status === 0;

export function gateLine({ number, head, comments }) {
  const src = readFileSync(JQ, "utf8").trimEnd().split(/\r?\n/).slice(0, -1).join("\n"); // drop the trailing call
  const pr = JSON.stringify({ number, headRefOid: head, statusCheckRollup: [], comments });
  const r = spawnSync("gh", ["api", "rate_limit", "--jq", `${src}\n${pr} | gate`], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
}
export const betaOf = (line) => Number(/beta=(\d+)/.exec(line)?.[1]);
