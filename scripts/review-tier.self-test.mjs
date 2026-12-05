#!/usr/bin/env node
// Self-test for scripts/review-tier.mjs (T1-T6, M5, M7 and P1 of the R5 spec). Plain node; exit 1 on failure.
// Every case injects a fake git or gh runner: no repo, no network.
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { REVIEW_TIER_MODE, fastLane, main, tierOf } from "./review-tier.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
let passed = 0;
let failed = 0;
function check(name, got, want) {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : ` got ${JSON.stringify(got)} want ${JSON.stringify(want)}`}`,
  );
  if (ok) passed++;
  else failed++;
}

const src = (n, p) => ({ path: p, added: n, deleted: 0 });
function fakeGit(rows) {
  return (args) => {
    if (args[0] === "merge-base") return "BASE0000\n";
    if (args[0] === "ls-tree") return ""; // no base rules file: the judge checkout's rules apply
    if (args[0] === "diff" && args.includes("--name-status"))
      return rows.map((r) => `M\0${r.path}\0`).join("");
    if (args[0] === "diff" && args.includes("--numstat"))
      return rows.map((r) => `${r.added}\t${r.deleted}\t${r.path}\0`).join("");
    throw new Error(`unexpected git ${args.join(" ")}`);
  };
}
async function run(argv, deps) {
  const out = [];
  const err = [];
  const code = await main(argv, {
    log: { log: (s) => out.push(String(s)), error: (s) => err.push(String(s)) },
    ...deps,
  });
  return { code, out: out.join("\n"), err: err.join("\n") };
}
const tierFor = async (rows, extra = []) => {
  const r = await run(["--json", ...extra], { git: fakeGit(rows) });
  return { ...JSON.parse(r.out || "{}"), code: r.code };
};

check("dark mode", REVIEW_TIER_MODE, "dark");

const t1 = await tierFor([src(120, "apps/api/src/widgets/x.service.ts")]);
check("T1 120 amber lines is tier 2", [t1.tier, t1.code], [2, 0]);

const t2 = await run([], { git: fakeGit([src(30, "apps/api/src/invoices/a.ts")]) });
check(
  "T2 30 red lines is tier 1 and names the red path",
  [/^review-tier: 1 — /.test(t2.out), t2.out.includes("apps/api/src/invoices/a.ts"), t2.code],
  [true, true, 0],
);

const t3 = await run([], { git: fakeGit([src(450, "apps/web/components/x.tsx")]) });
check(
  "T3 450 amber lines is tier 1 by size",
  [t3.out.startsWith("review-tier: 1"), t3.out.includes("450 counted lines > 400")],
  [true, true],
);

const t4 = await run([], { git: fakeGit([src(900, "docs/guide.md")]) });
check(
  "T4 900 docs lines is tier 2, lead read",
  [t4.out.startsWith("review-tier: 2"), t4.out.includes("docs: lead read, no agent")],
  [true, true],
);

// M5: size exclusion applies to the count only; every path is classified
const t5 = await tierFor([src(300, "apps/web/components/x.tsx"), src(800, "package-lock.json")]);
check(
  "T5 lockfile counts 0 lines but is still red: tier 1",
  [t5.tier, t5.counted, String(t5.reason).includes("package-lock.json")],
  [1, 300, true],
);

// M7: lead read only when every file is outside apps/, packages/, scripts/, .github/
const e2e = await run([], { git: fakeGit([src(30, "apps/web/e2e/x.spec.ts")]) });
check(
  "M7 e2e-only is one PASS, not a lead read",
  [
    e2e.out.startsWith("review-tier: 2"),
    e2e.out.includes("one PASS"),
    e2e.out.includes("lead read"),
  ],
  [true, true, false],
);
const readme = await run([], { git: fakeGit([src(30, "packages/ui/README.md")]) });
check(
  "M7 a markdown file under packages/ is one PASS",
  [readme.out.startsWith("review-tier: 2"), readme.out.includes("lead read")],
  [true, false],
);

// Long red lists are capped at 5 paths plus "+N"
const many = await run([], {
  git: fakeGit(Array.from({ length: 7 }, (_, i) => src(1, `apps/api/src/invoices/a${i + 1}.ts`))),
});
check(
  "red list shows 5 paths and +2",
  [many.out.includes("a5.ts"), many.out.includes("a6.ts"), many.out.includes("+2")],
  [true, false, true],
);

check(
  "usage warns that --pr misses rename sources and caps at 100 files",
  /rename/.test((await run(["--nope"], {})).err),
  true,
);

const t6 = await tierFor([src(5, "apps/api/railway.toml")]);
check("T6 a black path is tier 1", [t6.tier, t6.cls], [1, "black"]);

// tierOf is the one rule
check(
  "tierOf boundary: exactly 400 amber lines is tier 2",
  tierOf({ cls: "amber", counted: 400, red: [] })?.tier,
  2,
);

// --pr reads gh files
const gh = () =>
  JSON.stringify({
    files: [{ path: "apps/api/src/billing/x.ts", additions: 10, deletions: 2 }],
  });
const pr = await run(["--pr", "12", "--json"], { gh });
const prJson = JSON.parse(pr.out || "{}");
check("--pr uses gh files", [prJson.tier, prJson.counted], [1, 12]);

// usage and dark failure
check("unknown flag exits 2", (await run(["--nope"], {})).code, 2);
check("--repo is gone: exits 2", (await run(["--repo", "x"], {})).code, 2);
const boom = await run([], {
  git: () => {
    throw new Error("no git");
  },
});
check("dark: a git failure exits 0", boom.code, 0);

// P1: one tier rule, built from the two existing helpers; no second rule anywhere under scripts/
const own = readFileSync(path.join(HERE, "review-tier.mjs"), "utf8");
const definers = readdirSync(HERE, { recursive: true })
  .map((f) => String(f).split(path.sep).join("/"))
  .filter((f) => f.endsWith(".mjs") && !f.includes(".self-test.") && !f.includes("node_modules/"))
  .filter((f) =>
    /export function tierOf\b|\bconst TIER\b/.test(readFileSync(path.join(HERE, f), "utf8")),
  );
check(
  "P1 imports classifyMax and countLines, no second tier rule",
  [/\bclassifyMax\b/.test(own), /\bcountLines\b/.test(own), /\bWARN_AT\b/.test(own), definers],
  [true, true, true, ["review-tier.mjs"]],
);

// R-2012: a screen or a money root is tier 1 at any size; a test or markdown file on those roots is not.
for (const [n, p_] of [
  ["screen", "apps/web/components/x.tsx"],
  ["web lib", "apps/web/lib/x.ts"],
  ["mobile", "apps/mobile/app/x.tsx"],
  ["money root", "apps/api/src/receivables/receivables-reader.ts"],
]) {
  const r = await tierFor([src(30, p_)]);
  check("R2012 30 lines on a " + n + " is tier 1, not FAST", [r.tier, r.fast], [1, false]);
}
const r2 = await tierFor([src(30, "apps/web/components/x.test.tsx")]);
check("R2012 a test file on a screen root is not made tier 1 by the root", r2.tier, 2);

// FAST lane (R-2011): an allow-list. Safe roots only, <= 40 lines, no money, screen or guard root.
const fastOf = async (rows) => {
  const r = await run(["--json"], { git: fakeGit(rows) });
  return JSON.parse(r.out || "{}");
};
const f1 = await fastOf([src(30, "docs/runbooks/x.md")]);
check("F1 30 lines of docs is FAST (tier 2)", [f1.fast, f1.tier], [true, 2]);
const f1b = await fastOf([src(20, "apps/api/src/x/x.service.spec.ts")]);
check("F1b a tests-only change is FAST", f1b.fast, true);
const f2 = await fastOf([src(41, "docs/runbooks/x.md")]);
check("F2 41 lines is not FAST", f2.fast, false);
check(
  "F3 lockfile lines are not counted",
  fastLane([src(40, "docs/x.md"), src(900, "package-lock.json")]).counted,
  40,
);
const notFast = [
  // R-2011 probes: 5-line edits that the first version called FAST.
  ["probe receivables-reader", "apps/api/src/receivables/receivables-reader.ts"],
  ["probe account-statement", "apps/api/src/customers/account-statement.service.ts"],
  ["probe open-balances", "apps/api/src/receivables/open-balances.ts"],
  ["probe counter.service", "apps/api/src/counter/counter.service.ts"],
  ["probe follow-up worklist", "apps/api/src/follow-up/worklist.service.ts"],
  ["probe demo-seed", "apps/api/scripts/demo-seed.js"],
  ["probe review-tier.mjs itself", "scripts/review-tier.mjs"],
  // money roots
  ["packages", "packages/pricing/src/a.ts"],
  ["invoices", "apps/api/src/invoices/a.ts"],
  ["credit-notes", "apps/api/src/credit-notes/a.ts"],
  ["vendor-bills", "apps/api/src/vendor-bills/a.ts"],
  ["estimates", "apps/api/src/estimates/a.ts"],
  ["billing", "apps/api/src/billing/a.ts"],
  ["payments", "apps/api/src/payments/a.ts"],
  ["ledger", "apps/api/src/ledger/a.ts"],
  ["orders", "apps/api/src/orders/order-totals.ts"],
  ["a test inside a money root", "apps/api/src/invoices/a.spec.ts"],
  ["auth", "apps/api/src/auth/a.ts"],
  ["permissions", "apps/api/src/permissions/a.ts"],
  ["tenancy", "apps/api/src/tenancy/a.ts"],
  ["prisma schema", "apps/api/prisma/schema/finance.prisma"],
  ["migration", "apps/api/prisma/migrations/2026_x/migration.sql"],
  // screen roots
  ["web app", "apps/web/app/(x)/page.tsx"],
  ["web components", "apps/web/components/x.tsx"],
  ["web lib", "apps/web/lib/x.ts"],
  ["packages/ui", "packages/ui/src/x.tsx"],
  ["mobile", "apps/mobile/app/x.tsx"],
  // guard and gate scripts, CI
  ["workflow", ".github/workflows/ci.yml"],
  ["prod guard hook", ".claude/hooks/stop.mjs"],
  ["risk-class", "scripts/risk-class.mjs"],
  ["gated-merge", "scripts/gated-merge.sh"],
  ["fact-check", "scripts/fact-check.mjs"],
  // a root nobody named is never FAST
  ["unnamed api root", "apps/api/src/widgets/widget.service.ts"],
  ["unnamed scripts root", "scripts/lib/helper.mjs"],
];
for (const [n, path_] of notFast) {
  const r = await fastOf([src(5, path_)]);
  check("F4 not FAST: " + n, [r.fast, r.tier >= 1], [false, true]);
}
const f5 = await fastOf([src(5, "docs/x.md"), src(5, "apps/web/components/x.tsx")]);
check("F5 one deny file spoils a docs PR", f5.fast, false);
const f6 = await run(["12"], {
  gh: () => JSON.stringify({ files: [{ path: "docs/a.md", additions: 3, deletions: 1 }] }),
});
check(
  "F6 positional PR number reads gh and prints FAST",
  /review-tier: 2 — FAST/.test(f6.out),
  true,
);

console.log(`review-tier self-test: ${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
