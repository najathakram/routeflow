import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { must, treePathFor } from "./run-next.mjs";
import { wtRootFor } from "../fleet/session-tree.mjs";

test("W-1728 the runner tree path is wtRootFor's, also from a linked worktree", () => {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "w1728-")));
  const g = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "pipe" });
  try {
    const main = path.join(base, "main");
    fs.mkdirSync(main);
    g(main, "init", "-q");
    g(
      main,
      "-c",
      "user.name=t",
      "-c",
      "user.email=t@t",
      "commit",
      "-q",
      "--allow-empty",
      "-m",
      "i",
    );
    const linked = path.join(base, "elsewhere", "linked");
    g(main, "worktree", "add", "-q", "-b", "x", linked);
    const env = {};
    const want = path.join(wtRootFor(linked, env), "beta-1-abc");
    assert.equal(treePathFor(linked, "beta-1-abc", env), want);
    assert.equal(want, path.join(base, "wt", "beta-1-abc"));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test("W-1728 must() names the spawn error code when there is no output", () => {
  assert.throws(
    () => must({ status: null, stdout: null, stderr: null, error: { code: "ENOENT" } }, "local:up"),
    /local:up: ENOENT/,
  );
  assert.throws(() => must({ status: 1, stdout: "", stderr: "boom" }, "x"), /x: boom/);
});
