// W-1956: the runner behind the docs check, over a fake exec (no git, no network).
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { registrySource } from "../lib/registry-root.mjs";
import { applyMasterCaps, docsRunners } from "./docs-check-run.mjs";

const SHA = "a".repeat(40);
const BASE = "b".repeat(40);
const REG = registrySource().prefix;
const numstat = (rows) => rows.map(([a, d, p]) => `${a}\t${d}\t${p}\0`).join("");
/** over: regex of the joined command line -> result (or fn). `diff` rows and `show` texts by `sha:path`. */
const fakeExec = ({ diff = [], shows = {}, over = {} } = {}) => {
  const calls = [];
  const exec = (cmd, args, opts = {}) => {
    calls.push({ cmd, args, cwd: opts.cwd });
    const line = `${cmd} ${args.join(" ")}`;
    for (const [re, res] of Object.entries(over))
      if (new RegExp(re).test(line)) return typeof res === "function" ? res(args, opts) : res;
    if (/merge-base/.test(line)) return { status: 0, out: `${BASE}\n`, stdout: `${BASE}\n` };
    if (/ diff /.test(line)) return { status: 0, out: numstat(diff), stdout: numstat(diff) };
    const show = / show (\S+)$/.exec(line);
    if (show) {
      return show[1] in shows
        ? { status: 0, out: shows[show[1]], stdout: shows[show[1]] }
        : { status: 1, out: "", stdout: "" };
    }
    if (/cat-file -e (\S+):/.test(line)) {
      const k = /cat-file -e (\S+)$/.exec(line)[1];
      return { status: k in shows ? 0 : 1, out: "", stdout: "" };
    }
    return { status: 0, out: "", stdout: "" };
  };
  return { exec, calls };
};
const made = [];
const mk = (exec, seed = () => {}) =>
  docsRunners({
    repoDir: "/repo",
    pr: 7,
    sha: SHA,
    exec,
    mkTmp: () => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), "dcr-test-"));
      made.push(d);
      seed(d);
      return d;
    },
  });
test.after(() => {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true });
});
const seedLedger = (ids) => (d) => {
  const dir = path.join(d, ...REG.split("/"));
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bugs.jsonl"),
    ids.map((id) => JSON.stringify({ id })).join("\n"),
  );
};

