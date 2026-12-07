// pr-review-pack: gh, git, review-pack and the move check are injected seams; nothing here touches the network.
// The move rows use a stub move check (pure logic, no typescript, so tool-tests runs them); three more rows run the
// real verbatim-move-check and skip where typescript is not installed.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultOut, detectMoves, main } from "./pr-review-pack.mjs";

const mc = await import("../verbatim-move-check.mjs").catch(() => null);
const needsTs = { skip: mc ? false : "typescript is not installed" };

const HEAD = "abcdef0123456789abcdef0123456789abcdef01";
const PR = { headRefOid: HEAD, baseRefName: "master", title: "feat: thing", body: "Closes #1" };
const row = (filename, previous = "") => JSON.stringify([filename, previous, "modified", 1, 1]);

/** A stub move check: a "function" is a line `fn <name> <body>`; checkMove compares bodies of the named ones. */
const stubFns = (_file, text) => {
  const m = new Map();
  for (const l of text.split("\n")) {
    const x = /^fn (\w+) (.*)$/.exec(l);
    if (x) m.set(x[1], x[2]);
  }
  return m;
};
const stubCheck = ({ oldText, newText, methods }) => {
  const o = stubFns("", oldText);
  const n = stubFns("", newText);
  const rows = methods.map((name) => ({
    name,
    ok: o.get(name) === n.get(name),
    why: o.get(name) === n.get(name) ? "verbatim" : "body differs",
  }));
  return { ok: rows.every((r) => r.ok), rows };
};
const STUB = { checkMove: stubCheck, functionBodies: stubFns };

function deps(over = {}) {
  const calls = { review: [], git: [] };
  return {
    calls,
    repo: "o/r",
    gh: (args) =>
      args[0] === "api" ? (over.rows ?? [row("a.ts"), row("b.ts")]).join("\n") : JSON.stringify(PR),
    git: (args) => {
      calls.git.push(args);
      if (args[0] === "diff") return "a.ts\nb.ts\n";
      if (args[0] === "cat-file" && String(args[2]).startsWith("dead"))
        throw new Error("bad object");
      return "";
    },
    readSource: () => "",
    moveCheck: STUB,
    reviewPack: (argv) => {
      calls.review.push(argv);
      const out = argv[argv.indexOf("--out") + 1];
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, "# Review pack\n");
      return { code: 0, stdout: ["{}"], stderr: [] };
    },
    cwd: fs.mkdtempSync(path.join(os.tmpdir(), "prp-")),
    ...over,
  };
}
const arg = (d, flag) => d.calls.review[0][d.calls.review[0].indexOf(flag) + 1];

test("defaultOut names the file <PR>-<sha8> under local-assets/review-packs", () => {
  assert.equal(
    defaultOut("/r", 5, HEAD).replace(/\\/g, "/"),
    "/r/local-assets/review-packs/5-abcdef01.md",
  );
});

test("full read fetches the base, diffs base...head and lists old and new paths of every file", async () => {
  const d = deps({ rows: [row("new/b.ts", "old/a.ts"), row("c.ts")] });
  const r = await main(["12"], d);
  assert.equal(r.code, 0);
  assert.equal(arg(d, "--base"), `origin/master...${HEAD}`);
  assert.deepEqual(arg(d, "--files").split(",").sort(), ["c.ts", "new/b.ts", "old/a.ts"]);
  assert.ok(d.calls.git.some((a) => a[0] === "fetch" && a.includes("master")));
  assert.ok(arg(d, "--out").replace(/\\/g, "/").endsWith("/12-abcdef01.md"));
});

test("a PR with more than 100 files keeps every one", async () => {
  const rows = Array.from({ length: 130 }, (_, i) => row(`gen/f${i}.ts`));
  const d = deps({ rows });
  await main(["12"], d);
  assert.equal(arg(d, "--files").split(",").length, 130);
});

test("--since is a delta read: since..head over the files changed in it, with --no-renames", async () => {
  const d = deps();
  const r = await main(["12", "--since", "1111111"], d);
  assert.equal(r.code, 0);
  assert.equal(arg(d, "--base"), `1111111..${HEAD}`);
  const diff = d.calls.git.find((a) => a[0] === "diff");
  assert.ok(diff.includes("--no-renames") && diff.includes(`1111111..${HEAD}`));
});

test("--since is validated: a non-sha is a usage error, an unknown commit exits 3", async () => {
  assert.equal((await main(["12", "--since", "--output=x"], deps())).code, 2);
  assert.equal((await main(["12", "--since", "deadbeef"], deps())).code, 3);
});

test("an empty delta says so and exits 0", async () => {
  const d = deps({ git: (a) => (a[0] === "diff" ? "" : "") });
  const r = await main(["12", "--since", "1111111"], d);
  assert.equal(r.code, 0);
  assert.match(r.stdout.join("\n"), /no change since 1111111/);
  assert.equal(d.calls.review.length, 0);
});

