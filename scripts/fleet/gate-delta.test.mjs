// Row 14: the promoted gate-delta.jq still passes its own cases (gate-delta-test.sh, run through `gh api rate_limit --jq`).
// Needs a signed-in gh (a runner without GH_TOKEN skips it; the beta post tests still run the filter through jq).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const dir = path.dirname(fileURLToPath(import.meta.url));
const signedIn =
  spawnSync("gh", ["api", "rate_limit", "--jq", "."], { stdio: "ignore" }).status === 0;

test(
  "gate-delta.jq passes every case in gate-delta-test.sh",
  { skip: !signedIn && "gh is not signed in here" },
  () => {
    const r = spawnSync("bash", [path.join(dir, "gate-delta-test.sh")], { encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /FAIL=0/);
  },
);
