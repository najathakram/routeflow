// Overlap-aware staleness of a PR's tested base (lead, 2026-12-02). Red-first fixtures; pure functions, no git, no gh.
// Rule: fresh when behind <= 20; or behind <= 60 AND nothing changed since the tested base touches the PR's files or
// their radius (same module, one import hop either way); never past 20 for migrations, prisma schema or packages/pricing.
import assert from "node:assert/strict";
import test from "node:test";
import { importCandidates, overlapList, staleVerdict, unitOf } from "./overlap.mjs";

const config = {
  maxBehindBy: 20,
  maxBehindNoOverlap: 60,
  strictFreshPrefixes: ["apps/api/prisma/", "packages/pricing/"],
  dbPrefixes: ["apps/api/prisma/", "apps/api/prisma.config.ts", "apps/api/src/prisma/"],
};
const delta = (...names) => names.map((filename) => ({ filename, status: "modified" }));
const src = (map) => (p) => (p in map ? map[p] : "");
const verdict = (o) =>
  staleVerdict({
    config,
    readPr: src({}),
    readMaster: src({}),
    ...o,
  });

test("PLANTED 43 behind, nothing in the delta touches the PR: allowed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta(
      "apps/api/src/orders/orders.service.ts",
      "apps/mobile/app/(tabs)/home.tsx",
      "docs/runbooks/x.md",
    ),
  });
  assert.equal(v.ok, true, v.detail);
  assert.deepEqual(v.overlaps, []);
  assert.match(v.detail, /43 behind/);
});

test("PLANTED 43 behind, the delta touches the same service: refused, and the overlap list is printed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/orders/order-items.service.ts", "docs/x.md"),
  });
  assert.equal(v.ok, false);
  assert.equal(v.overlaps.length, 1);
  assert.match(v.detail, /apps\/api\/src\/orders\/order-items\.service\.ts/);
  assert.match(v.detail, /apps\/api\/src\/orders\/orders\.service\.ts/);
  assert.match(v.detail, /same module apps\/api\/src\/orders/);
});

test("PLANTED a migration PR 25 behind: refused even with no overlap (strict, <= 20)", () => {
  const v = verdict({
    lag: 25,
    paths: ["apps/api/prisma/migrations/20261202_x/migration.sql"],
    delta: delta("apps/web/components/a.tsx"),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /migrations, prisma schema or packages\/pricing/);
});

test("strict: prisma schema folder, packages/pricing and the db prefixes each need <= 20", () => {
  for (const p of [
    "apps/api/prisma/schema/finance.prisma",
    "packages/pricing/src/line.ts",
    "apps/api/src/prisma/prisma.service.ts",
    "apps/api/prisma.config.ts",
  ]) {
    assert.equal(verdict({ lag: 21, paths: [p], delta: delta("docs/x.md") }).ok, false, p);
    assert.equal(verdict({ lag: 20, paths: [p], delta: delta("docs/x.md") }).ok, true, p);
  }
});

test("<= 20 behind is fresh whatever the delta holds (unchanged rule)", () => {
  const v = verdict({
    lag: 20,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/orders/orders.service.ts"),
  });
  assert.equal(v.ok, true);
});

test("more than 60 behind is refused even with no overlap; an unknown lag is refused", () => {
  assert.equal(
    verdict({ lag: 61, paths: ["apps/web/lib/a.ts"], delta: delta("docs/x.md") }).ok,
    false,
  );
  assert.equal(
    verdict({ lag: 60, paths: ["apps/web/lib/a.ts"], delta: delta("docs/x.md") }).ok,
    true,
  );
  assert.equal(verdict({ lag: null, paths: ["apps/web/lib/a.ts"], delta: [] }).ok, false);
});

test("fail closed: an unknown or truncated delta, or an unreadable PR file, is never 'no overlap'", () => {
  const paths = ["apps/web/lib/a.ts"];
  assert.equal(verdict({ lag: 30, paths, delta: null }).ok, false);
  const big = delta(...Array.from({ length: 300 }, (_, i) => `docs/f${i}.md`));
  const t = verdict({ lag: 30, paths, delta: big });
  assert.equal(t.ok, false);
  assert.match(t.detail, /delta/i);
  const unreadable = verdict({ lag: 30, paths, delta: delta("docs/x.md"), readPr: () => null });
  assert.equal(unreadable.ok, false);
  assert.match(unreadable.detail, /unknown|unreadable/i);
});

test("the same file, and a renamed-from path, are overlaps", () => {
  const same = overlapList({
    paths: ["apps/web/lib/a.ts"],
    delta: delta("apps/web/lib/a.ts"),
    readPr: src({}),
    readMaster: src({}),
  });
  assert.equal(same.overlaps[0].why, "same file");
  const renamed = overlapList({
    paths: ["apps/web/lib/new.ts", "apps/web/lib/old.ts"],
    delta: [{ filename: "apps/web/lib/old.ts", status: "removed" }],
    readPr: src({}),
    readMaster: src({}),
  });
  assert.equal(renamed.overlaps[0].why, "same file");
});

test("one import hop: the PR imports a file the delta changed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta("apps/api/src/common/db-locks.ts"),
    readPr: src({
      "apps/api/src/orders/orders.service.ts": `import { withAdvisoryLock } from "../common/db-locks";`,
    }),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /db-locks\.ts/);
  assert.match(v.detail, /imports/);
});

