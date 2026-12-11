// W-1956: the runner behind the docs check, over a fake exec (no git, no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { docsRunners } from "./docs-check-run.mjs";

const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const fakeExec = (over = {}) => {
  const calls = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    const line = `${cmd} ${args.join(" ")}`;
    for (const [re, res] of Object.entries(over))
      if (new RegExp(re).test(line)) return typeof res === "function" ? res(args, opts) : res;
    if (/merge-base/.test(line)) return { status: 0, out: `${BASE}\n` };
    return { status: 0, out: "" };
  };
  return { exec, calls };
};
const mk = (exec) =>
  docsRunners({
    repoDir: "/repo",
    pr: 7,
    sha: SHA,
    exec,
    mkTmp: () => fs.mkdtempSync(path.join(os.tmpdir(), "dcr-test-")),
  });

test("leak: scans merge-base..head with the repo's own leak-check, exit 0 is ok", async () => {
  const { exec, calls } = fakeExec();
  assert.deepEqual(await mk(exec).leak(), { ok: true, detail: "" });
  const leak = calls.find((c) => c.args.some((a) => /leak-check\.mjs$/.test(a)));
  assert.deepEqual(leak.args.slice(1), ["--range", `${BASE}..${SHA}`]);
});
test("leak: a hit (exit 1) and a missing patterns file (exit 2) both fail", async () => {
  for (const status of [1, 2]) {
    const { exec } = fakeExec({ "leak-check": { status, out: "1 hit in docs/x.md" } });
    const r = await mk(exec).leak();
    assert.equal(r.ok, false);
    assert.match(r.detail, new RegExp(`exit ${status}`));
  }
});
test("a head that cannot be fetched throws (the check fails closed)", async () => {
  const { exec } = fakeExec({ "cat-file": { status: 1, out: "" }, fetch: { status: 1, out: "" } });
  await assert.rejects(mk(exec).leak(), /not available locally/);
});
test("a failed master fetch throws rather than guessing a base", async () => {
  const { exec } = fakeExec({ "fetch -q origin master": { status: 1, out: "" } });
  await assert.rejects(mk(exec).leak(), /could not fetch master/);
});
test("sync and lessons run the head's own scripts from an extracted copy, then cleanup removes it", async () => {
  const { exec, calls } = fakeExec();
  const run = mk(exec);
  assert.equal((await run.sync()).ok, true);
  assert.equal((await run.lessons()).ok, true);
  const bugs = calls.find((c) => c.args.some((a) => /bugs\.mjs$/.test(a)));
  assert.deepEqual(bugs.args.slice(1), ["sync", "--check"]);
  assert.ok(bugs.cwd.includes("dcr-test-"));
  assert.ok(calls.find((c) => c.args.some((a) => /validate-lessons\.mjs$/.test(a))));
  // one extraction serves both checks; tar runs with a relative name from inside the copy (a drive letter breaks GNU tar)
  assert.equal(calls.filter((c) => c.cmd === "tar").length, 1);
  assert.deepEqual(calls.find((c) => c.cmd === "tar").args, ["-xf", "head.tar"]);
  const dir = bugs.cwd;
  run.cleanup();
  assert.equal(fs.existsSync(dir), false);
});
test("sync and lessons: a non-zero exit fails with the output tail", async () => {
  const { exec } = fakeExec({
    "bugs\\.mjs": { status: 1, out: "sync --check: 1 record(s) out of date: B1" },
    "validate-lessons": { status: 1, out: "OVER CAP" },
  });
  const run = mk(exec);
  const s = await run.sync();
  const l = await run.lessons();
  run.cleanup();
  assert.equal(s.ok, false);
  assert.match(s.detail, /out of date: B1/);
  assert.equal(l.ok, false);
  assert.match(l.detail, /OVER CAP/);
});
