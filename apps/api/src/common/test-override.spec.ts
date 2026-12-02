/**
 * B1553: a test-only env hook in a DB script takes effect only inside a jest worker, outside a Railway environment,
 * against a provably local dial URL (`isLocalDbTarget`). Anything else is ignored, with one line naming why, and the
 * real gate runs. The hook's value is returned raw; each caller keeps its own parsing.
 */
// A module, not a script: the chunked type check needs every spec's top-level names to stay file-local
// (check-types-chunks-script.spec.ts, "no new spec is a script").
export {};

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { testOverride } = require("../../scripts/lib/test-override.cjs") as {
  testOverride: (
    name: string,
    opts: {
      env?: Record<string, string | undefined>;
      dbUrl?: string;
      tag: string;
      gate: string;
      warning?: string;
      log?: { error: (line: string) => void };
    },
  ) => string | undefined;
};

const LOCAL = "postgresql://u:p@localhost:5432/routeflow_test";
const COMPOSE = "postgresql://u:p@postgres:5432/routeflow_dev";
const RAILWAY_INTERNAL = "postgresql://u:p@postgres.railway.internal:5432/railway";
const HOST_OVERRIDE = "postgresql://u:p@localhost:5432/x?host=x.example";

function run(env: Record<string, string | undefined>, dbUrl: string | undefined, warning?: string) {
  const lines: string[] = [];
  const value = testOverride("ACME_HOOK", {
    env,
    dbUrl,
    tag: "acme-script",
    gate: "acme gate",
    warning,
    log: { error: (line) => lines.push(line) },
  });
  return { value, lines };
}

describe("testOverride (B1553)", () => {
  const jest = { ACME_HOOK: "stub", JEST_WORKER_ID: "1" };

  it.each<[string, Record<string, string | undefined>, string | undefined, string | undefined]>([
    ["jest, no Railway, localhost", jest, LOCAL, "stub"],
    ["jest, no Railway, compose host", jest, COMPOSE, "stub"],
    ["no jest worker", { ACME_HOOK: "stub" }, LOCAL, undefined],
    [
      "a Railway variable is loaded",
      { ...jest, RAILWAY_ENVIRONMENT_NAME: "production" },
      LOCAL,
      undefined,
    ],
    ["a railway.internal target", jest, RAILWAY_INTERNAL, undefined],
    ["a ?host= override on localhost", jest, HOST_OVERRIDE, undefined],
    ["no dial URL", jest, undefined, undefined],
    ["an empty dial URL", jest, "", undefined],
  ])(
    "honoured only inside jest, outside Railway, against a provably local dial URL: %s",
    (_case, env, dbUrl, expected) => {
      expect(run(env, dbUrl).value).toBe(expected);
    },
  );

  it("the variable unset returns undefined with no log line", () => {
    expect(run({ JEST_WORKER_ID: "1" }, LOCAL)).toEqual({ value: undefined, lines: [] });
  });

  it("each refusal prints one line naming why, and that the real gate runs", () => {
    expect(run({ ACME_HOOK: "stub" }, LOCAL).lines).toEqual([
      "acme-script: ACME_HOOK is ignored outside test (JEST_WORKER_ID unset); the real acme gate runs",
    ]);
    expect(run({ ...jest, RAILWAY_TCP_PROXY_PORT: "1" }, LOCAL).lines).toEqual([
      "acme-script: ACME_HOOK is ignored: a Railway environment is loaded; the real acme gate runs",
    ]);
    expect(run(jest, RAILWAY_INTERNAL).lines).toEqual([
      "acme-script: ACME_HOOK is ignored: the target database is not provably local; the real acme gate runs",
    ]);
  });

  it("an honoured hook prints the site's WARNING line, or the default one", () => {
    expect(run(jest, LOCAL).lines).toEqual([
      "acme-script: WARNING — ACME_HOOK override in effect; this is NOT a real acme gate",
    ]);
    expect(run(jest, LOCAL, "acme-script: WARNING: site line").lines).toEqual([
      "acme-script: WARNING: site line",
    ]);
  });
});
