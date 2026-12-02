// code-map-job.test.mjs: the code-map generator (scripts/code-map-gen.mjs) and its fleet job. Plain node --test.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  buildAll,
  classify,
  extractExports,
  generate,
  paramNames,
  slugOf,
  stampMeta,
} from "../code-map-gen.mjs";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  alertFile,
  decide,
  main,
  prTitle,
  realDeps,
  runJob,
  stateFile,
  writeLive,
} from "./code-map-job.mjs";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "code-map-"));

// ---- extraction ---------------------------------------------------------------------------------

test("extractExports: functions, arrows, consts, types, re-exports; comments and strings ignored", () => {
  const src = [
    "export function getTierPrice(product: P, tier?: string): number { return 1; }",
    "export const roundMoney = (n: number, { places }: Opts = {}) => n;",
    "export const one = async x => x;",
    "export const LIMIT = 5;",
    "export interface Foo { a: string }",
    "export type Bar = { b: number };",
    "export enum Kind { A, B }",
    "export { a as b, c } from './x';",
    "export * from './y';",
    "export default function () {}",
    "// export function commentedOut() {}",
    "const s = 'export function inString() {}';",
  ].join("\n");
  const { exports } = extractExports(src);
  assert.deepEqual(exports, [
    "getTierPrice(product, tier?)",
    "roundMoney(n, {…})",
    "one(x)",
    "LIMIT",
    "interface Foo",
    "type Bar",
    "enum Kind",
    "{b, c} from ./x",
    "* from ./y",
    "default()",
  ]);
});

test("extractExports: class public methods only, Nest routes with multi-line and object decorators", () => {
  const src = `
@Controller("orders")
export class OrdersController {
  constructor(private readonly svc: Svc) {}

  @Get()
  @Roles(
    UserRole.ADMIN,
    UserRole.OPERATOR,
  )
  findAll(@Query() query: Q, @CurrentUser() user: U) {
    if (x) { return 1; }
    return this.svc.list(query);
  }

  @Post(":id/sell")
  @Throttle({ default: { limit: 5, ttl: 60 } })
  async sell(@Param("id") id: string, @Body() dto: SellDto): Promise<void> {}

  private helper(a: number) { return a; }
  static make(): OrdersController { return null as never; }
}`;
  const { exports, routes } = extractExports(src);
  assert.deepEqual(exports, [
    "OrdersController{findAll(query, user), sell(id, dto), static make()}",
  ]);
  assert.deepEqual(routes, ["GET /orders findAll", "POST /orders/:id/sell sell"]);
});

test("paramNames strips decorators, modifiers, types and destructuring", () => {
  assert.equal(
    paramNames("@Param('id') id: string, { a, b }: X, ...rest: Y[]"),
    "id, {…}, ...rest",
  );
  assert.equal(
    paramNames("private readonly prisma: PrismaService, opts?: { a: Map<string, number> }"),
    "prisma, opts?",
  );
  assert.equal(paramNames(""), "");
});

test("classify: source only (no specs, tests, fixtures, public, dist); module per area", () => {
  assert.deepEqual(classify("apps/api/src/orders/order-stock.ts"), {
    area: "api",
    module: "orders",
  });
  assert.deepEqual(classify("apps/api/src/main.ts"), { area: "api", module: "_root" });
  assert.deepEqual(classify("apps/web/app/(dashboard)/orders/page.tsx"), {
    area: "web",
    module: "app/(dashboard)",
  });
  assert.deepEqual(classify("apps/web/lib/api-client.ts"), { area: "web", module: "lib" });
  assert.deepEqual(classify("packages/pricing/src/tier-pricing.ts"), {
    area: "packages",
    module: "pricing",
  });
  for (const f of [
    "apps/api/src/orders/orders.service.spec.ts",
    "apps/api/src/orders/testing/oversell-harness.ts",
    "apps/web/public/site/x.js",
    "apps/web/e2e/a.ts",
    "apps/api/prisma/schema/sales.prisma",
    "apps/api/scripts/demo-seed.js",
    "packages/types/index.d.ts",
  ])
    assert.equal(classify(f), null, f);
  assert.equal(slugOf("app/(dashboard)"), "app-dashboard");
});

