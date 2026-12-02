// record-builder.mjs: the post-push hook's builder record. Fake gh, no network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { recordBuilder } from "./record-builder.mjs";
import { loadConfig } from "./lib.mjs";

const SHA = "c".repeat(40);
const NEW = "d".repeat(40);
const config = loadConfig();

function fakeGh({ prs = [{ number: 77, headRefOid: SHA }], builder = null, state = "OPEN" } = {}) {
  const calls = [];
  const gh = (args) => {
    const a = args.join(" ");
    calls.push(a);
    if (args[0] === "pr" && args[1] === "list") return JSON.stringify(prs);
    if (args[0] === "pr" && args[1] === "view")
      return JSON.stringify({ headRefOid: prs[0]?.headRefOid ?? SHA, state });
    if (/commits\/[0-9a-f]{40}\/status/.test(a))
      return JSON.stringify({
        statuses: builder ? [{ context: "fleet/builder", description: `sess=${builder}` }] : [],
      });
    if (/statuses\/[0-9a-f]{40}$/.test(args[1] ?? "")) return "{}";
    throw new Error(`unexpected gh ${a}`);
  };
  return { gh, calls, posted: () => calls.filter((c) => c.includes("context=fleet/builder")) };
}
const rec = (o, f) => {
  const out = [];
  const code = recordBuilder(o, {
    gh: f.gh,
    config,
    dir: fs.mkdtempSync(path.join(os.tmpdir(), "rb-")),
    log: { log: (s) => out.push(s), error: (s) => out.push(s) },
  });
  return { code, out: out.join("\n") };
};

test("a push to a branch with an open PR records the pushing session on the pushed head", () => {
  const f = fakeGh();
  const r = rec({ branch: "infra/x", sha: SHA, session: "sess-builder-1" }, f);
  assert.equal(r.code, 0, r.out);
  assert.deepEqual(f.posted().length, 1);
  assert.match(f.posted()[0], new RegExp(`statuses/${SHA} .*description=sess=sess-builder-1`));
});

test("gh pr create (--pr N) records on the PR's current head", () => {
  const f = fakeGh();
  assert.equal(rec({ pr: "77", session: "sess-builder-1" }, f).code, 0);
  assert.equal(f.posted().length, 1);
});

test("nothing to record: no open PR yet, an older sha, the same session already recorded, a bad session", () => {
  for (const [o, f, why] of [
    [{ branch: "infra/x", sha: SHA, session: "sess-1234" }, fakeGh({ prs: [] }), /no open PR/],
    [{ branch: "infra/x", sha: NEW, session: "sess-1234" }, fakeGh(), /not the PR head/],
    [
      { branch: "infra/x", sha: SHA, session: "sess-1234" },
      fakeGh({ builder: "sess-1234" }),
      /already/,
    ],
    [{ branch: "infra/x", sha: SHA, session: "x" }, fakeGh(), /session/],
  ]) {
    const r = rec(o, f);
    assert.equal(f.posted().length, 0, r.out);
    assert.match(r.out, why);
  }
});

test("a later push by another session (a fixer) records that session on the new head", () => {
  const f = fakeGh({ builder: "sess-builder-1" });
  assert.equal(rec({ branch: "infra/x", sha: SHA, session: "sess-fixer-22" }, f).code, 0);
  assert.match(f.posted()[0], /sess=sess-fixer-22/);
});
