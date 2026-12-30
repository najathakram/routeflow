// I-191 guard (lead ruling 12-03, from pc-6 R-1329; fail-closed per R-1400). docker-compose.yml pins
// `name: routeflow`, so `db:down`, `local:down` and `local:reset` run from ANY folder act on the ONE
// `routeflow` project, and reset (`down -v`) wipes its routeflow_postgres_data and
// routeflow_redis_data volumes. Before the pin each folder was its own project. This module is the
// refusal: down/reset run only when the stack is provably this folder's (every container's
// `com.docker.compose.project.working_dir` label names it), or when nothing would be removed.
// Anything unknown refuses unless `--force`. Pure functions plus two docker reads;
// `local-env.mjs --stack-guard` wires it.
import { spawnSync } from "node:child_process";
import path from "node:path";

// W-894: a second stack sets COMPOSE_PROJECT_NAME, and the guard must judge the project the command acts on.
export const STACK_PROJECT = process.env.COMPOSE_PROJECT_NAME || "routeflow";
const PROJECT_FILTER = `label=com.docker.compose.project=${STACK_PROJECT}`;
const WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";

/** docker's one-line-per-item output as lines: the trailing newline dropped, blank lines KEPT. */
function lines(stdout) {
  const out = String(stdout ?? "").split(/\r?\n/);
  if (out[out.length - 1] === "") out.pop();
  return out.map((l) => l.trim());
}

/**
 * `docker ps` output, one working dir per container: duplicates folded, order kept. A container
 * with no label stays as "" (owner unknown), never dropped. No containers = [].
 */
export function parseWorkingDirs(stdout) {
  return [...new Set(lines(stdout))];
}

/** `docker volume ls` output, one volume name per line. */
export function parseVolumes(stdout) {
  return lines(stdout).filter(Boolean);
}

/** Does the compose command remove volumes (`down -v` / `down --volumes`)? */
export function removesVolumes(command) {
  return /(^|\s)(-v|--volumes)(\s|$)/.test(String(command ?? ""));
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

/**
 * Under `--stack-guard`, a `--force` after the command string is the guard's, never the wrapped
 * command's. Every other local-env mode passes it through untouched.
 */
export function splitForce(args, { guarded = false } = {}) {
  if (!guarded) return { args: [...args], force: false };
  return { args: args.filter((a) => a !== "--force"), force: args.includes("--force") };
}

const OVERRIDE =
  "Run this from the folder that started the stack, or add --force to act on it anyway";

/**
 * May down/reset run from `repoRoot`?
 * - workingDirs: the project's containers' working dirs ("" = unlabeled), or null = docker did not answer.
 * - volumes: the project's volume names, or null = unknown; read only for a command that removes volumes.
 * Refuses, unless `force`, when any container names another folder, when the owner is unknown
 * (docker silent, a blank label), or when a volume-removing command would remove volumes no
 * container can vouch for.
 */
export function stackOwnerVerdict({
  workingDirs,
  volumes = null,
  removesVolumes: wipes = false,
  repoRoot,
  force,
  platform = process.platform,
}) {
  const refuse = (others, why) =>
    force
      ? { ok: true, others, forced: true, why }
      : { ok: false, others, message: `local-env: ${why}. ${OVERRIDE}.` };

  if (!workingDirs)
    return refuse(
      [],
      `docker did not answer, so the owner of the "${STACK_PROJECT}" stack is unknown`,
    );

  const others = workingDirs.filter((d) => d && !samePath(d, repoRoot, platform));
  if (others.length)
    return refuse(
      others,
      `the "${STACK_PROJECT}" stack was started from ${others.join(", ")}, not this folder ` +
        `(${repoRoot})${wipes ? "; this command removes its database and redis volumes" : ""}`,
    );

  if (workingDirs.includes(""))
    return refuse(
      [],
      `a container of the "${STACK_PROJECT}" stack has no ${WORKING_DIR_LABEL} label, so its owner is unknown`,
    );

  if (workingDirs.length === 0 && wipes) {
    if (!volumes)
      return refuse(
        [],
        `no "${STACK_PROJECT}" container is left and docker did not list the project's volumes, so their owner is unknown`,
      );
    if (volumes.length)
      return refuse(
        [],
        `no "${STACK_PROJECT}" container is left to prove whose volumes ${volumes.join(", ")} are, ` +
          "and this command removes them",
      );
  }
  return { ok: true, others: [] };
}

function docker(run, args) {
  const r = run("docker", args, { encoding: "utf8" });
  return r.error || r.status !== 0 ? null : r.stdout;
}

/** The working dirs of every container in the project (stopped ones too), or null when docker does not answer. */
export function readStackWorkingDirs(run = spawnSync) {
  const out = docker(run, [
    "ps",
    "-a",
    "--filter",
    PROJECT_FILTER,
    "--format",
    `{{.Label "${WORKING_DIR_LABEL}"}}`,
  ]);
  return out === null ? null : parseWorkingDirs(out);
}

/** The project's named volumes, or null when docker does not answer. */
export function readStackVolumes(run = spawnSync) {
  const out = docker(run, ["volume", "ls", "--filter", PROJECT_FILTER, "--format", "{{.Name}}"]);
  return out === null ? null : parseVolumes(out);
}