// ---- generation ---------------------------------------------------------------------------------

const FILES = new Map([
  ["apps/api/src/orders/order-stock.ts", "export function decrementStockForSale(deps, tx) {}"],
  ["apps/api/src/orders/orders.service.spec.ts", "export const notMe = 1;"],
  ["apps/api/src/brand-new/thing.ts", "export const thing = () => 1;"],
  ["packages/pricing/src/tier-pricing.ts", "export function getTierPrice(product, tier) {}"],
]);
const HAND = new Map([[".claude/code-map/api.md", "see `src/orders/` for order stock"]]);

test("generate: deterministic, one part per module, README, and NEEDS-PROSE flags unmapped modules", () => {
  const a = generate({ files: FILES, handDocs: HAND, sha: "a".repeat(40) });
  const b = generate({ files: new Map([...FILES].reverse()), handDocs: HAND, sha: "a".repeat(40) });
  assert.deepEqual([...a.outputs], [...b.outputs], "input order never changes the bytes");
  assert.deepEqual([...a.outputs.keys()].sort(), [
    ".claude/code-map/generated/NEEDS-PROSE.md",
    ".claude/code-map/generated/README.md",
    ".claude/code-map/generated/api/brand-new.md",
    ".claude/code-map/generated/api/orders.md",
    ".claude/code-map/generated/packages/pricing.md",
  ]);
  const orders = a.outputs.get(".claude/code-map/generated/api/orders.md");
  assert.match(
    orders,
    /`apps\/api\/src\/orders\/order-stock.ts`: `decrementStockForSale\(deps, tx\)`/,
  );
  assert.doesNotMatch(orders, /notMe/);
  const prose = a.outputs.get(".claude/code-map/generated/NEEDS-PROSE.md");
  assert.match(prose, /apps\/api\/src\/brand-new\//);
  assert.doesNotMatch(prose, /src\/orders/);
  assert.equal(a.stats.files, 3);
  assert.equal(a.stats.needsProse, 2, "brand-new and pricing have no sentence");
});

// gitleaks' default generic-api-key rule (8.x): a keyword, a short gap, an assignment operator, then a value
// whose Shannon entropy is over 3.5. This copy is STRICTER than gitleaks (its stopword allowlist is left
// out), so output that passes here passes the required secrets-scan. Checked against auto PR #4765's 131
// files: it flags the 2 lines CI flagged, plus 3 that gitleaks' stopwords spare.
const GENERIC_API_KEY = new RegExp(
  String.raw`[\w.-]{0,50}?(?:access|auth|(?-i:[Aa]pi|API)|credential|creds|key|passw(?:or)?d|secret|token)` +
    String.raw`(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}` +
    String.raw`([\w.=-]{10,150}|[a-z0-9][a-z0-9+/]{11,}={0,3})(?:[\x60'"\s;]|\\[nr]|$)`,
  "gi",
);
const entropy = (s) => {
  const f = new Map();
  for (const c of s) f.set(c, (f.get(c) || 0) + 1);
  return [...f.values()].reduce((h, n) => h - (n / s.length) * Math.log2(n / s.length), 0);
};
const genericKeyHits = (text) =>
  text
    .split("\n")
    .flatMap((line, i) =>
      [...line.matchAll(GENERIC_API_KEY)]
        .filter((m) => entropy(m[1]) > 3.5)
        .map((m) => `${i + 1}: ${m[1]}`),
    );

test("generate: no generated text trips gitleaks generic-api-key (the secrets-scan false positive on #4765)", () => {
  // the rule copy is live: the old header shape is caught. It is assembled at runtime, because the
  // secrets-scan job scans this file's added lines too and a literal copy would trip the real rule.
  const dir = ["apps", "api", "src", "inventory"].join("/");
  const oldHeader = `# ${"a" + "pi"}: \`${dir}/\``;
  assert.deepEqual(genericKeyHits(oldHeader), [`1: ${dir}/`]);
  // module names whose header the old wording made high-entropy (inventory, regulated were flagged by CI)
  const files = new Map(
    ["inventory", "regulated", "authorizations", "bookkeeping", "documents"].map((m) => [
      `apps/api/src/${m}/${m}.service.ts`,
      `export function list${m.length}(tenantId, query) {}`,
    ]),
  );
  files.set("apps/web/lib/api/returns.ts", "export const refund = (id) => id;");
  files.set(
    "packages/pricing/src/tier-pricing.ts",
    "export function getTierPrice(product, tier) {}",
  );
  const { outputs } = generate({ files, handDocs: new Map(), sha: "a".repeat(40) });
  const hits = [...outputs].flatMap(([p, text]) => genericKeyHits(text).map((h) => `${p}:${h}`));
  assert.deepEqual(hits, []);
});

test("generate: a module bigger than the part cap splits, every part under 100,000 bytes", () => {
  const big = new Map();
  for (let i = 0; i < 2500; i++)
    big.set(
      `apps/api/src/huge/f${String(i).padStart(4, "0")}.ts`,
      `export function fn${i}(a, b, c) {}`,
    );
  const { outputs } = generate({ files: big, sha: "b".repeat(40) });
  const parts = [...outputs.keys()].filter((k) => k.includes("/api/huge"));
  assert.ok(parts.length >= 2, `${parts.length} parts`);
  for (const p of parts) assert.ok(Buffer.byteLength(outputs.get(p)) < 100_000, p);
});

const STAMP_ARGS = {
  sha: "c".repeat(40),
  stats: { files: 3, modules: 2, parts: 2, needsProse: 1 },
  now: "2026-12-01T00:00:00.000Z",
};

test("stampMeta writes only its generated block and keeps hand-written fields", () => {
  const hand = {
    mappedSha: "770a8a2465",
    generatedAt: "2026-11-30T00:00:00Z",
    notes: "hand",
    areas: ["api"],
  };
  const out = JSON.parse(stampMeta(JSON.stringify(hand), STAMP_ARGS));
  assert.deepEqual(out.generated, {
    sha: "cccccccccc",
    generatedAt: "2026-12-01T00:00:00.000Z",
    files: 3,
    modules: 2,
    parts: 2,
    needsProse: 1,
  });
  const { generated, ...rest } = out;
  assert.deepEqual(rest, hand);
});

// mappedSha means "hand notes reviewed to here": only a hand landing (validate-code-map --stamp)
// moves it. A generator write would satisfy the STALE gate for notes nobody reviewed.
test("stampMeta never touches mappedSha (present, absent, broken _meta.json)", () => {
  const present = JSON.parse(stampMeta('{ "mappedSha": "770a8a2465" }', STAMP_ARGS));
  assert.equal(present.mappedSha, "770a8a2465");
  for (const text of ["{}", "not json"]) {
    const out = JSON.parse(stampMeta(text, STAMP_ARGS));
    assert.equal(Object.hasOwn(out, "mappedSha"), false, text);
    assert.equal(out.generated.sha, "cccccccccc", text);
  }
});

// ---- the job ------------------------------------------------------------------------------------

test("decide: the live copy follows every master move; the PR push waits for the gap", () => {
  const now = Date.parse("2026-12-01T10:00:00Z");
  const v = (master, state, minGapMin) => {
    const d = decide({ master, state, now, minGapMin });
    return [d.local, d.push];
  };
  assert.deepEqual(v(null, {}), [false, false]);
  const done = { lastMaster: "m1", lastPushedMaster: "m1" };
  assert.deepEqual(v("m1", done), [false, false]);
  assert.match(decide({ master: "m1", state: done, now }).line, /unchanged/);
  assert.deepEqual(v("m2", done), [true, true]);
  const recent = { ...done, lastPushAt: "2026-12-01T09:30:00Z" };
  assert.deepEqual(v("m2", recent, 60), [true, false]);
  // later run, same master, gap now passed: push without rewriting the live copy
  const live = { ...recent, lastMaster: "m2" };
  assert.match(decide({ master: "m2", state: live, now, minGapMin: 60 }).line, /PR batched/);
  assert.deepEqual(v("m2", { ...live, lastPushAt: "2026-12-01T08:59:00Z" }, 60), [false, true]);
});

const sh = (cwd, ...args) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: scrubbedGitEnv(),
  }).trim();

