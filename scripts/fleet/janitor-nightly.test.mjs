// node --test scripts/fleet/janitor-nightly.test.mjs
// W-1955: the nightly janitor .cmd failed every night 12-07..12-11 ("not inside a git repository (git worktree list
// failed in C:\WINDOWS\system32)"): the scheduled task starts in system32 and the .cmd never changed directory.
// Rows: (1) the failure is real: resolveRepoContext from a folder that is no repo throws; from the runner tree it
// answers; (2) the .cmd changes into the runner tree BEFORE its first git or node line and runs git there; (3) the
// task's exit code is the janitor's, not the trailing echo's (the old .cmd ended on `echo`, so the task read 0).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveRepoContext } from "../janitor.mjs";

const REPO = join(import.meta.dirname, "..", "..");
const cmd = readFileSync(join(import.meta.dirname, "janitor-nightly.cmd"), "utf8")
  .split(/\r?\n/)
  .filter((l) => l && !/^rem\b/i.test(l));
const at = (re) => cmd.findIndex((l) => re.test(l));

test("the failure: no git repository in the starting folder; fine from inside the repo", () => {
  const nowhere = mkdtempSync(join(tmpdir(), "rf-janitor-nowhere-"));
  assert.throws(() => resolveRepoContext(nowhere), /not inside a git repository/);
  const git = execFileSync("git", ["-C", REPO, "rev-parse", "--is-inside-work-tree"], {
    encoding: "utf8",
  });
  assert.equal(git.trim(), "true");
  assert.ok(resolveRepoContext(REPO).repoRoot, "from the repo it names the main checkout");
});

test("the .cmd cd's into the runner tree before any git or node line, and git runs without -C", () => {
  const cd = at(/^cd \/d %T%/i);
  assert.ok(cd >= 0, "a `cd /d %T%` line exists");
  assert.match(cmd[at(/^set T=/i)], /janitor-runner/);
  for (const re of [/^git\b/i, /^node\b/i]) {
    const i = at(re);
    assert.ok(i > cd, `${re} comes after the cd`);
  }
  assert.ok(
    cmd.every((l) => !/git -C/i.test(l)),
    "git runs in the working directory",
  );
  assert.ok(
    cmd.some((l) => /^node scripts\\janitor\.mjs --nightly --apply/.test(l)),
    "relative script path",
  );
  assert.ok(
    !cmd.some((l) => /%T%\\scripts\\janitor/.test(l)),
    "no path that works from any folder",
  );
});

test("the .cmd exits with the janitor's code, so the scheduler sees a failure", () => {
  assert.ok(at(/^set RC=%ERRORLEVEL%/i) > at(/^node\b/i), "RC read right after node");
  assert.equal(cmd.at(-1), "exit /b %RC%");
});
