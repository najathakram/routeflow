/** @jest-environment node */
import { spawnSync } from "child_process";
import * as fs from "fs";
import * as path from "path";
import * as tsParser from "@typescript-eslint/parser";
import { RuleTester, type Rule } from "eslint";
import ruleSource, { PINNED_HANDLERS } from "../eslint-rules/no-raw-server-message.mjs";
import webPackage from "../package.json";
import ALLOWLIST from "./raw-message-allowlist.json";

/**
 * B986 static pin, W-1952: no non-test source under apps/web reads a server / axios message outside the closed allowlist
 * `raw-message-allowlist.json`. The scanner is the ESLint rule `rf/no-raw-server-message`
 * (`eslint-rules/no-raw-server-message.mjs`, wired in `eslint.config.mjs`, run by `npm run lint`); this file proves the
 * rule and the ratchet around it. A RATCHET: each file's count must EQUAL its entry (a new read anywhere fails, and removing
 * a read without lowering the entry fails too). The PERMANENT entries are pinned exactly (file + count); a PENDING entry must
 * carry a tracked-id (B### or SA-###) reason, so the allowlist cannot grow silently.
 */
const WEB = path.resolve(__dirname, "..");
const rule = ruleSource as unknown as Rule.RuleModule;

type Entry = { count: number; why: string; permanent?: boolean };
const allow = ALLOWLIST as Record<string, Entry>;

/** Reads that are lookups, classifications or logs and never render the text. Pinned EXACTLY (file -> count). */
const PERMANENT_EXPECTED: Record<string, number> = {
  "lib/api/restriction-warning.ts": 1,
  "app/(dashboard)/orders/_components/scan/useScanCodeHandler.ts": 2,
  "lib/buyer-auth-context.tsx": 2,
  "lib/credit-note-error-copy.ts": 1,
  "lib/customer-form-error-copy.ts": 1,
  "lib/e2e-setup-guard.ts": 2,
  "lib/generic-toast-copy.ts": 1,
  "lib/hooks/useRealtimeUpdates.ts": 1,
  "lib/password-policy.ts": 1,
  "lib/reason-copy.ts": 1,
};