function fixtureRepo() {
  const root = tmp();
  const origin = path.join(root, "origin.git");
  const work = path.join(root, "work");
  sh(root, "init", "-q", "--bare", "-b", "master", origin);
  sh(root, "init", "-q", "-b", "master", work);
  sh(work, "config", "user.email", "bot@example.invalid");
  sh(work, "config", "user.name", "bot");
  sh(work, "config", "core.hooksPath", "no-hooks");
  sh(work, "remote", "add", "origin", origin);
  const write = (p, t) => {
    fs.mkdirSync(path.dirname(path.join(work, p)), { recursive: true });
    fs.writeFileSync(path.join(work, p), t);
  };
  write(
    "apps/api/src/orders/order-stock.ts",
    "export function decrementStockForSale(deps, tx) {}\n",
  );
  write(".claude/code-map/_meta.json", '{\n  "mappedSha": "0000000000",\n  "notes": "hand"\n}\n');
  write(".claude/code-map/api.md", "orders live in `src/orders/`\n");
  sh(work, "add", ".");
  sh(work, "commit", "-q", "-m", "init");
  sh(work, "push", "-q", "origin", "master");
  sh(work, "fetch", "-q", "origin");
  return { work, origin, write };
}

function fakeGh({ seed = [] } = {}) {
  const calls = [];
  const prs = [...seed]; // { number, headRefName, state, comments: [] }
  let next = 4999;
  const flag = (args, name) => args[args.indexOf(name) + 1];
  return {
    calls,
    prs,
    gh: (args) => {
      calls.push(args.slice(0, 2).join(" "));
      if (args[1] === "list")
        return JSON.stringify(
          prs
            .filter((p) => p.state === "open")
            .map((p) => ({ number: p.number, headRefName: p.headRefName })),
        );
      if (args[1] === "create") {
        const pr = {
          number: next++,
          headRefName: flag(args, "--head"),
          state: "open",
          comments: [],
        };
        prs.push(pr);
        return `https://github.com/acme/repo/pull/${pr.number}\n`;
      }
      if (args[1] === "close") {
        const pr = prs.find((p) => p.number === Number(args[2]));
        pr.state = "closed";
        pr.comments.push(flag(args, "--comment"));
        return "";
      }
      return "";
    },
  };
}

