import { test } from "node:test";
import assert from "node:assert/strict";
import { pruneArgs } from "./run-next-steps.mjs";

const NEW =
  "Flags:\n      --reserved-space bytes   Amount of disk space always allocated\n  -f, --force";
const OLD =
  "Flags:\n      --keep-storage bytes   Amount of disk space to keep for cache\n  -f, --force";

test("unset or empty: null, so nothing is probed or pruned", () => {
  assert.equal(pruneArgs(undefined, NEW), null);
  assert.equal(pruneArgs("", NEW), null);
  assert.equal(pruneArgs("  ", NEW), null);
});
test("help that lists --reserved-space: that flag", () => {
  assert.deepEqual(pruneArgs("4gb", NEW), ["builder", "prune", "-f", "--reserved-space", "4gb"]);
});
test("help without it: --keep-storage", () => {
  assert.deepEqual(pruneArgs("4GB", OLD), ["builder", "prune", "-f", "--keep-storage", "4GB"]);
});
test("a bad value is refused: null", () => {
  for (const v of ["4 gb", "gb", "4tb", "-1gb", "4gb; rm -rf /", "1.5gb"]) {
    assert.equal(pruneArgs(v, NEW), null, v);
  }
});
