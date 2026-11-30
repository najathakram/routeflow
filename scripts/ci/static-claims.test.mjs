import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  indexRegTitles,
  staticClaimFailures,
  runStaticClaims,
} from "../campaign/static-claims.mjs";

// in-memory fs: files = { "/r/apps/api/x.spec.ts": "text" }
function fakeFs(files) {
  const norm = (p) => p.split(path.sep).join("/");
  const all = Object.keys(files).map(norm);
  return {
    readdirSync(dir, opts) {
      const d = norm(dir).replace(/\/$/, "");
      const seen = new Map();
      for (const f of all) {
        if (!f.startsWith(d + "/")) continue;
        const rest = f.slice(d.length + 1);
        const [head, ...tail] = rest.split("/");
        seen.set(head, tail.length > 0);
      }
      if (!opts) return [...seen.keys()];
      return [...seen].map(([name, isDir]) => ({ name, isDirectory: () => isDir }));
    },
    readFileSync(f) {
      return files[Object.keys(files).find((k) => norm(k) === norm(f))];
    },
  };
}

const ROOT = "/r";
const files = {
  "/r/apps/api/src/a/inventory-line-validation.db.spec.ts": `it("REG-B1237 db spec: x", () => {});\nit("REG-B1238 db spec: y", () => {});`,
  "/r/apps/api/src/b/plain.spec.ts": `describe("x", () => { it("REG-B900 works", () => {}); });`,
  "/r/apps/web/e2e/z.spec.ts": `test("REG-B777 e2e", () => {});`,
  "/r/apps/api/node_modules/p/q.spec.ts": `it("REG-B555", () => {});`,
  "/r/apps/api/src/c/comment.spec.ts": `// REG-B444 only in a comment\n`,
};
const row = (id, state, tier = "T1") => ({ id, tier, state });

test("the #4609 rows as proven FAIL: db-spec-only titles do not count", () => {
  const idx = indexRegTitles(ROOT, fakeFs(files));
  const f = staticClaimFailures([row("B1237", "proven"), row("B1238", "proven")], idx);
  assert.equal(f.length, 2);
  assert.match(f[0], /db\.spec\.ts/);
});

test("the same rows as queued PASS", () => {
  const idx = indexRegTitles(ROOT, fakeFs(files));
  assert.deepEqual(
    staticClaimFailures([row("B1237", "queued"), row("B1238", "in-flight")], idx),
    [],
  );
});

test("a plain-spec title discharges proven and done; T2, evidence-only and pending-deploy are not checked", () => {
  const idx = indexRegTitles(ROOT, fakeFs(files));
  assert.deepEqual(
    staticClaimFailures(
      [
        row("B900", "proven"),
        row("B900", "done"),
        row("B777", "proven", "T2"),
        row("B1", "refuted"),
        row("B2", "proven-pending-deploy"),
      ],
      idx,
    ),
    [],
  );
});

test("e2e, node_modules and comment-only tokens do not count", () => {
  const idx = indexRegTitles(ROOT, fakeFs(files));
  assert.equal(staticClaimFailures([row("B555", "done")], idx).length, 1);
  assert.equal(staticClaimFailures([row("B444", "done")], idx).length, 1);
});

test("an id is not satisfied by a longer id (B90 vs B900)", () => {
  const idx = indexRegTitles(ROOT, fakeFs(files));
  assert.equal(staticClaimFailures([row("B90", "proven")], idx).length, 1);
});

test("runStaticClaims returns 1 on failure, 0 on pass", () => {
  const f = { ...files, "/r/status/F65.jsonl": JSON.stringify(row("B1237", "proven")) + "\n" };
  const quiet = { log() {}, error() {} };
  assert.equal(
    runStaticClaims({ repoRoot: ROOT, statusDir: "/r/status", fsImpl: fakeFs(f), log: quiet }),
    1,
  );
  f["/r/status/F65.jsonl"] = JSON.stringify(row("B1237", "queued")) + "\n";
  assert.equal(
    runStaticClaims({ repoRoot: ROOT, statusDir: "/r/status", fsImpl: fakeFs(f), log: quiet }),
    0,
  );
});
