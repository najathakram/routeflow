// DEPLOY_GATED_FOLDERS — migration folders that `prod-migrate.mjs` must never apply in the same run
// as everything else that is pending.
//
// `prisma migrate deploy` applies EVERY pending folder. A data folder that is the first USE of a new enum
// value must run only after (a) the folder that adds the value is recorded as applied, and (b) the deploy
// that knows the value is serving (a client generated without it throws P2023 on any read of a row that
// holds it). The folder header said so; nothing enforced it. This manifest does.
//
// A gated folder that is pending is refused unless ALL of:
//   1. its prerequisite folder is already recorded as applied in "_prisma_migrations" (finished, not rolled back);
//   2. the run names it: `--release-gated=<folder>` (repeatable, or comma-separated);
//   3. this tree's HEAD is origin/master (the folder ships from the merged sha, never from a branch);
//   4. every status on that commit is a success, and the api deploy's own status is one of them (the deploys
//      that carry the code are serving; L-360; `commitStatusVerdict`).
// A `--release-gated` that names a folder that is not gated, or not pending, is refused as well (a typo
// must never read as a release), even from a tree that holds no gated folder at all.
//
// The checks are pure (`checkGatedFolders`, `commitStatusVerdict`). `enforceDeployGate` is the whole step
// prod-migrate.mjs runs before any prisma command: it gathers the inputs through injected functions and, on a
// refusal, exits (4 policy, 5 "_prisma_migrations" unreadable, 6 `git fetch` failed) and then throws, so a refused
// run can never go on to `migrate deploy`.

/** @type {Record<string, { requires: string, why: string }>} */
export const DEPLOY_GATED_FOLDERS = {
  // W-1496 T3a-2 (SA-1550 point 6): the first use of OperatorPermissionGroup.COUNTER.
  "20261201000900_counter_group_stamp": {
    requires: "20261201000100_staff_roles_surface_layouts",
    why: "first use of the COUNTER enum value: the deploy that knows COUNTER must be serving (P2023 at login otherwise)",
  },
};

// Exit codes of a refused run. prod-migrate.mjs itself exits 1 (missing env) and passes through the drift check's 0-2.
/** A policy refusal: prerequisite not applied, folder not named, not origin/master, statuses not success, bad name. */
export const GATED_REFUSAL_EXIT = 4;
/** "_prisma_migrations" could not be read (unreachable database, permissions...): nothing is known, nothing applied. */
export const GATED_DB_UNREADABLE_EXIT = 5;
/** `git fetch origin master` failed: HEAD would be compared with a stale origin/master, so nothing is released. */
export const GATED_FETCH_FAILED_EXIT = 6;

/** An input of the gate could not be gathered; carries the exit code the refusal uses. */
export class GateInputFailure extends Error {
  /** @param {string} message @param {number} exitCode */
  constructor(message, exitCode) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * HEAD = a freshly fetched origin/master. `gitRun(args)` returns `{ status, stdout }` (spawnSync shape). A failed fetch
 * throws GateInputFailure(GATED_FETCH_FAILED_EXIT): a stale origin/master must never pass as merged master.
 * @param {(args: string[]) => { status: number | null, stdout?: string }} gitRun
 */
export function originMasterCheck(gitRun) {
  const fetched = gitRun(["fetch", "-q", "origin", "master"]);
  if (fetched.status !== 0)
    throw new GateInputFailure(
      `git fetch origin master failed (exit ${fetched.status}); HEAD cannot be compared with a fresh origin/master`,
      GATED_FETCH_FAILED_EXIT,
    );
  const head = gitRun(["rev-parse", "HEAD"]).stdout?.trim() ?? "";
  return head !== "" && head === (gitRun(["rev-parse", "origin/master"]).stdout?.trim() ?? "");
}

/**
 * TEST ONLY: `PROD_MIGRATE_GATE_TEST` = JSON `{ manifest?, applied?: string[] | "local" }`, honoured ONLY inside a jest
 * worker (JEST_WORKER_ID set), like schema-drift.mjs's SCHEMA_DRIFT_PRISMA_CLI. `applied` stands in for the
 * "_prisma_migrations" read ("local" = every folder of this tree); `manifest` replaces DEPLOY_GATED_FOLDERS. Outside a
 * jest worker it is ignored, and says so. Returns null when not in effect.
 * @param {NodeJS.ProcessEnv} env
 * @param {{ error: Function }} [log]
 */
export function gateTestOverride(env, log = console) {
  const raw = env.PROD_MIGRATE_GATE_TEST;
  if (!raw) return null;
  if (!env.JEST_WORKER_ID) {
    log.error(
      "prod-migrate: PROD_MIGRATE_GATE_TEST is ignored outside test (JEST_WORKER_ID unset); the real gate runs",
    );
    return null;
  }
  log.error(
    "prod-migrate: WARNING — PROD_MIGRATE_GATE_TEST override in effect; the deploy-gated read is NOT real",
  );
  return JSON.parse(raw);
}

/** Parse every `--release-gated=<a>[,<b>]` / `--release-gated <a>` argument into a Set of folder names. */
export function parseReleaseGated(argv) {
  const out = new Set();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    let value = null;
    if (arg.startsWith("--release-gated=")) value = arg.slice("--release-gated=".length);
    else if (arg === "--release-gated") value = argv[++i] ?? "";
    if (value === null) continue;
    for (const name of value.split(",")) if (name.trim()) out.add(name.trim());
  }
  return out;
}

