import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const JOB = resolve(dirname(fileURLToPath(import.meta.url)), "..", "bin", "ops-repack.mjs");

test("ops-repack packs the clone and keeps an unreachable object", () => {
  const dir = mkdtempSync(join(tmpdir(), "rfops-repack-"));
  const git = (...args) =>
    execFileSync("git", args, { cwd: dir, encoding: "utf8", input: "orphan\n" }).trim();
  try {
    git("init", "--quiet");
    writeFileSync(join(dir, "a.txt"), "a\n");
    git("add", "a.txt");
    git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "a");
    const orphan = git("hash-object", "-w", "--stdin");
    // packed, so a repack that drops unreachable objects (-a -d) would lose it
    execFileSync("git", ["pack-objects", "--quiet", ".git/objects/pack/pack"], {
      cwd: dir,
      input: `${orphan}\n`,
    });
    git("prune-packed");
    const out = execFileSync(process.execPath, [JOB], {
      encoding: "utf8",
      env: { ...process.env, RF_SPECS_DIR: dir, GIT_TRACE: join(dir, "trace.txt") },
    });
    // W-3585: a walk over the whole history is what ran out of time on a busy PC
    assert.doesNotMatch(readFileSync(join(dir, "trace.txt"), "utf8"), /git repack|--all/);
    assert.match(git("count-objects", "-v"), /^count: 0$/m);
    assert.match(out, /^OK ops-repack/);
    assert.match(git("count-objects", "-v"), /in-pack: [1-9]/);
    assert.equal(git("cat-file", "-t", orphan), "blob");
    assert.ok(existsSync(join(dir, ".git", "objects", "info", "commit-graphs")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