const ESLINT_BIN = path.resolve(WEB, "../../node_modules/eslint/bin/eslint.js");
/** Runs the REAL eslint config (eslint.config.mjs) from apps/web and returns the messages of our rule, per file. */
function lintReal(args: string[], stdin?: string) {
  const r = spawnSync(process.execPath, [ESLINT_BIN, "-f", "json", ...args], {
    cwd: WEB,
    input: stdin,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const out = JSON.parse(r.stdout) as Array<{
    filePath: string;
    messages: Array<{ ruleId: string | null; severity: number; message: string }>;
  }>;
  return out.map((f) => ({
    file: path.relative(WEB, f.filePath).split(path.sep).join("/"),
    ours: f.messages.filter((m) => m.ruleId === "rf/no-raw-server-message"),
    all: f.messages,
  }));
}

describe("no raw server message in apps/web UI (B986 ratchet)", () => {
  it("every allowlisted file still exists (a stale entry for a deleted file fails)", () => {
    const gone = Object.keys(allow).filter((f) => !fs.existsSync(path.join(WEB, f)));
    expect(gone).toEqual([]);
  });

  it("every file is at its exact count: the real config reports nothing on the allowlisted files and the pinned page", () => {
    const files = [...Object.keys(allow), ...PINNED_HANDLERS.map((p) => p.file)];
    const res = lintReal(files);
    expect(res.map((r) => r.file).sort()).toEqual([...new Set(files)].sort());
    expect(res.flatMap((r) => r.ours.map((m) => `${r.file}: ${m.message}`))).toEqual([]);
  }, 300_000);

  it("the real config makes a raw read in non-test source an ERROR, and exempts test files", () => {
    const planted = "export const m = (err: any) => err.message;\n";
    const src = lintReal(["--stdin", "--stdin-filename", "lib/zz-planted-read.ts"], planted)[0];
    expect(src.ours).toHaveLength(1);
    expect(src.ours[0].severity).toBe(2);
    const test = lintReal(
      ["--stdin", "--stdin-filename", "lib/zz-planted-read.test.ts"],
      planted,
    )[0];
    expect(test.ours).toEqual([]);
  }, 300_000);

  it("the PERMANENT entries are exactly the expected files and counts, each with a reason", () => {
    const perm = Object.fromEntries(
      Object.entries(allow)
        .filter(([, e]) => e.permanent)
        .map(([f, e]) => [f, e.count]),
    );
    expect(perm).toEqual(PERMANENT_EXPECTED);
    for (const e of Object.values(allow)) expect(e.why.length).toBeGreaterThan(8);
  });

  it("the allowlist cannot grow without a reason: every PENDING entry names its tracked id (B### or SA-###)", () => {
    for (const [f, e] of Object.entries(allow))
      if (!e.permanent)
        expect({ f, why: e.why }).toEqual({ f, why: expect.stringMatching(/^(B|SA-)\d{3}/) });
  });
});

/** An inline disable of the rule would hide a read silently, so no source file may carry one (blanket or by name). */
const SKIP_DIRS = new Set(["node_modules", ".next", "e2e", "coverage", ".turbo", "dist"]);
function webSources(dir: string, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.isDirectory()) {
      if (!SKIP_DIRS.has(ent.name)) webSources(path.join(dir, ent.name), out);
    } else if (/\.(ts|tsx)$/.test(ent.name) && !/\.(test|spec)\.(ts|tsx)$/.test(ent.name))
      out.push(path.join(dir, ent.name));
  }
  return out;
}
/** Comment directives that switch this rule off: `eslint-disable*` with no rule list or naming it, or an `eslint` config comment naming it. */
const DIRECTIVE = new RegExp(
  ["/\\*\\s*NAME(?=\\s|\\*/)([\\s\\S]*?)\\*/", "//[^\\S\\n]*NAME(?=\\s|$)([^\\n]*)"]
    .join("|")
    .replaceAll("NAME", "(eslint(?:-disable(?:-next-line|-line)?)?)"),
  "gm",
);
function hidesRule(src: string): string[] {
  const bad: string[] = [];
  for (const m of src.matchAll(DIRECTIVE)) {
    const body = (m[2] ?? m[4]).split(/\s-{2,}\s/)[0].trim(); // ESLint's own split of the reason
    const blanket = (m[1] ?? m[3]) !== "eslint" && body === "";
    if (blanket || body.includes("no-raw-server-message")) bad.push(m[0].trim());
  }
  return bad;
}

/** The paths `npm run lint` covers. A listed path that is gone, or a source file outside all of them, is never linted. */
describe("npm run lint covers every source file", () => {
  const listed = [...webPackage.scripts.lint.matchAll(/--(?:dir|file) (\S+)/g)].map((m) => m[1]);
  const uncovered = (files: string[]) =>
    files.filter((f) => !listed.some((p) => f === p || f.startsWith(`${p}/`)));

  it("every source file is under a path of the lint command, and every path exists", () => {
    const files = webSources(WEB).map((f) => path.relative(WEB, f).split(path.sep).join("/"));
    expect(files.length).toBeGreaterThan(1000);
    // next-env.d.ts is written by Next and not tracked.
    expect(uncovered(files.filter((f) => f !== "next-env.d.ts"))).toEqual([]);
    expect(listed.filter((p) => !fs.existsSync(path.join(WEB, p)))).toEqual([]);
  });

  it("mutation-proof: a new folder or a new root file is reported", () => {
    const planted = ["store/x.ts", "instrumentation.ts", "library/x.ts"];
    expect(uncovered([...planted, "lib/x.ts"])).toEqual(planted);
  });
});