test("one import hop: a delta file imports a file the PR changed", () => {
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/common/db-locks.ts"],
    delta: delta("apps/api/src/invoices/invoices.service.ts"),
    readMaster: src({
      "apps/api/src/invoices/invoices.service.ts": `import { withAdvisoryLock } from "../common/db-locks";`,
    }),
  });
  assert.equal(v.ok, false);
  assert.match(v.detail, /invoices\.service\.ts/);
});

test("bare workspace package and @/ alias imports resolve to repo paths", () => {
  const pkg = verdict({
    lag: 43,
    paths: ["apps/web/app/(dashboard)/orders/page.tsx"],
    delta: delta("packages/pricing/src/line.ts"),
    readPr: src({
      "apps/web/app/(dashboard)/orders/page.tsx": `import { computeLineSubtotal } from "@routeflow/pricing";`,
    }),
  });
  assert.equal(pkg.ok, false);
  const alias = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta("apps/web/lib/format.ts"),
    readPr: src({
      "apps/web/components/list-kit/ListShell.tsx": `import { fmt } from "@/lib/format";`,
    }),
  });
  assert.equal(alias.ok, false);
  const unrelated = verdict({
    lag: 43,
    paths: ["apps/web/components/list-kit/ListShell.tsx"],
    delta: delta("apps/web/lib/other.ts"),
    readPr: src({
      "apps/web/components/list-kit/ListShell.tsx": `import { fmt } from "@/lib/format";`,
    }),
  });
  assert.equal(unrelated.ok, true, unrelated.detail);
});

test("the overlap list names at most 8 pairs and says how many more", () => {
  const files = Array.from({ length: 12 }, (_, i) => `apps/api/src/orders/f${i}.ts`);
  const v = verdict({
    lag: 43,
    paths: ["apps/api/src/orders/orders.service.ts"],
    delta: delta(...files),
  });
  assert.equal(v.ok, false);
  assert.equal(v.overlaps.length, 12);
  assert.match(v.detail, /\+4 more/);
});

test("unitOf: api module, web route (groups skipped), components, packages, plain directory", () => {
  assert.equal(unitOf("apps/api/src/orders/orders.service.ts"), "apps/api/src/orders");
  assert.equal(unitOf("apps/api/src/orders/counter-sale/x.ts"), "apps/api/src/orders");
  assert.equal(unitOf("apps/api/src/main.ts"), "apps/api/src");
  assert.equal(
    unitOf("apps/web/app/(dashboard)/invoices/[id]/page.tsx"),
    "apps/web/app/(dashboard)/invoices",
  );
  assert.equal(
    unitOf("apps/web/components/list-kit/ListShell.tsx"),
    "apps/web/components/list-kit",
  );
  assert.equal(unitOf("apps/web/lib/format.ts"), "apps/web/lib");
  assert.equal(unitOf("packages/pricing/src/line.ts"), "packages/pricing");
  assert.equal(unitOf("scripts/fleet/merge-desk.mjs"), "scripts/fleet");
  assert.equal(unitOf("README.md"), ".");
});

test("importCandidates: relative, index, alias and package forms; comments and strings do not matter", () => {
  const c = importCandidates(
    "apps/api/src/orders/orders.service.ts",
    `import a from "../common/db-locks";\nconst b = require("./helper");\nawait import("./lazy");\nimport "@routeflow/types";\nimport x from "react";`,
  );
  assert.ok(c.some((s) => s.includes("apps/api/src/common/db-locks")));
  assert.ok(c.some((s) => s.includes("apps/api/src/orders/helper")));
  assert.ok(c.some((s) => s.includes("apps/api/src/orders/lazy")));
  assert.ok(c.some((s) => s.startsWith("packages/types/")));
  assert.ok(!c.some((s) => s.includes("react")));
});