/**
 * @param {object} input
 * @param {Record<string, { requires: string }>} [input.manifest]
 * @param {string[]} input.localFolders   migration folder names in this tree
 * @param {Set<string>} input.applied     folder names recorded applied (finished, not rolled back)
 * @param {Set<string>} input.release     folders named by --release-gated
 * @param {() => boolean} input.onOriginMaster   lazily evaluated; only called when a release is attempted
 * @param {() => { ok: boolean, detail: string }} input.deploysSucceeded   lazily evaluated, same
 * @returns {{ ok: boolean, errors: string[], gatedPending: string[] }}
 */
export function checkGatedFolders({
  manifest = DEPLOY_GATED_FOLDERS,
  localFolders,
  applied,
  release,
  onOriginMaster,
  deploysSucceeded,
}) {
  const errors = [];
  const local = new Set(localFolders);
  const gatedPending = Object.keys(manifest)
    .filter((f) => local.has(f) && !applied.has(f))
    .sort();

  for (const name of release) {
    if (!manifest[name])
      errors.push(`--release-gated=${name}: not a gated folder (DEPLOY_GATED_FOLDERS)`);
    else if (!gatedPending.includes(name))
      errors.push(`--release-gated=${name}: not pending in this tree (absent, or already applied)`);
  }

  let headChecked = false;
  for (const folder of gatedPending) {
    const { requires } = manifest[folder];
    if (!applied.has(requires))
      errors.push(
        `${folder} is gated: its prerequisite ${requires} is not recorded as applied. Apply the prerequisite on its own first (from the head that carries only it).`,
      );
    if (!release.has(folder)) {
      errors.push(
        `${folder} is gated and pending, but this run does not name it. Re-run with --release-gated=${folder} from merged master once every deploy is SUCCESS.`,
      );
      continue;
    }
    if (headChecked) continue;
    headChecked = true;
    if (!onOriginMaster())
      errors.push(`--release-gated needs HEAD = origin/master (fetched); this tree is elsewhere.`);
    else {
      const deploys = deploysSucceeded();
      if (!deploys.ok)
        errors.push(`--release-gated needs every status on HEAD to be success: ${deploys.detail}`);
    }
  }

  return { ok: errors.length === 0, errors, gatedPending };
}

/** The commit-status contexts that must be present AND success before a gated folder is released (the api serves the reads). */
export const REQUIRED_STATUS_CONTEXTS = ["routeflow - @routeflow/api"];

/**
 * The verdict on a GitHub combined-status body (`GET /repos/{owner}/{repo}/commits/{sha}/status`): the combined state is
 * success, at least one status is in, and every REQUIRED_STATUS_CONTEXTS context is present with state success. A
 * combined success cannot see a context that never posted, so the api one is named.
 * @param {{ state?: string, total_count?: number, statuses?: Array<{ context: string, state: string }> }} body
 * @param {string} sha
 * @returns {{ ok: boolean, detail: string }}
 */