describe("an inline eslint-disable cannot hide a raw message read", () => {
  it("no source file carries a blanket or named disable of rf/no-raw-server-message", () => {
    const bad = webSources(WEB).flatMap((f) =>
      hidesRule(fs.readFileSync(f, "utf8")).map((d) => `${path.relative(WEB, f)}: ${d}`),
    );
    expect(bad).toEqual([]);
  });

  it("mutation-proof: the guard flags every way to switch the rule off", () => {
    for (const planted of [
      "// eslint-disable-next-line rf/no-raw-server-message",
      "/* eslint-disable rf/no-raw-server-message */",
      "/* eslint-disable */",
      "// eslint-disable-next-line",
      "{/* eslint-disable-line */}",
      '/* eslint rf/no-raw-server-message: "off" */',
      "// eslint-disable-next-line react-hooks/exhaustive-deps, rf/no-raw-server-message -- why",
      "/* eslint-disable no-console,\n   rf/no-raw-server-message */",
      "/* eslint no-console: 0,\n   rf/no-raw-server-message: 0 */",
      "/* eslint-disable --- why */",
      "/* eslint-disable\n   -- why */",
    ])
      expect(hidesRule(`const a = 1; ${planted}\n`)).toHaveLength(1);
    for (const fine of [
      "// eslint-disable-next-line react-hooks/exhaustive-deps",
      "/* eslint-disable no-console */",
      "// eslint-disable-next-line @next/next/no-img-element -- presigned URL",
      "/* eslint-disable no-console --- not rf/no-raw-server-message */",
    ])
      expect(hidesRule(`${fine}\n`)).toEqual([]);
  });
});

/** The rule with Part A hidden: Part B (pinned handlers) fixtures assert only on the handler messages. */
const partB: Rule.RuleModule = {
  meta: rule.meta,
  create: (ctx) =>
    rule.create(
      Object.create(ctx, {
        report: {
          value: (d: Rule.ReportDescriptor) => {
            if (!("messageId" in d) || !["rawRead", "lowerEntry"].includes(d.messageId))
              ctx.report(d);
          },
        },
      }),
    ),
};

const tester = new RuleTester({ languageOptions: { parser: tsParser as never } });
const at = (rel: string) => path.join(WEB, rel);
const optsA = (allowlist: Record<string, { count: number }> = {}) => [
  { root: WEB, allowlist, pins: [] },
];
const times = (messageId: string, n: number) => Array.from({ length: n }, () => ({ messageId }));

/**
 * Part A fixtures: one per bypass form (the MUST_CATCH set of the old scanner) and one per form that must stay quiet
 * (MUST_IGNORE), counted per node. `[code, reads]`.
 */
