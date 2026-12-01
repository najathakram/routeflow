/**
 * @jest-environment node
 */
import fs from "fs";
import path from "path";

/**
 * W-1569: a spec file under apps/web/e2e that no Playwright project's testMatch picks up never runs, in
 * CI or locally, and nothing says so (50-routes-dispatch-mode, 62-scan-level and 73-create-tenant-sa2 sat
 * unrun for weeks; W-1569 found one by hand and this guard the other two).
 * This guard loads the REAL playwright.config.ts on both lanes (the deployment run and the
 * local lane, which adds its own projects) and fails on any top-level e2e/*.spec.ts that matches no
 * project on either lane. Specs under e2e/control and e2e/native-parity belong to their own configs and
 * are out of scope here. A new spec joins a project in playwright.config.ts in the same change.
 *
 * Playwright refuses to load twice in one process, so `@playwright/test` is a pass-through here (the
 * same stub lib/e2e-suites.test.ts uses): `defineConfig` returns the config object unchanged.
 */
jest.mock("@playwright/test", () => ({
  defineConfig: (c: unknown) => c,
  devices: new Proxy({}, { get: () => ({}) }),
}));

type Project = { name?: string; testMatch?: RegExp | RegExp[] | string | string[] };

const E2E_DIR = path.join(__dirname, "..", "e2e");

/** The top-level spec files on disk. */
function specFiles(): string[] {
  return fs.readdirSync(E2E_DIR).filter((f) => f.endsWith(".spec.ts"));
}

/**
 * The files no project picks up. Every testMatch must be a RegExp: a string glob is refused rather
 * than read as "matches nothing" or "matches everything", so this guard never passes by accident.
 */
function orphanSpecs(files: string[], projects: Project[]): string[] {
  const patterns: RegExp[] = [];
  for (const p of projects) {
    for (const m of ([] as unknown[]).concat(p.testMatch ?? [])) {
      if (!(m instanceof RegExp)) {
        throw new Error(
          `project "${p.name}" has a non-RegExp testMatch; teach lib/e2e-project-coverage.test.ts to read it`,
        );
      }
      patterns.push(m);
    }
  }
  return files.filter((f) => !patterns.some((re) => re.test(`e2e/${f}`)));
}

type Lane = "ci" | "local";
const LANE_ENV: Record<Lane, Record<string, string>> = {
  ci: { PLAYWRIGHT_BASE_URL: "https://web.example.test", GITHUB_ACTIONS: "true" },
  local: { PLAYWRIGHT_BASE_URL: "http://localhost:3001", GITHUB_ACTIONS: "" },
};

function loadProjects(lane: Lane): Project[] {
  const saved = { ...process.env };
  delete process.env.E2E_SUITE;
  Object.assign(process.env, LANE_ENV[lane]);
  try {
    let cfg: { projects?: Project[] } = {};
    jest.isolateModules(() => {
      cfg = require("../playwright.config").default;
    });
    return cfg.projects ?? [];
  } finally {
    process.env = saved;
  }
}

describe("W-1569: orphanSpecs (the rule itself)", () => {
  const projects: Project[] = [
    { name: "operator", testMatch: /02-operator\.spec\.ts/ },
    { name: "site", testMatch: [/85-site-proof\.spec\.ts/, /86-site-type\.spec\.ts/] },
  ];

  it("names a spec that matches no project", () => {
    const files = ["02-operator.spec.ts", "73-create-tenant-sa2.spec.ts", "86-site-type.spec.ts"];
    expect(orphanSpecs(files, projects)).toEqual(["73-create-tenant-sa2.spec.ts"]);
  });

  it("passes when every spec has a project (including an array testMatch)", () => {
    expect(
      orphanSpecs(
        ["02-operator.spec.ts", "85-site-proof.spec.ts", "86-site-type.spec.ts"],
        projects,
      ),
    ).toEqual([]);
  });

  it("refuses a string testMatch instead of guessing what it covers", () => {
    expect(() =>
      orphanSpecs(["02-operator.spec.ts"], [{ name: "glob", testMatch: "**/*.spec.ts" }]),
    ).toThrow(/non-RegExp testMatch/);
  });
});

describe("W-1569: every apps/web/e2e/*.spec.ts belongs to a Playwright project", () => {
  it("there are spec files to check (an empty set cannot pass)", () => {
    expect(specFiles().length).toBeGreaterThanOrEqual(50);
  });

  it("no top-level spec matches no project on both the deployment and the local lane", () => {
    const projects = [...loadProjects("ci"), ...loadProjects("local")];
    expect(projects.length).toBeGreaterThan(10);
    expect(orphanSpecs(specFiles(), projects)).toEqual([]);
  });
});
