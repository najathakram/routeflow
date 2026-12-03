import { spawnSync } from "node:child_process";
import path from "node:path";
import { pathToFileURL } from "node:url";

/**
 * B1619: `npm test -w apps/api` (scripts/run-unit-tests.mjs) adds --passWithNoTests to BOTH lanes on any filtered run,
 * so one lane may be empty. Nothing checked the two lanes TOGETHER, so a filtered run where no test ran at all read
 * green. Observed with real jest on master (exit 0 both):
 *   node scripts/run-unit-tests.mjs src/zzz-no-such-file.spec.ts                          ("No tests found" x2)
 *   node scripts/run-unit-tests.mjs src/common/db-lane-timeout.spec.ts -t zzz-no-such-test  (10 skipped, 10 total)
 * Pure unit: the runner is driven with a fake jest per lane in a child node (a real nested run would overwrite the
 * outer run's .campaign/runs/api.json). A test counts as run unless it was skipped (pending) or todo.
 */
const RUNNER = path.resolve(__dirname, "../../scripts/run-unit-tests.mjs");

type Summary = {
  numTotalTests: number;
  numTotalTestSuites: number;
  numPendingTests?: number;
  numTodoTests?: number;
};
type Lane = { status: number; summary: Summary };

const EMPTY: Summary = { numTotalTests: 0, numTotalTestSuites: 0 };

/** Runs runUnitTests({ argv }) with a fake jest: the pool and script lanes answer `pool` / `scripts`. */
function runWith(argv: string[], pool: Lane, scripts: Lane): { code: unknown; stderr: string } {
  const fake = `(args) => {
    const lane = args.includes("jest.scripts.config.js") ? ${JSON.stringify(scripts)} : ${JSON.stringify(pool)};
    const i = args.findIndex((a) => a.startsWith("--outputFile"));
    if (i >= 0) writeFileSync(args[i].includes("=") ? args[i].split("=")[1] : args[i + 1], JSON.stringify(lane.summary));
    return lane.status;
  }`;
  const res = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      [
        `import { writeFileSync } from "node:fs";`,
        `const m = await import(${JSON.stringify(pathToFileURL(RUNNER).href)});`,
        `const code = m.runUnitTests({ argv: ${JSON.stringify(argv)}, env: {}, run: ${fake} });`,
        `console.log("CODE=" + JSON.stringify(code));`,
      ].join("\n"),
    ],
    { encoding: "utf8" },
  );
  const line = res.stdout.split("\n").find((l) => l.startsWith("CODE="));
  return { code: line ? JSON.parse(line.slice(5)) : null, stderr: res.stderr };
}

describe("B1619 the unit runner: a filtered run where no test ran in either lane is not green", () => {
  it("a path that matches no file: both lanes 'No tests found' (exit 0 each) fails, naming run-unit-tests", () => {
    const { code, stderr } = runWith(
      ["src/zzz-no-such-file.spec.ts"],
      { status: 0, summary: EMPTY },
      { status: 0, summary: EMPTY },
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("run-unit-tests");
  });

  it("-t matching nothing: 10 of 10 skipped in the pool, the script lane empty, fails", () => {
    const { code, stderr } = runWith(
      ["src/common/db-lane-timeout.spec.ts", "-t", "zzz-no-such-test"],
      { status: 0, summary: { numTotalTests: 10, numTotalTestSuites: 1, numPendingTests: 10 } },
      { status: 0, summary: EMPTY },
    );
    expect(code).not.toBe(0);
    expect(stderr).toContain("run-unit-tests");
  });

  it("control: one lane empty, the other runs, passes (either way round)", () => {
    const ran: Lane = { status: 0, summary: { numTotalTests: 3, numTotalTestSuites: 1 } };
    const empty: Lane = { status: 0, summary: EMPTY };
    expect(runWith(["src/common/x.spec.ts"], ran, empty).code).toBe(0);
    expect(runWith(["src/common/x-script.spec.ts"], empty, ran).code).toBe(0);
  });

  it("guard: the caller's own --passWithNoTests (pre-push fast verify, verify-turbo.mjs) with nothing related stays 0", () => {
    const { code } = runWith(
      ["--changedSince=0123456789abcdef0123456789abcdef01234567", "--passWithNoTests"],
      { status: 0, summary: EMPTY },
      { status: 0, summary: EMPTY },
    );
    expect(code).toBe(0);
  });

  it("a failing lane keeps its exit code", () => {
    const ran: Lane = { status: 0, summary: { numTotalTests: 3, numTotalTestSuites: 1 } };
    expect(runWith(["src/common/x.spec.ts"], { ...ran, status: 1 }, ran).code).toBe(1);
  });
});