export function commitStatusVerdict(body, sha) {
  const list = Array.isArray(body?.statuses) ? body.statuses : [];
  const states = list.map((s) => `${s.context}=${s.state}`).join(", ");
  if (body?.state !== "success" || !(body?.total_count > 0))
    return {
      ok: false,
      detail: `combined state ${body?.state} on ${sha} (${states || "no statuses"})`,
    };
  const missing = REQUIRED_STATUS_CONTEXTS.filter(
    (ctx) => !list.some((s) => s.context === ctx && s.state === "success"),
  );
  if (missing.length)
    return {
      ok: false,
      detail: `no success status for ${missing.join(", ")} on ${sha} (${states})`,
    };
  return { ok: true, detail: states };
}

/** Thrown after a refusal's exit, so a refused run can never return into `migrate deploy`. */
export class GatedRefusal extends Error {}

/**
 * The whole gate step of prod-migrate.mjs. Skipped (nothing read) when this tree holds no gated folder and the run
 * names none. Otherwise: names that can never be released from this tree are refused before the database is read; then
 * the applied folders are read (a missing "_prisma_migrations" table is a fresh database; any other read error refuses
 * with GATED_DB_UNREADABLE_EXIT); then `checkGatedFolders` decides (a failed fetch refuses with GATED_FETCH_FAILED_EXIT).
 * On a refusal: print the reasons, `exit(code)`, then throw.
 * @param {object} input
 * @param {Record<string, { requires: string }>} [input.manifest]
 * @param {string[]} input.localFolders
 * @param {string[]} input.argv
 * @param {() => Promise<Set<string>>} input.readApplied
 * @param {() => boolean} input.onOriginMaster
 * @param {() => { ok: boolean, detail: string }} input.deploysSucceeded
 * @param {{ log: Function, error: Function }} [input.log]
 * @param {(code: number) => void} [input.exit]
 */
export async function enforceDeployGate({
  manifest = DEPLOY_GATED_FOLDERS,
  localFolders,
  argv,
  readApplied,
  onOriginMaster,
  deploysSucceeded,
  log = console,
  exit = process.exit,
}) {
  const release = parseReleaseGated(argv);
  const local = new Set(localFolders);
  if (!Object.keys(manifest).some((f) => local.has(f)) && release.size === 0)
    return { ok: true, errors: [], gatedPending: [] };

  const refuse = (errors, code = GATED_REFUSAL_EXIT) => {
    log.error("\nREFUSED (DEPLOY_GATED_FOLDERS); nothing was applied:");
    for (const line of errors) log.error(`  - ${line}`);
    exit(code);
    throw new GatedRefusal(errors.join("; "));
  };

  log.log("\n=== deploy-gated folders ===");
  const early = [];
  for (const name of release) {
    if (!manifest[name])
      early.push(`--release-gated=${name}: not a gated folder (DEPLOY_GATED_FOLDERS)`);
    else if (!local.has(name))
      early.push(`--release-gated=${name}: not pending in this tree (absent, or already applied)`);
  }
  if (early.length) refuse(early);

  let applied;
  try {
    applied = await readApplied();
  } catch (err) {
    if (err?.code === "42P01")
      applied = new Set(); // no _prisma_migrations table yet
    else
      refuse(
        [`could not read _prisma_migrations (${err?.code ?? "error"}); nothing was applied`],
        GATED_DB_UNREADABLE_EXIT,
      );
  }

  let verdict;
  try {
    verdict = checkGatedFolders({
      manifest,
      localFolders,
      applied,
      release,
      onOriginMaster,
      deploysSucceeded,
    });
  } catch (err) {
    if (err instanceof GateInputFailure) refuse([err.message], err.exitCode);
    refuse([`the gate could not gather its inputs: ${err?.message ?? err}`]);
  }
  if (!verdict.ok) refuse(verdict.errors);
  log.log(
    verdict.gatedPending.length
      ? `released: ${verdict.gatedPending.join(", ")}`
      : "no gated folder pending",
  );
  return verdict;
}