test("runJob end to end: each refresh is ONE commit on master on a fresh branch + a new PR; the previous bot PR is closed, nothing deleted or forced", async () => {
  const { work, origin, write } = fixtureRepo();
  const dir = tmp();
  const fake = fakeGh();
  const leakScans = [];
  const deps = {
    ...realDeps(work),
    gh: fake.gh,
    node: (args) => leakScans.push(fs.readFileSync(args[2], "utf8")),
    build: (rev) => buildAll({ rev, cwd: work }),
  };
  const liveDir = path.join(tmp(), "live");
  const opts = { deps, dir, liveDir, repo: "acme/repo", minGapMin: 0, format: async (m) => m };

  const r1 = await runJob({ ...opts, now: Date.parse("2026-12-01T00:00:00Z") });
  assert.equal(r1.ok, true, r1.line);
  assert.match(r1.line, /PR #4999/);
  assert.deepEqual(fake.calls, ["pr list", "pr create"]);
  assert.equal(leakScans.length, 1);
  assert.match(leakScans[0], /docs\(code-map\): auto-refresh to/);
  const master1 = sh(work, "rev-parse", "origin/master");
  const branch1 = `docs/code-map-auto-${master1.slice(0, 10)}`;
  assert.equal(fake.prs[0].headRefName, branch1);
  const head1 = sh(origin, "rev-parse", `refs/heads/${branch1}`);
  assert.equal(
    sh(work, "log", "-1", "--format=%P", head1),
    master1,
    "one commit straight on master",
  );
  assert.deepEqual(sh(work, "diff", "--name-only", master1, head1).split("\n").sort(), [
    ".claude/code-map/_meta.json",
    ".claude/code-map/generated/NEEDS-PROSE.md",
    ".claude/code-map/generated/README.md",
    ".claude/code-map/generated/api/orders.md",
  ]);
  // the live copy: same generated files, no _meta stamp, LIVE.json names the sha
  assert.deepEqual(fs.readdirSync(liveDir).sort(), [
    "LIVE.json",
    "NEEDS-PROSE.md",
    "README.md",
    "api",
  ]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(liveDir, "LIVE.json"), "utf8")).sha, master1);
  assert.equal(
    fs.readFileSync(path.join(liveDir, "api", "orders.md"), "utf8").trimEnd(),
    sh(work, "show", `${head1}:.claude/code-map/generated/api/orders.md`),
  );
  const meta = JSON.parse(sh(work, "show", `${head1}:.claude/code-map/_meta.json`));
  assert.equal(meta.generated.sha, master1.slice(0, 10));
  assert.equal(meta.mappedSha, "0000000000", "the auto PR never moves the hand-notes sha");
  assert.equal(meta.notes, "hand");

  // same master again: nothing to do
  const r2 = await runJob({ ...opts, now: Date.parse("2026-12-01T01:00:00Z") });
  assert.match(r2.line, /unchanged/);

  // master moves with a new export: a NEW branch off the new master, a new PR, the old PR closed
  write(
    "apps/api/src/orders/order-stock.ts",
    "export function decrementStockForSale(deps, tx) {}\nexport const settle = (a) => a;\n",
  );
  sh(work, "commit", "-q", "-am", "feat: settle");
  sh(work, "push", "-q", "origin", "master");
  sh(work, "fetch", "-q", "origin");
  const r3 = await runJob({ ...opts, now: Date.parse("2026-12-01T05:00:00Z") });
  assert.equal(r3.ok, true, r3.line);
  const master2 = sh(work, "rev-parse", "origin/master");
  const branch2 = `docs/code-map-auto-${master2.slice(0, 10)}`;
  assert.notEqual(branch2, branch1);
  const head2 = sh(origin, "rev-parse", `refs/heads/${branch2}`);
  assert.equal(sh(work, "log", "-1", "--format=%P", head2), master2, "master is the ONLY parent");
  assert.ok(
    !sh(work, "rev-list", head2).split("\n").includes(head1),
    "the old bot commit is not in the new branch's history",
  );
  assert.match(
    sh(work, "show", `${head2}:.claude/code-map/generated/api/orders.md`),
    /settle\(a\)/,
  );
  assert.deepEqual(fake.calls.slice(-3), ["pr list", "pr create", "pr close"]);
  assert.equal(fake.prs[0].state, "closed");
  assert.deepEqual(fake.prs[0].comments, ["superseded by #5000"]);
  assert.equal(fake.prs[1].state, "open");
  assert.equal(
    sh(origin, "rev-parse", `refs/heads/${branch1}`),
    head1,
    "the old branch is left alone",
  );
  assert.equal(JSON.parse(fs.readFileSync(stateFile(dir), "utf8")).pr, 5000);

  // a master move that changes no export: no push, no PR call
  write("apps/api/src/orders/notes.txt", "not code\n");
  sh(work, "add", ".");
  sh(work, "commit", "-q", "-m", "docs: notes");
  sh(work, "push", "-q", "origin", "master");
  sh(work, "fetch", "-q", "origin");
  const before = fake.calls.length;
  const r4 = await runJob({ ...opts, now: Date.parse("2026-12-01T09:00:00Z") });
  assert.match(r4.line, /already (current|holds)/);
  assert.equal(fake.calls.length, before);
});