test("--plan with --section feeds only that section as the spec", async () => {
  const d = deps();
  const plan = path.join(d.cwd, "plan.md");
  fs.writeFileSync(plan, "# P\n\n## Alpha\n\nalpha text\n\n## Beta\n\nbeta text\n");
  const seen = {};
  d.reviewPack = (argv) => {
    seen.plan = fs.readFileSync(argv[argv.indexOf("--plan") + 1], "utf8");
    return { code: 0, stdout: [], stderr: [] };
  };
  await main(["12", "--plan", plan, "--section", "Beta"], d);
  assert.match(seen.plan, /beta text/);
  assert.doesNotMatch(seen.plan, /alpha text/);
});

test("usage errors exit 2 and a gh failure exits 3", async () => {
  assert.equal((await main(["12", "--section", "Beta"], deps())).code, 2);
  assert.equal((await main([], deps())).code, 2);
  const d = deps({
    gh: () => {
      throw new Error("no network");
    },
  });
  assert.equal((await main(["12"], d)).code, 3);
});

const BODY = "fn helper x+1";
const reader = (table) => (spec) => table[spec] ?? "";

test("detectMoves pairs a function removed from one file and added to another (stub)", () => {
  const moves = detectMoves({
    files: ["a.ts", "b.ts"],
    since: "s",
    head: "h",
    readSource: reader({ "s:a.ts": `${BODY}\nfn keep 1`, "h:a.ts": "fn keep 1", "h:b.ts": BODY }),
    ...STUB,
  });
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].from, moves[0].to, moves[0].names], ["a.ts", "b.ts", ["helper"]]);
  assert.equal(moves[0].result.ok, true);
});

test("detectMoves still pairs when the source file keeps a same-name delegate (class method -> module function)", () => {
  const moves = detectMoves({
    files: ["svc.ts", "fn.ts"],
    since: "s",
    head: "h",
    readSource: reader({
      "s:svc.ts": "fn total this.prisma.a(x)+1",
      "h:svc.ts": "fn total total(this,x)",
      "h:fn.ts": "fn total deps.prisma.a(x)+1",
    }),
    ...STUB,
  });
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].from, moves[0].to, moves[0].names], ["svc.ts", "fn.ts", ["total"]]);
});

test("detectMoves reports nothing when no function crossed files (stub)", () => {
  const moves = detectMoves({
    files: ["a.ts"],
    since: "s",
    head: "h",
    readSource: reader({ "s:a.ts": "fn f 1", "h:a.ts": "fn f 1" }),
    ...STUB,
  });
  assert.deepEqual(moves, []);
});

test("a delta that moved code appends a verbatim-move section to the pack (stub)", async () => {
  const d = deps({ readSource: reader({ "s:a.ts": BODY, [`${HEAD}:b.ts`]: BODY }) });
  const out = path.join(d.cwd, "o.md");
  const r = await main(["12", "--since", "1111111", "--out", out], {
    ...d,
    readSource: reader({ "1111111:a.ts": BODY, [`${HEAD}:b.ts`]: BODY }),
  });
  assert.equal(r.code, 0);
  assert.match(fs.readFileSync(out, "utf8"), /## Verbatim move check[\s\S]*helper: verbatim/);
});

const REAL_BODY = "function helper(x) {\n  return x + 1;\n}\n";
test("real move check: a verbatim move is found", needsTs, () => {
  const moves = detectMoves({
    files: ["a.ts", "b.ts"],
    since: "s",
    head: "h",
    readSource: reader({ "s:a.ts": REAL_BODY, "h:b.ts": REAL_BODY }),
    checkMove: mc.checkMove,
    functionBodies: mc.functionBodies,
  });
  assert.equal(moves[0].result.ok, true);
});

test("real move check: a same-name delegate in the class still pairs", needsTs, () => {
  const moves = detectMoves({
    files: ["svc.ts", "fn.ts"],
    since: "s",
    head: "h",
    readSource: reader({
      "s:svc.ts": "class S {\n  total(x) {\n    return this.prisma.a(x) + 1;\n  }\n}\n",
      "h:svc.ts": "class S {\n  total(x) {\n    return total(this, x);\n  }\n}\n",
      "h:fn.ts": "export function total(deps, x) {\n  return deps.prisma.a(x) + 1;\n}\n",
    }),
    checkMove: mc.checkMove,
    functionBodies: mc.functionBodies,
  });
  assert.equal(moves.length, 1);
  assert.equal(moves[0].result.ok, true);
});

test("real move check: nothing crossed files", needsTs, () => {
  assert.deepEqual(
    detectMoves({
      files: ["a.ts"],
      since: "s",
      head: "h",
      readSource: reader({ "s:a.ts": REAL_BODY, "h:a.ts": REAL_BODY }),
      checkMove: mc.checkMove,
      functionBodies: mc.functionBodies,
    }),
    [],
  );
});
