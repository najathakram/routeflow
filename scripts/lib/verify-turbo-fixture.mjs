// Shared harness for the verify-turbo self-tests (scripts/verify-turbo.self-test.mjs, the real-repo half, and
// scripts/verify-turbo-affected.self-test.mjs, the fixture-repo half; split for C2 / R-497 so the fixture half can be
// path-scoped). One copy of the ambient-knob list and the stub `npx`, so the two halves cannot drift apart.
// fixtureEnv stays in each file: fixture-git-env-scrub.spec.ts must see the scrub where the git spawn is.
import { readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { scrubbedGitEnv } from "./check-git-hooks.mjs";

// This file runs INSIDE the pre-push hook, which exports RF_VERIFY_MODE=fast (and a held heavy-slot
// token), and a developer may have FULL_VERIFY / CI / VERIFY_EXCLUDE / JEST_MAX_WORKERS set: any of
// them would silently change the plan a fixture's main() runs. So no ambient verify knob reaches a
// spawned script; a case sets what it needs explicitly on top. The W-1045 gate exports its nonce, result path and tree
// key around the whole chain too: a nested main() that inherited them would write the pass stage with the REAL nonce
// before the real verify-turbo runs (proven on Linux, where these cases run).
export const AMBIENT_VERIFY_KNOBS =
  /^(CI|RF_VERIFY_FAIL_FAST|FULL_VERIFY|RF_VERIFY_MODE|RF_VERIFY_BRANCH|RF_VERIFY_JEST|RF_VERIFY_LANE|RF_VERIFY_PR_BASE|RF_VERIFY_RESULT_FILE|RF_VERIFY_NONCE|RF_VERIFY_TREE_KEY|VERIFY_EXCLUDE|VERIFY_CONCURRENCY|JEST_MAX_WORKERS|RF_HEAVY_SLOT.*|CAMPAIGN_CHECK_.*)$/;
export const cleanVerifyEnv = (base = scrubbedGitEnv()) =>
  Object.fromEntries(Object.entries(base).filter(([k]) => !AMBIENT_VERIFY_KNOBS.test(k)));

export const IDENT = ["-c", "user.name=verify-scope-fixture", "-c", "user.email=fixture@invalid"];

/**
 * The REAL main() with a stub `npx` first on PATH that records its argv. CI=1 makes the scope FULL without touching
 * git; JEST_MAX_WORKERS selects the split path. POSIX only (the stub is a shell script; Windows' npx is a .cmd and
 * `shell: true`). Writes the stub into `stubDir` and returns runMain(extraEnv, opts).
 * `opts.script` / `opts.cwd` aim the real main() at a fixture repo (the AFFECTED cases);
 * `opts.ci === false` leaves CI unset so decideScope reads the fixture's git diff.
 */
export function stubMain(stubDir, root) {
  const log = join(stubDir, "calls.log");
  const counter = join(stubDir, "count");
  // The stub records its argv, then exits with the Nth status of STUB_EXIT_SEQ ("0,3,5": call 1
  // exits 0, call 2 exits 3, call 3 exits 5; calls past the list, or no list, exit 0).
  writeFileSync(
    join(stubDir, "npx"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> "${log}"`,
      `n=$(cat "${counter}" 2>/dev/null || echo 0)`,
      "n=$((n + 1))",
      `echo "$n" > "${counter}"`,
      "IFS=,",
      "set -- $STUB_EXIT_SEQ",
      'eval "code=\\${$n:-0}"',
      'exit "$code"',
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return (extraEnv, opts = {}) => {
    writeFileSync(log, "");
    writeFileSync(counter, "0");
    const env = {
      ...cleanVerifyEnv(),
      PATH: `${stubDir}:${process.env.PATH}`,
      // The AFFECTED cases run without CI and so really take the heavy-job slot: keep it in
      // a throwaway dir, never the host's real ~/.routeflow/heavy-slot.
      RF_HEAVY_SLOT_DIR: join(stubDir, "slot"),
      CI: "1",
      ...extraEnv,
    };
    if (opts.ci === false) delete env.CI;
    if (!("STUB_EXIT_SEQ" in extraEnv)) delete env.STUB_EXIT_SEQ;
    const r = spawnSync(
      process.execPath,
      [opts.script ?? join(root, "scripts", "verify-turbo.mjs")],
      {
        cwd: opts.cwd ?? root,
        encoding: "utf8",
        env,
      },
    );
    return {
      status: r.status,
      out: r.stdout,
      err: r.stderr,
      calls: readFileSync(log, "utf8").split("\n").filter(Boolean),
    };
  };
}
