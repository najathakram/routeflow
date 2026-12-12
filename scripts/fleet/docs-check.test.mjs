// W-1956: the scripted docs check that replaces the lead's docs mark on a desk docs PR.
import assert from "node:assert/strict";
import test from "node:test";
import { loadConfig } from "./lib.mjs";
import { registrySource } from "../lib/registry-root.mjs";
import { deskDocsPaths, docsCheck, isDeskCampaignPath, isGeneratedMapPath } from "./docs-check.mjs";

const config = loadConfig();
const reg = registrySource().prefix;
const ok = { ok: true, detail: "" };
const bad = (detail) => ({ ok: false, detail });
const file = (filename, additions = 5, deletions = 1) => ({ filename, additions, deletions });
/** Runners that record which checks ran. */
function runs(over = {}, files = []) {
  const called = [];
  const mk = (name) => async () => (called.push(name), over[name] ?? ok);
  // the local diff at the sha: by default exactly the API list
  const paths = async () =>
    over.paths ?? { ok: true, detail: "", paths: files.map((f) => f.filename), binary: [] };
  return { called, run: { paths, leak: mk("leak"), sync: mk("sync"), lessons: mk("lessons") } };
}
const check = (files, over, cfg = config) => {
  const r = runs(over, files);
  return docsCheck({ files, config: cfg, run: r.run }).then((res) => ({
    ...res,
    called: r.called,
  }));
};

test("config: the campaign subdirs and the cap are data, not code", () => {
  assert.deepEqual(config.deskRegisterSubdirs, ["bugs", "status"]);
  assert.equal(config.docsCheck.maxLines, 3000);
  assert.deepEqual(config.docsCheck.generatedGlobs, [
    ".claude/code-map/generated/**",
    ".claude/code-map/_meta.json",
  ]);
});
test("isDeskCampaignPath: only the bug files and status files, never the ledger or board", () => {
  assert.ok(isDeskCampaignPath(`${reg}/bugs/B1.md`, config));
  assert.ok(isDeskCampaignPath(`${reg}/status/B1.json`, config));
  assert.ok(!isDeskCampaignPath(`${reg}/bugs.jsonl`, config));
  assert.ok(!isDeskCampaignPath(`${reg}/board.json`, config));
  assert.ok(!isDeskCampaignPath(`${reg}/bugsx/B1.md`, config));
});
test("isGeneratedMapPath: the generated tree and _meta.json only", () => {
  assert.ok(isGeneratedMapPath(".claude/code-map/generated/a.json", config));
  assert.ok(isGeneratedMapPath(".claude/code-map/_meta.json", config));
  assert.ok(!isGeneratedMapPath(".claude/code-map/INDEX.md", config));
  assert.ok(!isGeneratedMapPath(".claude/lessons/LESSONS.md", config));
});
test("deskDocsPaths: docs globs plus the campaign files; one code path refuses all", () => {
  assert.ok(deskDocsPaths([".claude/code-map/generated/a.json", "docs/x.md"], config));
  assert.ok(deskDocsPaths([`${reg}/bugs/B1.md`, `${reg}/status/B1.json`], config));
  assert.ok(!deskDocsPaths([], config));
  assert.ok(!deskDocsPaths(["docs/x.md", "scripts/x.mjs"], config));
  assert.ok(!deskDocsPaths([`${reg}/bugs.jsonl`], config));
  assert.ok(!deskDocsPaths(["CLAUDE.md"], config));
});

test("red: a code path mixed into a docs PR is refused, and no check runs", async () => {
  const r = await check([file("docs/x.md"), file("scripts/x.mjs")]);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /scripts\/x\.mjs/);
  assert.deepEqual(r.called, []);
});
test("red: a campaign file whose sync check fails is refused", async () => {
  const r = await check([file(`${reg}/bugs/B1.md`)], { sync: bad("B1 lags the ledger") });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /sync.*B1 lags the ledger/);
});
test("red: a leak hit is refused", async () => {
  const r = await check([file("docs/x.md")], { leak: bad("1 hit in docs/x.md") });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /leak.*docs\/x\.md/);
});
test("red: a lessons PR whose caps check fails is refused", async () => {
  const r = await check([file(".claude/lessons/LESSONS.md")], { lessons: bad("over cap") });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /lessons.*over cap/);
});
test("red: a docs PR over 3,000 changed lines that is not the generated map is refused", async () => {
  const r = await check([file("docs/big.md", 3000, 1)]);
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /3001 changed lines/);
  // the generated map plus one hand-written file is not exempt
  const mixed = await check([
    file(".claude/code-map/generated/a.json", 4000, 0),
    file("docs/x.md"),
  ]);
  assert.equal(mixed.ok, false);
});
test("the cap is inclusive: exactly 3,000 lines passes", async () => {
  assert.equal((await check([file("docs/big.md", 2999, 1)])).ok, true);
});
test("green: #5461's shape (generated map refresh, over the cap) passes", async () => {
  const r = await check([
    file(".claude/code-map/generated/a.json", 9000, 4000),
    file(".claude/code-map/_meta.json", 3, 3),
  ]);
  assert.equal(r.ok, true, r.reasons.join());
  assert.deepEqual(r.called, ["leak"]);
});
test("green: #5455's shape (bug files and status files) runs leak and sync, not lessons", async () => {
  const r = await check([file(`${reg}/bugs/B1579.md`), file(`${reg}/status/B1579.json`)]);
  assert.equal(r.ok, true, r.reasons.join());
  assert.deepEqual(r.called, ["leak", "sync"]);
});
test("a lessons PR runs the lessons caps check and not the sync check", async () => {
  const r = await check([file(".claude/lessons/LESSONS.md"), file(".claude/lessons/_meta.json")]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.called, ["leak", "lessons"]);
});
// R-3174 row 2: the paths are bound to the sha.
test("R-3174 row 2: a local diff that differs from the API file list is refused", async () => {
  const r = await check([file("docs/x.md")], {
    paths: { ok: true, paths: ["docs/x.md", "docs/y.md"], binary: [] },
  });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /differs from the API file list/);
  assert.deepEqual(r.called, []);
});
// R-3174 row 6: a binary file is refused.
test("R-3174 row 6: a binary file in a docs PR is refused", async () => {
  const r = await check([file("docs/x.png")], {
    paths: { ok: true, paths: ["docs/x.png"], binary: ["docs/x.png"] },
  });
  assert.equal(r.ok, false);
  assert.match(r.reasons.join(), /binary: docs\/x\.png/);
});
test("a runner that throws fails closed", async () => {
  const res = await docsCheck({
    files: [file("docs/x.md")],
    config,
    run: {
      paths: async () => ({ ok: true, paths: ["docs/x.md"], binary: [] }),
      leak: async () => {
        throw new Error("no patterns file");
      },
    },
  });
  assert.equal(res.ok, false);
  assert.match(res.reasons.join(), /no patterns file/);
});