const MUST_CATCH: Record<string, [string, number]> = {
  "a/response-data.ts": ["toast({ title: err?.response?.data?.message });", 1],
  "a/alias-err.ts": ["const m = err.message;", 1],
  "a/alias-e.ts": ["const m = e?.message ?? 'x';", 1],
  "a/cast.ts": ["const m = (err as Error).message;", 1],
  "a/cast-any.ts": ["const m = (e as any)?.message;", 1],
  "a/cast-object.ts": ["const m = (err as { message?: string })?.message;", 1],
  "a/bracket.ts": ['const m = err["message"]; const n = data?.["message"];', 2],
  "a/bracket-single.ts": ["const m = body['message'];", 1],
  "a/destructure.tsx": ["const { message } = err;", 1],
  "a/destructure-rename.ts": ["const { message: msg } = error;", 1],
  "a/destructure-nested.ts": ["const { data: { message } } = err.response;", 1],
  "a/destructure-assign.ts": ["({ message } = body);", 1],
  "a/destructure-optional.ts": ["const { message } = err?.response?.data;", 1],
  "a/destructure-nested-optional.ts": ["const { data: { message } } = err?.response;", 1],
  "a/destructure-assign-optional.ts": ["({ message } = err?.response?.data);", 1],
  "a/payload-alias.ts": ["const p = r.response.data; toast(payload.message);", 1],
  "a/body-alias.ts": ["setError(body.message);", 1],
  "a/res-alias.ts": ["setError(res.data.message);", 1],
  "a/data-error.ts": ["toast(r.data.error); toast(r.data.detail);", 2],
  "a/after-slashes-in-string.ts": ['const u = "https://x.test/a//b"; const m = err.message;', 1],
  "a/after-slashes-in-single.ts": ["const u = 'a//b'; const m = e.message;", 1],
  "a/template.tsx": ["const t = `Failed: ${err.message}`;", 1],
  "a/template-nested.tsx": ["const t = `a ${cond ? `b ${e.message}` : ''}`;", 1],
  "a/jsx.tsx": ["const x = <p>{err.message}</p>;", 1],
  "a/jsx-apostrophe.tsx": ["const x = <p>Don't show {err.message}</p>;", 1],
  "a/jsx-apostrophe-after.tsx": ["const x = <p>It's {err.message} and it's {e.message}</p>;", 2],
  "a/jsx-selfclose.tsx": ['const x = <><input value="a" />{err.message}</>;', 1],
  "a/jsx-attr-expr.tsx": ['const x = <Alert title="oops" description={body.message} />;', 1],
  "a/gate-receiver.tsx": ["const x = <p>{gate.message}</p>;", 1],
  "a/two-forms-one-read.ts": ["const a = err?.response?.data?.message ?? err.message;", 2],
  ".ts mode type assertion": ["const m = (<Error>err).message; const f = <T,>(x: T) => x;", 1],
};
const MUST_IGNORE: Record<string, string> = {
  "b/line-comment.ts": "// err.message is never shown\nconst x = 1;",
  "b/block-comment.ts": "/* e.message and response.data.message */ const x = 1;",
  "b/in-string.ts": "const s = 'err.message'; const t = \"data.message\";",
  "b/in-template-text.ts": "const s = `the text err.message here`;",
  "b/regex.ts": "const re = /err.message/; const ok = 1;",
  "b/other-receiver.ts": "const x = thing.message; const y = form.message;",
  "b/call-receiver.ts": "toast(refusalOf(e).message);",
  "b/destructure-param.ts": "const f = ({ message }) => message;",
};
const fileOf = (name: string) => (name.includes("/") ? name : "a/mode.ts");

tester.run("no-raw-server-message: Part A fixtures", rule, {
  valid: [
    ...Object.entries(MUST_IGNORE).map(([f, code]) => ({
      name: f,
      code,
      filename: at(f),
      options: optsA(),
    })),
    // the ratchet: a file at its exact count is quiet
    {
      name: "at the allowlisted count",
      code: "const a = err.message; const b = e.message;",
      filename: at("a/x.ts"),
      options: optsA({ "a/x.ts": { count: 2 } }),
    },
  ],
  invalid: [
    ...Object.entries(MUST_CATCH).map(([f, [code, n]]) => ({
      name: f,
      code,
      filename: at(fileOf(f)),
      options: optsA(),
      errors: times("rawRead", n),
    })),
    {
      name: "more reads than the entry: each read is reported",
      code: "const a = err.message; const b = e.message; const c = body.message;",
      filename: at("a/x.ts"),
      options: optsA({ "a/x.ts": { count: 2 } }),
      errors: times("rawRead", 3),
    },
    {
      name: "fewer reads than the entry: one lower-the-entry error",
      code: "const a = err.message;",
      filename: at("a/x.ts"),
      options: optsA({ "a/x.ts": { count: 3 } }),
      errors: [
        {
          messageId: "lowerEntry",
          data: { file: "a/x.ts", found: 1, count: 3, fix: "lower the entry to 1" },
        },
      ],
    },
    {
      name: "no reads left: delete the entry",
      code: "const a = 1;",
      filename: at("a/x.ts"),
      options: optsA({ "a/x.ts": { count: 1 } }),
      errors: [
        {
          messageId: "lowerEntry",
          data: { file: "a/x.ts", found: 0, count: 1, fix: "delete the entry" },
        },
      ],
    },
  ],
});

const pinOpts = (...pins: Array<[callee: string, handlers: number]>) => [
  {
    root: WEB,
    allowlist: {},
    pins: pins.map(([callee, handlers]) => ({ file: "p.tsx", callee, handlers })),
  },
];
type B = { name: string; code: string; callee?: string; handlers: number; errors?: string[] };
const bCase = ({ name, code, callee = "m.mutate", handlers, errors = [] }: B) => ({
  name,
  code,
  filename: at("p.tsx"),
  options: pinOpts([callee, handlers]),
  errors: errors.map((messageId) => ({ messageId })),
});
const READ = "pinnedRead";
const BAD = "unreadable";

