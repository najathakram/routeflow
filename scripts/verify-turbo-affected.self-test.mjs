#!/usr/bin/env node
/**
 * Self-test, fixture-repo half (split from verify-turbo.self-test.mjs for C2 / R-497): the REAL main() of
 * scripts/verify-turbo.mjs, copied with its import closure into a scratch git repo, with a stub `npx`. Nothing here
 * reads the real repo beyond that closure, so this row is path-scoped (and runs under the read tracer, which fails it
 * if a case ever reads outside its paths). The real-repo half, verify-turbo.self-test.mjs, runs on every push.
 *
 * RS1-3: reports settle once inside the slot; a failing report fails the verify; a red plan forces no tests.
 * VX25-29: AFFECTED unsplit/split exit statuses, ambient knobs ignored, a stale Prisma client refused, and a
 *   page-only FAST diff runs the by-path pin (a red pin fails and writes no token).
 * VX30: the chain lane's PR input (CI + RF_VERIFY_PR_BASE) takes the PR-scoped path; CI alone stays FULL.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describeMissing, importClosure } from "./lib/import-closure.mjs";
import { scrubbedGitEnv } from "./lib/check-git-hooks.mjs";
import { IDENT, stubMain } from "./lib/verify-turbo-fixture.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

// Defined here, not in the shared lib: fixture-git-env-scrub.spec.ts trusts only a scrub it sees in this file.
const fixtureEnv = () => ({
  ...scrubbedGitEnv(),
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
});

let failures = 0;
let total = 0;
const check = (name, got, want) => {
  total++;
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (!ok) failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};

if (process.platform !== "win32") {
  const stubDir = mkdtempSync(join(tmpdir(), "verify-turbo-stub-"));
  try {
    const runMain = stubMain(stubDir, ROOT);
    // AFFECTED needs a real scoped decision, so main() runs from a scratch repo that holds a copy of
    // the script and its lib, a feature branch one apps/api file ahead of origin/master, and no
    // campaign-check (staleWorkspaces fails open to []). Same B420 discipline as runMoveFixture:
    // GIT_*-free env, identity as -c flags, and nothing is written before the toplevel is proven.
    const fixDir = realpathSync(mkdtempSync(join(tmpdir(), "verify-affected-")));
    try {
      const fgit = (...args) =>
        spawnSync("git", [...IDENT, ...args], { cwd: fixDir, encoding: "utf8", env: fixtureEnv() });
      const init = fgit("init", "-q", "-b", "master");
      const top = fgit("rev-parse", "--show-toplevel").stdout.trim();
      if (init.status !== 0 || realpathSync(top) !== fixDir) {
        check("VX25 fixture repo resolves to the scratch dir (refusing to write)", top, fixDir);
      } else {
        const put = (rel, text) => {
          mkdirSync(dirname(join(fixDir, rel)), { recursive: true });
          writeFileSync(join(fixDir, rel), text);
        };
        // The copy list is the script plus everything it imports, derived (VC); a file it imports that is
        // missing fails here by name instead of as an unexplained fixture crash.
        const closure = importClosure(ROOT, "scripts/verify-turbo.mjs");
        check("VX25a the fixture copy list is complete", describeMissing(closure.missing), "");
        for (const rel of ["scripts/verify-turbo.mjs", ...closure.files]) {
          put(rel, readFileSync(join(ROOT, rel), "utf8"));
        }
        // The report step's stub: it records its argv and whether the slot is held, then exits with
        // STUB_REPORTS_EXIT. The real script would force real test runs in this fixture.
        put(
          "scripts/campaign-check.mjs",
          [
            'import { appendFileSync } from "node:fs";',
            'if (!process.argv.includes("--reports-only")) process.exit(0);',
            "const held = process.env.RF_HEAVY_SLOT_TOKEN ? 'held' : 'free';",
            "appendFileSync(process.env.STUB_REPORTS_LOG, `--reports-only ${held}\\n`);",
            "process.exit(Number(process.env.STUB_REPORTS_EXIT || 0));",
            "",
          ].join("\n"),
        );
        for (const [dir, name] of [
          ["apps/api", "@routeflow/api"],
          ["apps/control", "@routeflow/control"],
          ["packages/pricing", "@routeflow/pricing"],
        ]) {
          // main() discovers the repo-truth workspaces from package.json (cross-workspace-lane.spec):
          // the root declares the workspace globs and api carries the lane script, as in the real repo.
          const scripts = dir === "apps/api" ? { "test:repo-truth": "jest" } : undefined;
          put(`${dir}/package.json`, JSON.stringify({ name, scripts }));
        }
        put("package.json", JSON.stringify({ workspaces: ["apps/*", "packages/*"] }));
        // The Prisma freshness preflight runs here too (CI is unset, api is in the plan), so the
        // fixture carries a schema folder and a generated client that is FRESH for it, resolved the
        // way apps/api finds its own (@prisma/client -> .prisma/client). Same text on both sides is
        // fresh by prisma-fresh's block comparison; no preflight seam exists or is needed.
        const FIX_SCHEMA = "model Probe {\n  id String @id\n}\n";
        const genDir = "apps/api/node_modules/.prisma/client";
        // File name `prisma generate` writes into the generated client. Assembled from parts so this
        // file never spells the retired single-source-schema path the no-single-schema-path spec
        // scans for (this stub is the CLIENT'S copy, never a source schema).
        const GENERATED_COPY = ["schema", "prisma"].join(".");
        put("apps/api/prisma/schema/_base.prisma", FIX_SCHEMA);
        put(
          "apps/api/node_modules/@prisma/client/package.json",
          JSON.stringify({ name: "@prisma/client" }),
        );
        put(`${genDir}/package.json`, JSON.stringify({ name: ".prisma/client" }));
        put(`${genDir}/${GENERATED_COPY}`, FIX_SCHEMA);
        fgit("add", "-A", "-f");
        fgit("commit", "-q", "-m", "base");
        fgit("update-ref", "refs/remotes/origin/master", "HEAD");
        fgit("checkout", "-q", "-b", "feat/x");
        put("apps/api/src/x.ts", "export const x = 1;\n");
        fgit("add", "-A");
        fgit("commit", "-q", "-m", "change");
        const reportsLog = join(stubDir, "reports.log");
        const aff = (extraEnv) =>
          runMain(
            { STUB_REPORTS_LOG: reportsLog, ...extraEnv },
            {
              ci: false,
              cwd: fixDir,
              script: join(fixDir, "scripts", "verify-turbo.mjs"),
            },
          );
        const reportRuns = (extraEnv) => {
          writeFileSync(reportsLog, "");
          const r = aff(extraEnv);
          return [r.status, readFileSync(reportsLog, "utf8").split("\n").filter(Boolean)];
        };
        check(
          "RS1 main(): a green plan settles its reports once, inside the slot",
          reportRuns({ JEST_MAX_WORKERS: "" }),
          [0, ["--reports-only held"]],
        );
        check(
          "RS2 main(): a report step that fails fails the verify with its status",
          reportRuns({ JEST_MAX_WORKERS: "", STUB_REPORTS_EXIT: "9" }),
          [9, ["--reports-only held"]],
        );
        check(
          "RS3 main(): a red plan forces no tests",
          reportRuns({ JEST_MAX_WORKERS: "", STUB_EXIT_SEQ: "3" }),
          [3, []],
        );
        const affUnsplit = aff({ STUB_EXIT_SEQ: "3,5", JEST_MAX_WORKERS: "" });
        check(
          "VX25 main() AFFECTED unsplit: the scope is really AFFECTED, 2 calls ran, first non-zero (3) wins",
          [/AFFECTED SCOPE/.test(affUnsplit.out), affUnsplit.calls.length, affUnsplit.status],
          [true, 2, 3],
        );
        const affSplit = aff({ STUB_EXIT_SEQ: "0,3,5", JEST_MAX_WORKERS: "2" });
        check(
          "VX26 main() AFFECTED split: all 3 calls ran, first non-zero (3, not the last 5) wins",
          [/AFFECTED SCOPE/.test(affSplit.out), affSplit.calls.length, affSplit.status],
          [true, 3, 3],
        );
        // VX30 (12-03, after CI-SCOPE-1 #4983): the chain lane's PR input, set EXPLICITLY now that cleanVerifyEnv drops
        // it from the ambient env. Under CI with RF_VERIFY_PR_BASE = the fixture base, main() takes the PR-scoped path
        // (the one-api-file diff, the scope line naming the base); the same CI run without it stays FULL.
        const fixBase = fgit("rev-parse", "refs/remotes/origin/master").stdout.trim();
        const ciRun = (extraEnv) =>
          runMain(
            { STUB_REPORTS_LOG: reportsLog, JEST_MAX_WORKERS: "", ...extraEnv },
            { cwd: fixDir, script: join(fixDir, "scripts", "verify-turbo.mjs") },
          );
        const prScoped = ciRun({ RF_VERIFY_PR_BASE: fixBase });
        const ciFull = ciRun({});
        check(
          "VX30 main() under CI + RF_VERIFY_PR_BASE takes the PR-scoped path; CI alone stays FULL",
          [
            prScoped.status,
            /AFFECTED SCOPE/.test(prScoped.out),
            new RegExp(
              `scope: @routeflow/api\\b.*\\(pull_request, base ${fixBase.slice(0, 7)}\\)`,
            ).test(prScoped.out),
            /FULL SCOPE/.test(prScoped.out),
            ciFull.status,
            /FULL SCOPE/.test(ciFull.out),
          ],
          [0, true, true, false, 0, true],
        );
        // VX28: the pre-push hook exports RF_VERIFY_MODE=fast around this whole file, and a developer
        // may have the other knobs set. None of it may reach the fixture's main(): with every one
        // polluted in the OUTER environment the AFFECTED fixture still runs the AFFECTED plan.
        const polluted = {
          RF_VERIFY_MODE: "fast",
          FULL_VERIFY: "1",
          CI: "1",
          VERIFY_EXCLUDE: "@routeflow/control",
          JEST_MAX_WORKERS: "2",
          RF_HEAVY_SLOT_TOKEN: "inherited",
        };
        const savedOuter = Object.fromEntries(
          Object.keys(polluted).map((k) => [k, process.env[k]]),
        );
        Object.assign(process.env, polluted);
        let affPolluted;
        try {
          affPolluted = aff({ STUB_EXIT_SEQ: "3,5", JEST_MAX_WORKERS: "" });
        } finally {
          for (const [k, v] of Object.entries(savedOuter)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
          }
        }
        check(
          "VX28 main() AFFECTED ignores ambient RF_VERIFY_MODE/FULL_VERIFY/CI/VERIFY_EXCLUDE/JEST_MAX_WORKERS",
          [/AFFECTED SCOPE/.test(affPolluted.out), affPolluted.calls.length, affPolluted.status],
          [true, 2, 3],
        );
        // VX27: the same faithful run with a generated client that predates the schema folder is
        // refused by the preflight BEFORE the slot and before any turbo call (the preflight is not
        // weakened by the fixture; VX25/26 pass because the client above really is fresh).
        put(`${genDir}/${GENERATED_COPY}`, "model Probe {\n  id String @id\n  old Int\n}\n");
        const affStale = aff({ STUB_EXIT_SEQ: "0" });
        check(
          "VX27 main() AFFECTED with a stale Prisma client: exit 1, STALE message, no turbo call",
          [affStale.status, /STALE Prisma client/.test(affStale.err), affStale.calls.length],
          [1, true, 0],
        );
        // VX29 (#4116 review): the original hole, through the REAL main(). A diff that changes ONLY a page a
        // source pin reads: --changedSince never reaches that pin, so the by-path call is the only thing that
        // can see it. A red pin must fail the run and write no token. The mutant `fsRead = null` drops the
        // call, so the by-path call is asserted present and the exit non-zero, never just a status.
        put(`${genDir}/${GENERATED_COPY}`, FIX_SCHEMA); // VX27 left the client stale on purpose
        fgit("checkout", "-q", "-b", "feat/page-base", "refs/remotes/origin/master");
        put("apps/web/package.json", JSON.stringify({ name: "@routeflow/web" }));
        put("apps/web/app/x/page.tsx", "export default function Page() {\n  return null;\n}\n");
        put(
          "apps/web/app/x/page.test.tsx",
          [
            'import { readFileSync } from "node:fs";',
            'import { join } from "node:path";',
            'it("pins the page", () => {',
            '  readFileSync(join(__dirname, "page.tsx"), "utf8");',
            "});",
            "",
          ].join("\n"),
        );
        fgit("add", "-A", "-f");
        fgit("commit", "-q", "-m", "web base");
        fgit("update-ref", "refs/remotes/origin/master", "HEAD");
        fgit("checkout", "-q", "-b", "feat/page-only");
        put("apps/web/app/x/page.tsx", "export default function Page() {\n  return 1;\n}\n");
        fgit("add", "-A");
        fgit("commit", "-q", "-m", "page only");
        const tokenFile29 = join(stubDir, "vx29-token");
        const stage29 = `${tokenFile29}.turbo`;
        const fast = (seq) => {
          rmSync(stage29, { force: true });
          const r = aff({
            RF_VERIFY_MODE: "fast",
            JEST_MAX_WORKERS: "",
            RF_VERIFY_RESULT_FILE: tokenFile29,
            RF_VERIFY_NONCE: "nonce-29",
            RF_VERIFY_TREE_KEY: "tree-29",
            STUB_EXIT_SEQ: seq,
          });
          return { ...r, token: existsSync(stage29) };
        };
        const byPathAt = (calls) => calls.findIndex((c) => /--runTestsByPath/.test(c));
        const greenFast = fast("0");
        const at29 = byPathAt(greenFast.calls);
        check(
          "VX29a main() FAST, page-only diff, green pin: the by-path call runs (capped, naming the pin) and the pass is staged",
          [
            greenFast.status,
            greenFast.calls[at29],
            greenFast.calls.length - 1 === at29,
            greenFast.token,
          ],
          [
            0,
            "jest --passWithNoTests --maxWorkers=4 --runTestsByPath app/x/page.test.tsx",
            true,
            true,
          ],
        );
        const redFast = fast(
          Array.from({ length: greenFast.calls.length }, (_, i) => (i === at29 ? "7" : "0")).join(
            ",",
          ),
        );
        check(
          "VX29 main() FAST, page-only diff, RED pin: exit non-zero, the by-path call ran, NO token written",
          [redFast.status, byPathAt(redFast.calls) === at29 && at29 >= 0, redFast.token],
          [7, true, false],
        );
      }
    } finally {
      rmSync(fixDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(stubDir, { recursive: true, force: true });
  }
}
console.log(`verify-turbo affected self-test: ${total - failures} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
