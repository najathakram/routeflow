// W-3450 part 3: what scripts/ci-related.mjs runs whole. The jest and DB lists themselves are proven by the replay.
import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decide, readsSources } from "../ci-related.mjs";
import { loadWorkspaces } from "./verify-scope.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const workspaces = loadWorkspaces(root);
const go = (...files) =>
  decide(
    files.map((f) =>
      f.startsWith("D ") ? { status: "D", file: f.slice(2) } : { status: "M", file: f },
    ),
    workspaces,
  );

test("in doubt everything runs", () => {
  for (const f of [
    "package-lock.json",
    ".github/workflows/ci.yml",
    "apps/api/package.json",
    "Dockerfile",
  ])
    assert.ok(go("apps/api/src/orders/orders.service.ts", f).all, f);
  assert.ok(go().all);
});

test("a file jest cannot link runs its whole workspace", () => {
  for (const f of [
    "apps/api/prisma/schema/sales.prisma",
    "apps/api/test/line-stock-model.js",
    "apps/api/src/common/testing/db-spec.ts",
    "apps/api/src/common/testing/fixtures/p2002-adapter.json",
    "D apps/api/src/orders/gone.ts",
    "scripts/ci-lanes.mjs",
  ]) {
    const d = go(f);
    assert.deepEqual([Object.keys(d.whole), d.link], [["apps/api"], []], f);
  }
  assert.deepEqual(Object.keys(go("apps/web/next.config.ts").whole), ["apps/web"]);
});

test("a package runs everyone who depends on it", () => {
  const { whole } = go("packages/pricing/src/index.ts");
  for (const d of ["packages/pricing", "apps/api", "apps/web"]) assert.ok(whole[d], d);
});

test("code and specs inside the jest roots are linked; prose changes nothing", () => {
  const files = ["apps/api/src/orders/orders.service.ts", "apps/web/app/x/page.test.tsx"];
  assert.deepEqual(go(...files, "docs/a.md"), { whole: {}, link: files });
});

test("a spec that reads files or starts a program always runs", () => {
  assert.ok(readsSources('const s = fs.readFileSync(join(__dirname, "page.tsx"), "utf8");'));
  assert.ok(readsSources('execFileSync("git", ["ls-files"])'));
  assert.ok(!readsSources('import { a } from "./a"; expect(a()).toBe(1);'));
});