test("paths: the local diff at the sha lists every path and flags binary files", async () => {
  const { exec, calls } = fakeExec({
    diff: [
      [3, 1, "docs/x.md"],
      ["-", "-", "docs/y.png"],
    ],
  });
  const r = await mk(exec).paths();
  assert.deepEqual(r.paths, ["docs/x.md", "docs/y.png"]);
  assert.deepEqual(r.binary, ["docs/y.png"]);
  const d = calls.find((c) => c.args.includes("diff"));
  assert.ok(d.args.includes(`${BASE}..${SHA}`) && d.args.includes("--no-renames"));
});
test("leak: scans merge-base..head with the repo's own leak-check; exit 1 and 2 fail", async () => {
  const { exec, calls } = fakeExec();
  assert.deepEqual(await mk(exec).leak(), { ok: true, detail: "" });
  const leak = calls.find((c) => c.args.some((a) => /leak-check\.mjs$/.test(a)));
  assert.deepEqual(leak.args.slice(1), ["--range", `${BASE}..${SHA}`]);
  for (const status of [1, 2]) {
    const f = fakeExec({ over: { "leak-check": { status, out: "1 hit in docs/x.md" } } });
    const r = await mk(f.exec).leak();
    assert.equal(r.ok, false);
    assert.match(r.detail, new RegExp(`exit ${status}`));
  }
});
test("a head that cannot be fetched, or a failed master fetch, throws (fail closed)", async () => {
  const a = fakeExec({
    over: { "cat-file": { status: 1, out: "" }, fetch: { status: 1, out: "" } },
  });
  await assert.rejects(mk(a.exec).leak(), /not available locally/);
  const b = fakeExec({ over: { "fetch -q origin master": { status: 1, out: "" } } });
  await assert.rejects(mk(b.exec).leak(), /could not fetch master/);
});
test("R-3174 row 1: nothing from the PR tree runs; scripts come from master, only data files are laid over", async () => {
  const marker = "PLANTED-HEAD-CODE";
  const { exec, calls } = fakeExec({
    diff: [
      [1, 0, "scripts/campaign/bugs.mjs"],
      [1, 0, "scripts/validate-lessons.mjs"],
      [1, 0, `${REG}/bugs/B1.md`],
    ],
    shows: {
      [`${SHA}:scripts/campaign/bugs.mjs`]: marker,
      [`${SHA}:scripts/validate-lessons.mjs`]: marker,
      [`${SHA}:${REG}/bugs/B1.md`]: "---\nid: B1\n---\n",
    },
  });
  const run = mk(exec, seedLedger(["B1"]));
  assert.equal((await run.sync()).ok, true);
  assert.equal((await run.lessons()).ok, true);
  const dir = calls.find((c) => c.args.some((a) => /bugs\.mjs$/.test(a))).cwd;
  // the archive is master's, and the scripts that ran sit in the copy, not in the head or the PR tree
  const archive = calls.find((c) => c.args.includes("archive"));
  assert.ok(archive.args.includes("origin/master") && !archive.args.includes(SHA));
  for (const c of calls.filter((c) => c.cmd === process.execPath))
    assert.ok(c.args[0].startsWith(dir) && c.cwd === dir, c.args[0]);
  // no head file outside the data paths is ever read, so the planted scripts never land in the copy
  assert.equal(
    calls.some((c) => c.args.some((a) => String(a).startsWith(`${SHA}:scripts/`))),
    false,
  );
  assert.equal(fs.existsSync(path.join(dir, "scripts", "campaign", "bugs.mjs")), false);
  assert.ok(fs.existsSync(path.join(dir, ...REG.split("/"), "bugs", "B1.md")));
  run.cleanup();
  assert.equal(fs.existsSync(dir), false);
});
test("R-3174 row 5: the lessons caps come from master's _meta.json, never the PR's", async () => {
  const head = JSON.stringify({ maxEntries: 99999, maxBytes: 9e9, activeCount: 7 });
  const master = JSON.stringify({ maxEntries: 52, maxBytes: 81920, activeCount: 5 });
  const { exec, calls } = fakeExec({
    diff: [[1, 1, ".claude/lessons/_meta.json"]],
    shows: {
      [`${SHA}:.claude/lessons/_meta.json`]: head,
      "origin/master:.claude/lessons/_meta.json": master,
    },
  });
  const run = mk(exec);
  assert.equal((await run.lessons()).ok, true);
  const dir = calls.find((c) => c.args.some((a) => /validate-lessons\.mjs$/.test(a))).cwd;
  const meta = JSON.parse(
    fs.readFileSync(path.join(dir, ".claude", "lessons", "_meta.json"), "utf8"),
  );
  assert.equal(meta.maxEntries, 52);
  assert.equal(meta.maxBytes, 81920);
  assert.equal(meta.activeCount, 7);
  run.cleanup();
  assert.deepEqual(JSON.parse(applyMasterCaps(head, master)), {
    maxEntries: 52,
    maxBytes: 81920,
    activeCount: 7,
  });
});
test("R-3174 row 6: a bug file with no ledger row is refused; one with a row passes", async () => {
  const diff = [[1, 0, `${REG}/bugs/B2.md`]];
  const shows = { [`${SHA}:${REG}/bugs/B2.md`]: "x" };
  const bad = mk(fakeExec({ diff, shows }).exec, seedLedger(["B1"]));
  const r = await bad.sync();
  bad.cleanup();
  assert.equal(r.ok, false);
  assert.match(r.detail, /B2\.md has no row in the ledger/);
  const good = mk(fakeExec({ diff, shows }).exec, seedLedger(["B1", "B2"]));
  assert.equal((await good.sync()).ok, true);
  good.cleanup();
});
test("R-3174 row 6: the temp dir is removed when the archive fails", async () => {
  const f = fakeExec({ over: { archive: { status: 1, out: "boom" } } });
  const run = mk(f.exec);
  await assert.rejects(run.sync(), /git archive failed/);
  assert.equal(fs.existsSync(made.at(-1)), false);
});
test("sync and lessons: a non-zero exit fails with the output tail", async () => {
  const { exec } = fakeExec({
    over: {
      "bugs\\.mjs": { status: 1, out: "sync --check: 1 record(s) out of date: B1" },
      "validate-lessons": { status: 1, out: "OVER CAP" },
    },
  });
  const run = mk(exec);
  const s = await run.sync();
  const l = await run.lessons();
  run.cleanup();
  assert.match(s.detail, /out of date: B1/);
  assert.match(l.detail, /OVER CAP/);
});