/**
 * Part B: pinned handlers. Cases 1-8 and the review fixes are the W-1947 fixtures (origin/fix/w1947-scan-coverage-2); where
 * that branch followed a shape through a resolver this rule has no resolver for, the shape is now an `unreadable` error
 * (FAIL CLOSED), marked FC.
 */
const B_CASES: B[] = [
  // 1. shorthand `{ onError }`
  {
    name: "1 shorthand raw",
    handlers: 1,
    errors: [READ],
    code: "function F() { const onError = (err: unknown) => toast(err.message); m.mutate(body, { onError }); }",
  },
  {
    name: "1 shorthand safe",
    handlers: 1,
    code: 'function F() { const onError = () => toast("Could not save."); m.mutate(body, { onSuccess, onError }); }',
  },
  // 2. useCallback-wrapped named handler
  {
    name: "2 useCallback raw",
    handlers: 1,
    errors: [READ],
    code: "function F() { const clear = React.useCallback((err?: unknown) => { setPreview(null); toast(err.message); }, []); m.mutate(body, { onSuccess: apply, onError: clear }); }",
  },
  {
    name: "2 useCallback safe",
    handlers: 1,
    code: "function F() { const clear = useCallback((err?: unknown) => { setPreview(null); }, []); m.mutate(body, { onError: clear }); }",
  },
  // 3. .then(ok, onRejected)
  {
    name: "3 then inline",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(body).then(() => done(), (err) => toast(err.message)); }",
  },
  {
    name: "3 then named",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { const onRejected = (err: unknown) => toast(err.message); m.mutateAsync(body).then(() => done(), onRejected); }",
  },
  {
    name: "3 then with one argument has no handler",
    callee: "m.mutateAsync",
    handlers: 0,
    code: "function F() { m.mutateAsync(body).then((r) => toast(r.message)); }",
  },
  // 4. chained .then(x).catch(h)
  {
    name: "4 chain raw",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(body).then(() => onMoved()).catch((err) => toast(err.message)); }",
  },
  {
    name: "4 chain with a call receiver is a read too (any message is, FC)",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(body).then(() => onMoved()).catch((e) => toast(refusalOf(e).message)); }",
  },
  {
    name: "4 then(ok, h) after a chained then",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(body).then(a).then((r) => ok(r), (err) => toast(err.message)); }",
  },
  // 5. try { await m.mutateAsync(b) } catch
  {
    name: "5 try raw",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "async function F() { try { await m.mutateAsync(body); } catch (err) { toast(err.message); } }",
  },
  {
    name: "5 try safe",
    callee: "m.mutateAsync",
    handlers: 1,
    code: 'async function F() { try { await m.mutateAsync(body); } catch { toast("Could not save."); } }',
  },
  {
    name: "5 try through Promise.all",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "async function F() { try { await Promise.all([m.mutateAsync(body)]); } catch (err) { toast(err.message); } }",
  },
  {
    name: "5 try that never calls the callee",
    callee: "m.mutateAsync",
    handlers: 0,
    code: "async function F() { try { await other.mutateAsync(body); } catch (err) { toast(err.message); } }",
  },
  {
    name: "5 a call that is not awaited has no catch",
    callee: "m.mutateAsync",
    handlers: 0,
    code: "async function F() { try { m.mutateAsync(body); } catch (err) { toast(err.message); } }",
  },
  // 6. factories: FC, no resolver for a call
  {
    name: "6 local factory (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function F() { const guard = (retry: () => void) => (err: unknown) => { if (rw.handle(err, retry)) return; toast(err.message); }; m.mutate(body, { onError: guard(() => go()) }); }",
  },
  {
    name: "6 imported factory (FC)",
    handlers: 1,
    errors: [BAD],
    code: 'import { guard } from "./guard"; function F() { m.mutate(body, { onError: guard(() => go()) }); }',
  },
  // 7. scoped resolution
  {
    name: "7 a raw same-named handler in another function is not the one checked",
    handlers: 1,
    code: 'function A() { const onError = (err: unknown) => toast(err.message); return onError; } function B() { const onError = () => toast("Could not save."); m.mutate(body, { onError }); }',
  },
  {
    name: "7 the raw handler in the calling function is read, not the safe one above",
    handlers: 1,
    errors: [READ],
    code: 'function A() { const onError = () => toast("Could not save."); return onError; } function B() { const onError = (err: unknown) => toast(err.message); m.mutate(body, { onError }); }',
  },
  {
    name: "7 a safe onFail elsewhere never vouches for an unreadable one",
    handlers: 1,
    errors: [BAD],
    code: 'function A() { const onFail = () => toast("fixed"); return onFail; } function B({ onFail }) { m.mutate(body, { onError: onFail }); }',
  },
  // 8. destructured message only on the first parameter
  {
    name: "8 second parameter is not the error",
    handlers: 1,
    code: "function F() { m.mutate(body, { onError: (err, { message }) => toast(message) }); }",
  },
  {
    name: "8 first parameter destructure",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutate(body, { onError: ({ message }) => toast(message) }); }",
  },
  // R-3159 follow-ups
  {
    name: "R inline function argument of an imported factory (FC)",
    handlers: 1,
    errors: [BAD],
    code: 'import { withGate } from "./gate"; function F() { m.mutate(body, { onError: withGate((err: any) => toast({ description: err.message })) }); }',
  },
  {
    name: "R identifier argument of an opaque factory (FC)",
    handlers: 1,
    errors: [BAD],
    code: 'import { withGate } from "./gate"; function F() { const fail = (err: any) => toast(err.message); m.mutate(body, { onError: withGate(fail) }); }',
  },
  {
    name: "R inline argument of a local factory (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function F() { const withGate = (fn) => (err) => { fn(err); }; m.mutate(body, { onError: withGate((err: any) => toast(err.message)) }); }",
  },
  {
    name: "R factory returning a named inner function (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function F() { const make = () => { function h(err: any) { toast(err.message); } return h; }; m.mutate(body, { onError: make() }); }",
  },
  {
    name: "R destructured binding (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function useH() { const onFail = (err: any) => toast(err.message); return { onFail }; } function F() { const { onFail } = useH(); m.mutate(body, { onError: onFail }); }",
  },
  {
    name: "R alias chain of three (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function F() { const h = (err: any) => toast(err.message); const a0 = h; const a1 = a0; const a2 = a1; m.mutate(body, { onError: a2 }); }",
  },
  {
    name: "R .finally before the catch",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(b).finally(() => x()).catch((err) => toast(err.message)); }",
  },
  {
    name: "R .finally after the catch",
    callee: "m.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "function F() { m.mutateAsync(b).catch((err) => toast(err.message)).finally(() => x()); }",
  },
  {
    name: "R let handler assigned twice (FC)",
    handlers: 1,
    errors: [BAD],
    code: 'function F() { let h = () => toast("Could not save."); h = (err: any) => toast(err.message); m.mutate(body, { onError: h }); }',
  },
  {
    name: "R let handler assigned later (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function F() { let h: any; h = (err: any) => toast(err.message); m.mutate(body, { onError: h }); }",
  },
  {
    name: "R an assignment to a same-named variable in another function is not this one",
    handlers: 1,
    code: 'function A() { let h: any; h = (err: any) => toast(err.message); } function B() { let h = () => toast("Could not save."); m.mutate(body, { onError: h }); }',
  },
  // the two #5449 failures
  {
    name: "5449 member binding of a hook result (FC)",
    handlers: 1,
    errors: [BAD],
    code: "function useH() { const onFail = (err) => toast(err.message); return { onFail }; } function P() { const onFail = useH().onFail; m.mutate(b, { onError: onFail }); }",
  },
  {
    name: "5449 destructured hook result beside a safe same-named handler (FC)",
    handlers: 1,
    errors: [BAD],
    code: 'function A() { const onFail = useCallback(() => toast("fixed"), []); } function useH() { const onFail = (err) => toast(err.message); return { onFail }; } function P() { const { onFail } = useH(); m.mutate(b, { onError: onFail }); }',
  },
  // the other fail-closed shapes
  {
    name: "FC parameter",
    handlers: 1,
    errors: [BAD],
    code: "function P(onFail) { m.mutate(b, { onError: onFail }); }",
  },
  {
    name: "FC imported name",
    handlers: 1,
    errors: [BAD],
    code: 'import { onFail } from "./h"; function P() { m.mutate(b, { onError: onFail }); }',
  },
  {
    name: "FC conditional",
    handlers: 1,
    errors: [BAD],
    code: "function P() { m.mutate(b, { onError: ok ? a : (err) => toast(err.message) }); }",
  },
  {
    name: "FC an undeclared name",
    handlers: 1,
    errors: [BAD],
    code: "function P() { m.mutate(b, { onError: unknownFn }); }",
  },
  {
    name: "FC spread options",
    handlers: 0,
    errors: [BAD],
    code: "function P() { m.mutate(b, { ...opts, onSuccess: ok }); }",
  },
  {
    name: "FC options passed by name",
    handlers: 0,
    errors: [BAD],
    code: "function P() { m.mutate(b, opts); }",
  },
  {
    name: "a function declaration is resolved",
    handlers: 1,
    errors: [READ],
    code: "function onFail(err) { toast(err.message); } function P() { m.mutate(b, { onError: onFail }); }",
  },
  // W-1933 / W-1942
  {
    name: "W-1933 arrow",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(body, { onSuccess: () => ok(), onError: (err: any) => { toast({ description: payEditCopy(err) ?? err?.response?.data?.message ?? 'x' }); } });",
  },
  {
    name: "W-1933 method form",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError(e) { toast(e.message); } });",
  },
  {
    name: "W-1933 a read in onSuccess is not a handler read",
    callee: "updatePayment.mutate",
    handlers: 0,
    code: "updatePayment.mutate(b, { onSuccess: () => toast(res.data.message) });",
  },
  {
    name: "W-1933 another call is not pinned",
    callee: "updatePayment.mutate",
    handlers: 0,
    code: "other.mutate(b, { onError: (err) => toast(err.message) });",
  },
  {
    name: "W-1933 fixed copy",
    callee: "updatePayment.mutate",
    handlers: 1,
    code: "updatePayment.mutate(body, { onError: (err: any) => { toast({ description: payEditCopy(err) ?? genericToastCopy(err) }); } });",
  },
  {
    name: "W-1942 named const",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "const onFail = (err) => { toast(err.response.data.message); }; updatePayment.mutate(b, { onError: onFail });",
  },
  {
    name: "W-1942 destructure in the parameter list",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError: ({ response: { data: { message } } }) => toast(message) });",
  },
  {
    name: "R-3244 a read in the default of a later parameter",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError: (q, _v, _c, t = q.message) => toast(t) });",
  },
  {
    name: "W-1942 destructure with no message",
    callee: "updatePayment.mutate",
    handlers: 1,
    code: "updatePayment.mutate(b, { onError: ({ response }) => toast(fixed) });",
  },
  {
    name: "W-1942 alias outside RECEIVERS",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError: (err) => { const b = err.response.data; toast(b.message); } });",
  },
  {
    name: "W-1942 differently named error parameter",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError: (failure) => toast(failure.message) });",
  },
  {
    name: "any receiver: reassigned alias",
    callee: "u.mutate",
    handlers: 1,
    errors: [READ],
    code: "u.mutate(x, { onError: (q) => { let z; z = q.response.data; toast(z.message); } });",
  },
  {
    name: "any receiver: destructured alias",
    callee: "u.mutate",
    handlers: 1,
    errors: [READ],
    code: "u.mutate(x, { onError: (q) => { const { data: zz } = q.response; toast(zz.message); } });",
  },
  {
    name: "any receiver: unknown name, plain and template access",
    callee: "u.mutate",
    handlers: 1,
    errors: [READ, READ],
    code: "u.mutate(x, { onError: (q) => { toast(whatever.message); toast(other[`message`]); } });",
  },
  {
    name: "any receiver: data.detail",
    callee: "u.mutate",
    handlers: 1,
    errors: [READ],
    code: "u.mutate(x, { onError: (q) => toast(q.response.data.detail) });",
  },
  {
    name: "W-1942 any other receiver is a read too (was: alias of something else)",
    callee: "updatePayment.mutate",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutate(b, { onError: (err) => { const x = other.thing; toast(x.message); } });",
  },
  {
    name: "W-1942 mutateAsync catch inline",
    callee: "updatePayment.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "updatePayment.mutateAsync(b).catch((err) => toast(err.message));",
  },
  {
    name: "W-1942 mutateAsync catch by name",
    callee: "updatePayment.mutateAsync",
    handlers: 1,
    errors: [READ],
    code: "const h = (e) => toast(e.response.data.message); updatePayment.mutateAsync(b).catch(h);",
  },
  {
    name: "W-1942 mutateAsync catch fixed copy",
    callee: "updatePayment.mutateAsync",
    handlers: 1,
    code: "updatePayment.mutateAsync(b).catch(() => toast(fixed));",
  },
  // the pin itself
  {
    name: "a renamed callee leaves 0 handlers where 2 are expected",
    callee: "updatePayment.mutate",
    handlers: 2,
    errors: ["handlerCount"],
    code: "updatePayments.mutate(b, { onError: () => toast(fixed) });",
  },
];

