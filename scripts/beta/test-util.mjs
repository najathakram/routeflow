// Test helper: run the REAL gate-delta.jq over a synthetic PR (no re-implementation of the count rule).
// Runs under each engine on request: a jq binary (CI runners have jq but no gh login) and `gh api rate_limit --jq`
// (gojq; the filter ignores its input). Returns the output line.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const JQ = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "fleet", "gate-delta.jq");

const hasJq = () => spawnSync("jq", ["--version"], { stdio: "ignore" }).status === 0;
export const ghSignedIn = () =>
  spawnSync("gh", ["api", "rate_limit", "--jq", "."], { stdio: "ignore" }).status === 0;
/** The engines that can run the gate filter here: "jq" (a jq binary) and "gojq" (what `gh --jq` embeds). */
export const ENGINES = [hasJq() && "jq", ghSignedIn() && "gojq"].filter(Boolean);
/** Why a gate case cannot run, or "" when at least one engine exists (callers assert on it: no skip). */
export const noEngineReason = () =>
  ENGINES.length ? "" : "no jq engine: neither a jq binary nor a gh login is available";

/** Run the REAL filter under ONE named engine, never "whichever is found first". */
export function gateLine({ number, head, comments }, engine) {
  if (!ENGINES.includes(engine)) throw new Error(`engine ${engine} is not available here`);
  const src = readFileSync(JQ, "utf8").trimEnd().split(/\r?\n/).slice(0, -1).join("\n"); // drop the trailing call
  const pr = JSON.stringify({ number, headRefOid: head, statusCheckRollup: [], comments });
  const prog = `${src}\n${pr} | gate`;
  const r =
    engine === "jq"
      ? spawnSync("jq", ["-n", "-r", prog], { encoding: "utf8" })
      : spawnSync("gh", ["api", "rate_limit", "--jq", prog], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(r.stderr || r.stdout);
  return r.stdout.trim();
}
export const betaOf = (line) => Number(/beta=(\d+)/.exec(line)?.[1]);