test("runJob: the legacy docs/code-map-auto PR (with its old history) is closed as superseded by the first fresh PR", async () => {
  const { work } = fixtureRepo();
  const fake = fakeGh({
    seed: [
      { number: 4765, headRefName: "docs/code-map-auto", state: "open", comments: [] },
      { number: 4801, headRefName: "feat/unrelated", state: "open", comments: [] },
    ],
  });
  const deps = {
    ...realDeps(work),
    gh: fake.gh,
    node: () => "",
    build: (rev) => buildAll({ rev, cwd: work }),
  };
  const r = await runJob({
    deps,
    dir: tmp(),
    liveDir: path.join(tmp(), "live"),
    repo: "acme/repo",
    minGapMin: 0,
    format: async (m) => m,
    now: Date.parse("2026-12-01T00:00:00Z"),
  });
  assert.equal(r.ok, true, r.line);
  const byNo = Object.fromEntries(fake.prs.map((p) => [p.number, p]));
  assert.equal(byNo[4765].state, "closed");
  assert.deepEqual(byNo[4765].comments, ["superseded by #4999"]);
  assert.equal(byNo[4801].state, "open", "a PR that is not a bot branch is never touched");
});

test("runJob: a re-run after a failed PR call reuses the pushed branch (no second push, no duplicate PR)", async () => {
  const { work, origin } = fixtureRepo();
  const fake = fakeGh();
  let failCreate = true;
  const gh = (args) => {
    if (args[1] === "create" && failCreate) {
      failCreate = false;
      throw new Error("gh: network");
    }
    return fake.gh(args);
  };
  const deps = {
    ...realDeps(work),
    gh,
    node: () => "",
    build: (rev) => buildAll({ rev, cwd: work }),
  };
  const opts = {
    deps,
    dir: tmp(),
    liveDir: path.join(tmp(), "live"),
    repo: "acme/repo",
    minGapMin: 0,
    format: async (m) => m,
  };
  await assert.rejects(runJob({ ...opts, now: Date.parse("2026-12-01T00:00:00Z") }), /network/);
  const master = sh(work, "rev-parse", "origin/master");
  const branch = `docs/code-map-auto-${master.slice(0, 10)}`;
  const pushed = sh(origin, "rev-parse", `refs/heads/${branch}`);
  const r = await runJob({ ...opts, now: Date.parse("2026-12-01T00:10:00Z") });
  assert.equal(r.ok, true, r.line);
  assert.equal(
    sh(origin, "rev-parse", `refs/heads/${branch}`),
    pushed,
    "the branch was not pushed twice",
  );
  assert.equal(fake.prs.filter((p) => p.state === "open").length, 1);
});

