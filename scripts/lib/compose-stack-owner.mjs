// I-191 guard (lead ruling 12-03, from pc-6 R-1329). docker-compose.yml pins `name: routeflow`, so
// `local:down` / `local:reset` run from ANY folder act on the ONE `routeflow` project, and reset
// (`down -v`) wipes its routeflow_postgres_data and routeflow_redis_data volumes. Before the pin each
// folder was its own project. This module is the refusal: when the project's containers were started
// from another folder (their `com.docker.compose.project.working_dir` label), down/reset refuse unless
// `--force`. Pure functions plus one docker read; `local-env.mjs --stack-guard` wires it.
import { spawnSync } from "node:child_process";
import path from "node:path";

export const STACK_PROJECT = "routeflow";
const WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";

/** `docker ps` output, one working dir per line: blanks dropped, duplicates folded, order kept. */
export function parseWorkingDirs(stdout) {
  const seen = new Set();
  const out = [];
  for (const line of String(stdout ?? "").split(/\r?\n/)) {
    const dir = line.trim();
    if (!dir || seen.has(dir)) continue;
    seen.add(dir);
    out.push(dir);
  }
  return out;
}

/** Same folder? Windows compares case- and separator-insensitively; elsewhere exactly (after resolve). */
export function samePath(a, b, platform = process.platform) {
  if (platform === "win32") {
    const norm = (p) =>
      path.win32
        .resolve(p)
        .replace(/[\/]+$/, "")
        .toLowerCase();
    return norm(a) === norm(b);
  }
  const norm = (p) => path.posix.resolve(p).replace(/\/+$/, "");
  return norm(a) === norm(b);
}

/** `--force` given after the command string belongs to the guard, never to the wrapped command. */
export function splitForce(args) {
  const force = args.includes("--force");
  return { args: args.filter((a) => a !== "--force"), force };
}

/**
 * May down/reset run from `repoRoot`? `workingDirs` null = docker did not answer (no daemon: the
 * command itself fails, nothing to protect). Containers from another folder refuse, unless `force`.
 */
export function stackOwnerVerdict({ workingDirs, repoRoot, force, platform = process.platform }) {
  if (!workingDirs) return { ok: true, others: [] };
  const others = workingDirs.filter((d) => !samePath(d, repoRoot, platform));
  if (others.length === 0) return { ok: true, others };
  if (force) return { ok: true, others, forced: true };
  return {
    ok: false,
    others,
    message:
      `local-env: the "${STACK_PROJECT}" stack was started from ${others.join(", ")}, not this folder ` +
      `(${repoRoot}). Run this from that folder, or add --force to act on that stack anyway ` +
      "(reset removes its database and redis volumes).",
  };
}

/** The working dirs of every container in the project, or null when docker does not answer. */
export function readStackWorkingDirs(run = spawnSync) {
  const r = run(
    "docker",
    [
      "ps",
      "-a",
      "--filter",
      `label=com.docker.compose.project=${STACK_PROJECT}`,
      "--format",
      `{{.Label "${WORKING_DIR_LABEL}"}}`,
    ],
    { encoding: "utf8" },
  );
  if (r.error || r.status !== 0) return null;
  return parseWorkingDirs(r.stdout);
}
