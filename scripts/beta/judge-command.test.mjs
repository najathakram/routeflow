import { test } from "node:test";
import assert from "node:assert/strict";
import { judgeCommand } from "./run-next-steps.mjs";

test("win32: claude goes through the shell (it is the claude.cmd npm shim)", () => {
  const c = judgeCommand("win32", "m1");
  assert.equal(c.cmd, "claude");
  assert.deepEqual(c.args, ["-p", "--model", "m1", "--allowedTools", "Read"]);
  assert.equal(c.shell, true);
});
test("darwin and linux: plain spawn, no shell", () => {
  for (const p of ["darwin", "linux"]) {
    const c = judgeCommand(p, "m1");
    assert.equal(c.cmd, "claude");
    assert.equal(c.shell, false);
  }
});