test("runJob: a leak-check hit stops everything before git or GitHub", async () => {
  const { work, origin } = fixtureRepo();
  const fake = fakeGh();
  const deps = {
    ...realDeps(work),
    gh: fake.gh,
    node: () => {
      const e = new Error("hit");
      e.status = 1;
      throw e;
    },
    build: (rev) => buildAll({ rev, cwd: work }),
  };
  await assert.rejects(
    runJob({
      deps,
      dir: tmp(),
      liveDir: path.join(tmp(), "live"),
      repo: "acme/repo",
      minGapMin: 0,
      format: async (m) => m,
    }),
    /leak-check refused/,
  );
  assert.deepEqual(fake.calls, []);
  assert.equal(sh(origin, "branch", "--list", "docs/code-map-auto*"), "");
});

test("runJob: inside the gap the live copy moves with master and nothing is pushed", async () => {
  const { work, origin, write } = fixtureRepo();
  const dir = tmp();
  const liveDir = path.join(tmp(), "live");
  const fake = fakeGh();
  const deps = {
    ...realDeps(work),
    gh: fake.gh,
    node: () => "",
    build: (rev) => buildAll({ rev, cwd: work }),
  };
  const opts = { deps, dir, liveDir, repo: "acme/repo", minGapMin: 60, format: async (m) => m };
  await runJob({ ...opts, now: Date.parse("2026-12-01T00:00:00Z") });
  const pushed = sh(origin, "branch", "--list", "docs/code-map-auto*");
  assert.equal(pushed.split("\n").length, 1);
  write(
    "apps/api/src/orders/order-stock.ts",
    "export function decrementStockForSale(deps, tx) {}\nexport const later = (z) => z;\n",
  );
  sh(work, "commit", "-q", "-am", "feat: later");
  sh(work, "push", "-q", "origin", "master");
  sh(work, "fetch", "-q", "origin");
  const calls = fake.calls.length;
  const r = await runJob({ ...opts, now: Date.parse("2026-12-01T00:10:00Z") });
  assert.match(r.line, /live map 3 files; PR batched \(gap 60 min\)/);
  assert.match(fs.readFileSync(path.join(liveDir, "api", "orders.md"), "utf8"), /later\(z\)/);
  assert.equal(sh(origin, "branch", "--list", "docs/code-map-auto*"), pushed);
  assert.equal(fake.calls.length, calls);
  // --no-push never pushes, even when the gap has passed
  const n = await runJob({ ...opts, noPush: true, now: Date.parse("2026-12-01T05:00:00Z") });
  assert.match(n.line, /live map current \(--no-push\)/);
  assert.equal(sh(origin, "branch", "--list", "docs/code-map-auto*"), pushed);
  // an hour later the same master is pushed, without rewriting the live copy again
  const r2 = await runJob({ ...opts, now: Date.parse("2026-12-01T01:01:00Z") });
  assert.match(r2.line, /pushed/);
  assert.doesNotMatch(r2.line, /live map/);
  assert.equal(
    sh(origin, "branch", "--list", "docs/code-map-auto*").split("\n").length,
    2,
    "a new fresh branch, the old one kept",
  );
});

