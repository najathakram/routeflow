import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

// row 220: `_`-prefixed destructured vars (e.g. `{ a: _a, ...rest }`) must not warn as unused.
//
// B1680: this used to run `npx eslint --stdin` on `src/users/users.service.ts` with the repo config. That config is
// type-aware (`projectService: true`), so a one-line snippet made ESLint load the WHOLE API program (about 24 s on a
// quiet machine, 76 s and an empty stdout on the 2-core CI runner while jest workers ran alongside), and the spec read
// `run.stdout` without looking at `status`, `signal` or `stderr`. The rule under test
// (`@typescript-eslint/no-unused-vars`) needs no type information, so the child now lints the snippet through the ESLint
// Node API with the repo's own `eslint.config.mjs` plus ONE override that turns type-aware parsing and rules off.
// The rule's severity and options are still read from the repo config, and the spec asserts them, so the proof is of the
// real configuration, not a copy. Every way the child can fail now fails loudly with its status, signal and stderr.
const LINT_FILE = "src/users/users.service.ts";

const CHILD = `
const { ESLint } = require("eslint");
const tseslint = require("typescript-eslint");
(async () => {
  const eslint = new ESLint({
    cwd: process.cwd(),
    overrideConfigFile: "eslint.config.mjs",
    overrideConfig: [
      tseslint.configs.disableTypeChecked,
      { languageOptions: { parserOptions: { projectService: false, project: false } } },
    ],
  });
  const [result] = await eslint.lintText(process.env.LINT_SNIPPET, { filePath: ${JSON.stringify(LINT_FILE)} });
  const config = await eslint.calculateConfigForFile(${JSON.stringify(LINT_FILE)});
  process.stdout.write(
    JSON.stringify({ messages: result.messages, rule: config.rules["@typescript-eslint/no-unused-vars"] }),
  );
})().catch((error) => {
  process.stderr.write(String((error && error.stack) || error));
  process.exit(2);
});
`;

type LintOutcome = {
  messages: Array<{ ruleId: string | null; message: string; fatal?: boolean }>;
  rule: unknown;
};

function lint(snippet: string): LintOutcome {
  const run = spawnSync(process.execPath, ["-e", CHILD], {
    cwd: resolve(__dirname, "../.."),
    encoding: "utf8",
    env: { ...process.env, LINT_SNIPPET: snippet },
    timeout: 100_000,
  });
  const detail = `status=${String(run.status)} signal=${String(run.signal)} error=${String(
    run.error,
  )}\nstderr:\n${run.stderr}\nstdout:\n${run.stdout}`;
  // An empty stdout used to surface as "Unexpected end of JSON input"; say what the child actually did instead.
  if (run.error || run.status !== 0 || run.signal)
    throw new Error(`eslint child failed: ${detail}`);
  try {
    return JSON.parse(run.stdout) as LintOutcome;
  } catch {
    throw new Error(`eslint child printed no JSON: ${detail}`);
  }
}

describe("eslint no-unused-vars underscore convention (row 220)", () => {
  const unusedVars = (out: LintOutcome) =>
    out.messages
      .filter((m) => m.ruleId === "@typescript-eslint/no-unused-vars")
      .map((m) => m.message);

  it("does not warn on an unused _-prefixed destructured variable", () => {
    const out = lint(
      "const user = { a: 1, b: 2, c: 3 };\nconst { a: _a, ...rest } = user;\nexport const out = rest;\n",
    );
    expect(out.messages.filter((m) => m.fatal)).toEqual([]);
    expect(unusedVars(out)).toEqual([]);
  }, 120_000);

  it("reads the repo's own rule setting: on, with the ^_ ignore patterns", () => {
    const out = lint("export const ok = 1;\n");
    expect(out.rule).toEqual([
      1,
      { argsIgnorePattern: "^_", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_" },
    ]);
  }, 120_000);

  it("control: an unused variable WITHOUT the underscore still warns (the rule is live on this file)", () => {
    const out = lint("const unusedPlain = 1;\nexport const ok = 2;\n");
    expect(unusedVars(out)).toEqual([
      "'unusedPlain' is assigned a value but never used. Allowed unused vars must match /^_/u.",
    ]);
  }, 120_000);
});
