import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";

/**
 * `npm run train:precheck` is the ONE command a train coordinator runs before the full verify, so no pre-check is
 * ever a hand-picked spec list again (W31: api-error-codes-parity was left out of one and cost 40 minutes). This pins
 * what the command runs. It reads only its own plan (`--dry-run`), so it never starts tsc or jest.
 */
const REPO_ROOT = path.resolve(__dirname, "../../../..");
// eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
const { scrubbedGitEnv } = require("../../../../scripts/lib/scrubbed-git-env.cjs") as {
  scrubbedGitEnv: () => NodeJS.ProcessEnv;
};
const SCRIPT = path.join(REPO_ROOT, "scripts", "train-precheck.mjs");

function dryRun(): string {
  const r = spawnSync(process.execPath, [SCRIPT, "--dry-run"], {
    encoding: "utf8",
    cwd: REPO_ROOT,
  });
  expect(r.status).toBe(0);
  return r.stdout;
}

describe("train-precheck.mjs", () => {
  it("is wired as `npm run train:precheck`", () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    expect(pkg.scripts["train:precheck"]).toBe("node scripts/train-precheck.mjs");
  });

  it("runs tsc, then the derived repo-truth lane of every workspace, then the named gates", () => {
    const out = dryRun();
    const tsc = out.indexOf("check-types");
    const lane = out.indexOf("test:repo-truth");
    const gates = out.indexOf("== train pre-check: named gates");
    expect(tsc).toBeGreaterThan(-1);
    expect(lane).toBeGreaterThan(tsc);
    expect(gates).toBeGreaterThan(lane);
  });

  it("names enum parity, permission-coverage and the size ratchet's lane, with no hand-picked spec list", () => {
    const out = dryRun();
    expect(out).toContain("enum-parity");
    expect(out).toContain("permission-coverage");
    // the size ratchet rides the repo-truth lane (jest.repo-truth.config.js), which the lane step runs whole
    expect(out).toContain("turbo run test:repo-truth");
    // the cross-workspace specs are NOT listed here: they come from the derivation, in that same lane
    expect(out).not.toContain("api-error-codes-parity");
  });

  it("prints the train facts first, dark: the merge-base count, and a red fact never changes the exit (#3999, #3977)", () => {
    const out = dryRun(); // dryRun() asserts exit 0
    const facts = out.indexOf("== train facts (dark) ==");
    expect(facts).toBeGreaterThan(-1);
    expect(out).toMatch(/merge bases: (\d+|unknown)/);
    expect(facts).toBeLessThan(out.indexOf("== train pre-check: tsc"));
    // a member list that is not PR numbers is refused before anything runs
    const bad = spawnSync(process.execPath, [SCRIPT, "--dry-run", "--members", "abc"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    expect(bad.status).not.toBe(0);
    expect(bad.stderr).toContain("not a PR number");
    // every token up to the next flag is a member, so a bad second token is read too, never dropped
    const spaced = spawnSync(process.execPath, [SCRIPT, "--members", "4101", "abc", "--dry-run"], {
      encoding: "utf8",
      cwd: REPO_ROOT,
    });
    expect(spaced.status).toBe(2);
    expect(spaced.stderr).toContain('"abc" is not a PR number');
    // the base line (sha + date) needs an origin/master ref, which a CI checkout of a stacked PR does not have: it
    // is pinned on fixture repos below, never on whatever clone this spec happens to run in
  });

  it("every workspace that defines test:repo-truth is reached by `turbo run test:repo-truth` (no --filter)", () => {
    const out = dryRun();
    const line = out.split("\n").find((l) => l.includes("turbo run test:repo-truth")) ?? "";
    expect(line).not.toContain("--filter");
  });
});

describe("train-precheck.mjs: pins found by rule, gates that cannot vanish", () => {
  const os = require("os") as typeof import("os");
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));

  /** A tiny monorepo: api (with the named gates, optionally minus some) plus web and mobile. */
  function fixture(opts: { skipGates?: string[]; files?: Record<string, string> } = {}): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "precheck-"));
    dirs.push(root);
    const put = (rel: string, text: string) => {
      fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    };
    put("package.json", JSON.stringify({ workspaces: ["apps/*", "packages/*"] }));
    for (const ws of ["apps/api", "apps/web", "apps/mobile"]) put(`${ws}/package.json`, "{}");
    for (const gate of ["enum-parity", "addon-gate-registry", "no-bare-cron"]) {
      if (!(opts.skipGates ?? []).includes(gate)) put(`apps/api/src/common/${gate}.spec.ts`, "");
    }
    for (const [rel, text] of Object.entries(opts.files ?? {})) put(rel, text);
    return root;
  }

  function precheck(root: string): { status: number | null; out: string } {
    const r = spawnSync(process.execPath, [SCRIPT, "--dry-run", "--root", root], {
      encoding: "utf8",
      cwd: REPO_ROOT,
      env: scrubbedGitEnv(), // a hook's GIT_DIR must not re-point the fixture's git at the real repo (B420)
    });
    return { status: r.status, out: r.stdout };
  }

  /** The fixture tree as a one-commit git repo, with or without an origin/master ref (the stacked-PR CI shape). */
  function gitFixture(withBase: boolean): string {
    const root = fixture();
    const git = (...args: string[]) => {
      const r = spawnSync("git", args, { cwd: root, encoding: "utf8", env: scrubbedGitEnv() });
      expect(r.status).toBe(0);
    };
    git("init", "-q");
    git("add", ".");
    git(
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "-q",
      "-m",
      "x",
    );
    if (withBase) git("update-ref", "refs/remotes/origin/master", "HEAD");
    return root;
  }

  it("runs every *.pin.spec.ts / *.pin.test.ts of EVERY workspace, with that workspace's own jest", () => {
    const out = dryRun();
    expect(out).toContain("== train pre-check: repo pins apps/api ==");
    expect(out).toContain("== train pre-check: repo pins apps/web ==");
    expect(out).toContain("== train pre-check: repo pins apps/mobile ==");
    // the known repo-wide pins ride in the api step beside the rule-found ones
    expect(out).toContain("src/common/turbo-inputs.spec.ts");
    expect(out).toContain("src/billing/plan-key-writers.pin.spec.ts");
  });

  it("a pin a train member adds is run with no list edit (the W32 shape)", () => {
    const root = fixture({
      files: {
        "apps/api/src/money/new-money.pin.spec.ts": "",
        "apps/web/lib/new-copy.pin.test.ts": "",
        "apps/mobile/__tests__/new-mobile.pin.test.ts": "",
        "apps/web/lib/plain.test.ts": "",
      },
    });
    const { status, out } = precheck(root);
    expect(status).toBe(0);
    expect(out).toContain("src/money/new-money.pin.spec.ts");
    expect(out).toContain("lib/new-copy.pin.test.ts");
    expect(out).toContain("__tests__/new-mobile.pin.test.ts");
    expect(out).not.toContain("plain.test.ts");
  });

  it("a named gate that matches no spec FAILS the run instead of being skipped silently", () => {
    const { status, out } = precheck(fixture({ skipGates: ["no-bare-cron"] }));
    expect(status).toBe(1);
    expect(out).toContain("named gate no-bare-cron: matches NO spec");
    // the other gates still run: one run reports every red
    expect(out).toContain("enum-parity");
  });

  it("prints the base ref's sha and date first, so a stale merge-base count shows (#3999)", () => {
    const { status, out } = precheck(gitFixture(true));
    expect(status).toBe(0);
    expect(out).toMatch(/base: origin\/master at \S+ \(\S+\); run git fetch origin first/);
    expect(out).toContain("merge bases: 1 between HEAD and origin/master");
    expect(out).not.toContain("would hold");
  });

  it("a checkout with no origin/master (a stacked PR's CI) is an unknown, dark fact: it holds nothing and exits 0", () => {
    const { status, out } = precheck(gitFixture(false));
    expect(status).toBe(0);
    expect(out).toMatch(/merge bases: unknown \(/);
    expect(out).not.toContain("base: origin/master at");
    expect(out).toContain("== train facts: would hold (dark; TRAIN_FACTS=enforce fails the run)");
    // the steps still run: one red fact never drops a gate
    expect(out).toContain("== train pre-check: tsc ==");
  });

  it("only a gate that is listed as arriving is skipped, loudly, with its PR", () => {
    const { status, out } = precheck(fixture());
    expect(status).toBe(0);
    expect(out).toContain(
      "named gate permission-coverage: no spec on this tree yet, skipped until #3799 lands",
    );
  });

  it("no longer passes --passWithNoTests to the named gates", () => {
    expect(fs.readFileSync(SCRIPT, "utf8")).not.toMatch(/"--passWithNoTests"/);
  });
});