tester.run("no-raw-server-message: Part B pinned handlers", partB, {
  valid: B_CASES.filter((c) => !c.errors?.length).map(bCase),
  invalid: B_CASES.filter((c) => c.errors?.length).map(bCase),
});

tester.run("no-raw-server-message: two pins in one file", partB, {
  valid: [],
  invalid: [
    {
      name: "each pinned callee is checked",
      code: "a.mutate(x, { onError: (e) => toast(e.message) }); b.mutateAsync(y).catch((e) => toast(e.message));",
      filename: at("p.tsx"),
      options: pinOpts(["a.mutate", 1], ["b.mutateAsync", 1]),
      errors: times(READ, 2),
    },
  ],
});

/** The real invoice page: its payment edit save and row Void answer with fixed copy only, and the pin sees both. */
const PAGE = "app/(dashboard)/invoices/[id]/page.tsx";
// the page carries disables for rules this tester does not load: defuse the comments, keep every other byte
const pageSrc = fs.readFileSync(at(PAGE), "utf8").replace(/eslint-disable/g, "eslint_disable");
const pageOpts = [{ root: WEB, allowlist: ALLOWLIST, pins: PINNED_HANDLERS }];
const VOID_FIXED =
  'title: "Couldn\'t void this payment",\n            description: payEditCopy(err) ?? genericToastCopy(err),';

tester.run("no-raw-server-message: the real invoice page", partB, {
  valid: [{ name: "as shipped", code: pageSrc, filename: at(PAGE), options: pageOpts }],
  invalid: [
    {
      name: "a raw read in the row Void onError",
      code: pageSrc.replace(
        VOID_FIXED,
        VOID_FIXED.replace("genericToastCopy(err)", "err?.response?.data?.message"),
      ),
      filename: at(PAGE),
      options: pageOpts,
      errors: [{ messageId: READ }],
    },
    {
      name: "a renamed callee at the pinned file",
      code: pageSrc.replace(/updatePayment\.mutate\(/g, "updatePayments.mutate("),
      filename: at(PAGE),
      options: pageOpts,
      errors: [
        {
          messageId: "handlerCount",
          data: { callee: "updatePayment.mutate", found: 0, expected: 2 },
        },
      ],
    },
  ],
});

it("the Void mutation fixture really matches the page (a drifted page must not turn the mutation test into a no-op)", () => {
  expect(pageSrc.split(VOID_FIXED)).toHaveLength(2);
});
