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
//   4. every status on that commit is a success (the deploys that carry the code are serving; L-360).
// A `--release-gated` that names a folder that is not gated, or not pending, is refused as well (a typo
// must never read as a release).
//
// The checks are pure (`checkGatedFolders`); prod-migrate.mjs gathers the inputs and exits non-zero on a refusal.

/** @type {Record<string, { requires: string, why: string }>} */
export const DEPLOY_GATED_FOLDERS = {
  // W-1496 T3a-2 (SA-1550 point 6): the first use of OperatorPermissionGroup.COUNTER.
  "20261201000900_counter_group_stamp": {
    requires: "20261201000100_staff_roles_surface_layouts",
    why: "first use of the COUNTER enum value: the deploy that knows COUNTER must be serving (P2023 at login otherwise)",
  },
};

export const GATED_REFUSAL_EXIT = 4;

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