test("main: every not-ok result writes the alert, not only a throw (R-687 item 1)", async () => {
  const dir = tmp();
  const deps = {
    git: () => {
      throw new Error("fatal: bad revision 'origin/master'");
    },
  };
  const code = await main(["--no-push"], { dir, deps, liveDir: tmp(), repo: "acme/repo" });
  assert.equal(code, 1);
  assert.match(
    fs.readFileSync(alertFile(dir), "utf8"),
    /code-map refresh failed: .*origin\/master unreadable/,
  );
});

test("jobs.json: a killed or timed-out code-map run turns ops-health red (redOnFail)", () => {
  const jobs = JSON.parse(fs.readFileSync(new URL("./jobs.json", import.meta.url), "utf8"));
  const row = (jobs.jobs || jobs).find((j) => j.id === "code-map-refresh");
  assert.equal(row.redOnFail, true);
});

test("writeLive refuses a non-empty dir with no LIVE.json and never deletes its files (R-687 item 2)", () => {
  const liveDir = tmp();
  fs.writeFileSync(path.join(liveDir, "notes.txt"), "mine\n");
  const outputs = new Map([[".claude/code-map/generated/README.md", "# map\n"]]);
  assert.throws(
    () => writeLive(liveDir, outputs, { sha: "abc", stats: {}, now: 0 }),
    /not a live code-map dir/,
  );
  assert.equal(fs.readFileSync(path.join(liveDir, "notes.txt"), "utf8"), "mine\n");
  assert.equal(fs.existsSync(path.join(liveDir, "README.md")), false);
  // an empty dir, or one this job owns (LIVE.json), is fine; stale generated files still go
  const fresh = tmp();
  assert.equal(writeLive(fresh, outputs, { sha: "abc", stats: {}, now: 0 }), 1);
  fs.writeFileSync(path.join(fresh, "old.md"), "stale\n");
  writeLive(fresh, outputs, { sha: "def", stats: {}, now: 0 });
  assert.equal(fs.existsSync(path.join(fresh, "old.md")), false);
});

test("prTitle is a conventional docs commit", () => {
  assert.equal(prTitle("0123456789abcdef"), "docs(code-map): auto-refresh to 0123456789");
});
