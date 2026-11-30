#!/usr/bin/env node
// A review verdict as a GitHub commit status on the exact head sha of a PR.
// usage: mark.mjs --pr N --sha <reviewed head sha> --pass 1|2 --state success|failure --reviewer R-123 --model opus
//        --session ID [--dry-run]
//        mark.mjs --record-builder --pr N --sha <head sha> --session ID [--dry-run]
//   --record-builder posts the `fleet/builder` status (description "sess=<id>") that the desk and the
//   reviewer-independence check read. Run it on every new head sha the builder pushes.
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  BUILDER_CONTEXT,
  appendLog,
  builderFromStatuses,
  fleetDir,
  ghJson,
  ghRun,
  loadConfig,
} from "./lib.mjs";

const VALUE = new Set(["pr", "pass", "state", "reviewer", "model", "session", "sha"]);
export function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--dry-run" || a === "--record-builder") o[a.slice(2)] = true;
    else if (a.startsWith("--") && VALUE.has(a.slice(2))) {
      const v = argv[++i];
      if (!v || v.startsWith("--")) return { error: `${a} needs a value` };
      o[a.slice(2)] = v;
    } else return { error: `unknown argument ${a}` };
  }
  return o;
}

function post({ gh, config, dir, log }, o, context, state, description) {
  const args = [
    "api",
    `repos/${config.repo}/statuses/${o.sha}`,
    "-f",
    `state=${state}`,
    "-f",
    `context=${context}`,
    "-f",
    `description=${description.slice(0, 140)}`,
  ];
  if (o["dry-run"]) {
    log.log(`mark: dry run, would post ${context} ${state} on ${o.sha}: ${description}`);
    return 0;
  }
  gh(args);
  appendLog(path.join(dir, "marks.jsonl"), {
    pr: Number(o.pr),
    sha: o.sha,
    context,
    state,
    description,
  });
  log.log(`mark: ${context} ${state} on ${o.sha}`);
  return 0;
}

export function mark(
  o,
  { gh = ghRun, config = loadConfig(), dir = fleetDir(), log = console } = {},
) {
  const deps = { gh, config, dir, log };
  if (!/^\d+$/.test(o.pr ?? "")) return refuse(log, "--pr must be a number");
  if (!/^[\w-]{4,60}$/.test(o.session ?? ""))
    return refuse(log, "--session is required (4-60 chars)");
  if (!/^[0-9a-f]{40}$/.test(o.sha ?? ""))
    return refuse(log, "--sha must be the full 40-char head sha");
  const pr = ghJson(gh, ["pr", "view", o.pr, "--repo", config.repo, "--json", "headRefOid,state"]);
  if (pr.state !== "OPEN") return refuse(log, `PR ${o.pr} is ${pr.state}, not open`);
  if (o.sha !== pr.headRefOid)
    return refuse(log, `sha ${o.sha} is not the current head ${pr.headRefOid}`);
  if (o["record-builder"]) return post(deps, o, BUILDER_CONTEXT, "success", `sess=${o.session}`);

  if (!["1", "2"].includes(o.pass)) return refuse(log, "--pass must be 1 or 2");
  if (!["success", "failure"].includes(o.state))
    return refuse(log, "--state must be success or failure");
  if (!/^R-\d+$/.test(o.reviewer ?? "")) return refuse(log, "--reviewer must look like R-123");
  if (!/^[\w.-]+$/.test(o.model ?? "")) return refuse(log, "--model is required");
  const st = ghJson(gh, ["api", `repos/${config.repo}/commits/${o.sha}/status?per_page=100`]);
  const builder = builderFromStatuses(st.statuses);
  if (!builder)
    return refuse(
      log,
      `no ${BUILDER_CONTEXT} status on ${o.sha}; the builder runs mark.mjs --record-builder --pr ${o.pr} --sha ${o.sha} --session <id>`,
    );
  if (builder === o.session) return refuse(log, "reviewer session equals the builder session");
  const description = `${o.reviewer} | ${o.model} | sess=${o.session}`;
  return post(deps, o, `review/pass-${o.pass}`, o.state, description);
}

function refuse(log, why) {
  log.error(`mark: refused: ${why}`);
  return 2;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const o = parseArgs(process.argv.slice(2));
  process.exitCode = o.error ? (console.error(`mark: ${o.error}`), 2) : mark(o);
}
