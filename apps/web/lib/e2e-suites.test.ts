/**
 * @jest-environment node
 */
import fs from "fs";
import path from "path";
import {
  E2E_SUITES,
  MARKETING_LOCAL_ONLY,
  MARKETING_PROJECTS,
  selectSuite,
  suiteFromEnv,
} from "./e2e-suites";

/**
 * P6: the marketing-site specs run in their own nightly workflow (E2E_SUITE=marketing), so the
 * after-deploy E2E (ci.yml's e2e job, E2E_SUITE=app) reports app health only. These cases load
 * the REAL playwright.config.ts under each suite and prove the split on spec file names.
 * Playwright refuses to load twice in one process, so `@playwright/test` is a pass-through here:
 * `defineConfig` returns the config object unchanged and `devices` entries are empty.
 */
jest.mock("@playwright/test", () => ({
  defineConfig: (c: unknown) => c,
  devices: new Proxy({}, { get: () => ({}) }),
}));
const E2E_DIR = path.join(__dirname, "..", "e2e");
const SPECS = fs.readdirSync(E2E_DIR).filter((f) => f.endsWith(".spec.ts"));
/** A signed-out marketing-site spec: 36-marketing-site and every NN-site-* spec. */
const IS_MARKETING_FILE = /^(36-marketing-site|\d+-site-[a-z0-9-]+)\.spec\.ts$/;
const MARKETING_FILES = SPECS.filter((f) => IS_MARKETING_FILE.test(f));

type Project = { name?: string; testMatch?: RegExp | RegExp[]; dependencies?: string[] };

/** CI = the deployment run (GitHub Actions, remote URL); local = the local lane (its extra projects). */
type Lane = "ci" | "local";
const LANE_ENV: Record<Lane, Record<string, string>> = {
  ci: { PLAYWRIGHT_BASE_URL: "https://web.example.test", GITHUB_ACTIONS: "true" },
  local: { PLAYWRIGHT_BASE_URL: "http://localhost:3001", GITHUB_ACTIONS: "" },
};

function loadConfig(suite: string | undefined, lane: Lane) {
  const saved = { ...process.env };
  delete process.env.E2E_SUITE;
  if (suite !== undefined) process.env.E2E_SUITE = suite;
  Object.assign(process.env, LANE_ENV[lane]);
  try {
    let cfg: { projects?: Project[]; globalSetup?: unknown } = {};
    jest.isolateModules(() => {
      cfg = require("../playwright.config").default;
    });
    return cfg;
  } finally {
    process.env = saved;
  }
}

const matches = (p: Project, file: string) =>
  ([] as RegExp[]).concat(p.testMatch ?? []).some((re) => re.test(`e2e/${file}`));
const runsFile = (projects: Project[], file: string) => projects.some((p) => matches(p, file));
const names = (projects: Project[]) => projects.map((p) => p.name);

describe.each(["ci", "local"] as const)(
  "P6 (%s lane): marketing specs leave the after-deploy E2E",
  (lane) => {
    it("there are marketing spec files to split (an empty set cannot pass)", () => {
      expect(MARKETING_FILES).toContain("36-marketing-site.spec.ts");
      expect(MARKETING_FILES.length).toBeGreaterThanOrEqual(10);
    });

    it("E2E_SUITE=app: no project runs a marketing spec; the app specs and setup still run", () => {
      const projects = loadConfig("app", lane).projects ?? [];
      for (const f of MARKETING_FILES) expect([f, runsFile(projects, f)]).toEqual([f, false]);
      for (const n of [...MARKETING_PROJECTS, ...MARKETING_LOCAL_ONLY])
        expect(names(projects)).not.toContain(n);
      expect(names(projects)).toContain("setup");
      expect(runsFile(projects, "02-operator.spec.ts")).toBe(true);
      expect(runsFile(projects, "22-payment-truth.spec.ts")).toBe(true);
    });

    it("E2E_SUITE=marketing: every project-matched marketing spec runs, nothing else, no sign-in setup", () => {
      const cfg = loadConfig("marketing", lane);
      const projects = cfg.projects ?? [];
      expect(runsFile(projects, "36-marketing-site.spec.ts")).toBe(true);
      const expected =
        lane === "local"
          ? [...MARKETING_PROJECTS, ...MARKETING_LOCAL_ONLY]
          : [...MARKETING_PROJECTS];
      expect(names(projects).sort()).toEqual(expected.sort());
      const appSpecs = SPECS.filter((f) => !IS_MARKETING_FILE.test(f));
      for (const f of appSpecs) expect([f, runsFile(projects, f)]).toEqual([f, false]);
      for (const p of projects) expect([p.name, p.dependencies ?? []]).toEqual([p.name, []]);
      expect(cfg.globalSetup).toBeUndefined();
    });

    it("no marketing spec is left behind: each one the full config runs is in the marketing suite", () => {
      const all = loadConfig(undefined, lane).projects ?? [];
      const marketing = loadConfig("marketing", lane).projects ?? [];
      for (const f of MARKETING_FILES.filter((x) => runsFile(all, x))) {
        expect([f, runsFile(marketing, f)]).toEqual([f, true]);
      }
    });

    it("unset E2E_SUITE keeps today's full config (local lanes unchanged)", () => {
      const all = loadConfig(undefined, lane);
      const app = loadConfig("app", lane).projects ?? [];
      const marketing = loadConfig("marketing", lane).projects ?? [];
      expect(names(all.projects ?? []).sort()).toEqual([...names(app), ...names(marketing)].sort());
      expect(all.globalSetup).toBe("./e2e/setup/global.setup.ts");
    });
  },
);

describe("P6: suite selection rules", () => {
  it("an unknown E2E_SUITE value is refused, never read as 'all'", () => {
    expect(() => suiteFromEnv({ E2E_SUITE: "marketng" })).toThrow(/E2E_SUITE/);
    expect(suiteFromEnv({})).toBeUndefined();
    expect(suiteFromEnv({ E2E_SUITE: "" })).toBeUndefined();
    expect(E2E_SUITES).toEqual(["app", "marketing"]);
  });

  it("selectSuite refuses a marketing project name that no longer exists (a rename cannot slip)", () => {
    expect(() => selectSuite([{ name: "setup" }], "marketing")).toThrow(/marketing/);
  });
});
