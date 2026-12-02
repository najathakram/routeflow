/**
 * B1553: the ONE place a test-only env hook in a DB script is honoured. A hook takes effect only when all hold:
 * a jest worker is running, the hook's variable is set, no `RAILWAY_*` variable is loaded, and the URL the script
 * will dial is provably local (`isLocalDbTarget`, the same predicate as the seed and `--local` gates). Anything else
 * is ignored with one line naming why, and the real gate runs. A missing dial URL is not local, so it refuses.
 * Returns the raw value when honoured, else undefined; callers keep their own parsing. CommonJS, so `.mjs` scripts
 * load it through `createRequire`. Pinned by test-override.spec.ts and test-override.census.spec.ts.
 */
"use strict";

const { isLocalDbTarget } = require("./local-db-target.cjs");

/**
 * @param {string} name the hook's variable
 * @param {{ env?: Record<string, string | undefined>, dbUrl?: string, tag: string, gate: string,
 *   warning?: string, log?: { error: (line: string) => void } }} opts `gate` names what runs instead
 *   ("typed confirmation"); `warning` is the site's own honoured line, if a spec pins it.
 */
function testOverride(name, { env = process.env, dbUrl, tag, gate, warning, log = console }) {
  const raw = env[name];
  if (!raw) return undefined;
  const ignored = (why) => {
    log.error(`${tag}: ${name} is ignored${why}; the real ${gate} runs`);
    return undefined;
  };
  if (!env.JEST_WORKER_ID) return ignored(" outside test (JEST_WORKER_ID unset)");
  if (Object.keys(env).some((k) => k.startsWith("RAILWAY_"))) {
    return ignored(": a Railway environment is loaded");
  }
  if (!isLocalDbTarget(dbUrl)) return ignored(": the target database is not provably local");
  log.error(warning ?? `${tag}: WARNING — ${name} override in effect; this is NOT a real ${gate}`);
  return raw;
}

module.exports = { testOverride };
