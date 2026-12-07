// pr-review-pack: red-first tests. gh, git and review-pack are injected seams; nothing here touches the network.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { defaultOut, detectMoves, main } from "./pr-review-pack.mjs";

const PR = {
  headRefOid: "abcdef0123456789abcdef0123456789abcdef01",
  baseRefName: "master",
  title: "feat: thing",
  body: "Closes #1",
  files: [{ path: "a.ts" }, { path: "b.ts" }],
};

function deps(over = {}) {
  const calls = { review: [], git: [] };
  return {
    calls,
    gh: () => JSON.stringify(PR),
    git: (args) => {
      calls.git.push(args);
      if (args[0] === "diff" && args[1] === "--name-only") return "a.ts\nb.ts\n";
      return "";
    },
    readSource: () => "",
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

test("defaultOut names the file <PR>-<sha8> under local-assets/review-packs", () => {
  assert.equal(
    defaultOut("/r", 5, PR.headRefOid).replace(/\\/g, "/"),
    "/r/local-assets/review-packs/5-abcdef01.md",
  );
});

test("full read diffs base...head and reads the PR file list", () => {
  const d = deps();
  const r = main(["12"], d);
  assert.equal(r.code, 0);
  const argv = d.calls.review[0];
  assert.equal(argv[argv.indexOf("--base") + 1], `origin/master...${PR.headRefOid}`);
  assert.equal(argv[argv.indexOf("--files") + 1], "a.ts,b.ts");
  assert.ok(argv[argv.indexOf("--out") + 1].replace(/\\/g, "/").endsWith("/12-abcdef01.md"));
});

test("--since makes a delta read since..head", () => {
  const d = deps();
  const r = main(["12", "--since", "1111111"], d);
  assert.equal(r.code, 0);
  const argv = d.calls.review[0];
  assert.equal(argv[argv.indexOf("--base") + 1], `1111111..${PR.headRefOid}`);
});

test("--plan with --section feeds only that section as the spec", () => {
  const d = deps();
  const plan = path.join(d.cwd, "plan.md");
  fs.writeFileSync(plan, "# P\n\n## Alpha\n\nalpha text\n\n## Beta\n\nbeta text\n");
  const seen = {};
  d.reviewPack = (argv) => {
    seen.plan = fs.readFileSync(argv[argv.indexOf("--plan") + 1], "utf8");
    return { code: 0, stdout: [], stderr: [] };
  };
  main(["12", "--plan", plan, "--section", "Beta"], d);
  assert.match(seen.plan, /beta text/);
  assert.doesNotMatch(seen.plan, /alpha text/);
});

test("--section without --plan is a usage error", () => {
  assert.equal(main(["12", "--section", "Beta"], deps()).code, 2);
  assert.equal(main([], deps()).code, 2);
});

test("a gh failure exits 3", () => {
  const d = deps({
    gh: () => {
      throw new Error("no network");
    },
  });
  assert.equal(main(["12"], d).code, 3);
});

test("detectMoves finds a function removed from one file and added verbatim to another", () => {
  const body = "function helper(x) {\n  return x + 1;\n}\n";
  const src = {
    "s:a.ts": body + "function keep() {\n  return 1;\n}\n",
    "h:a.ts": "function keep() {\n  return 1;\n}\n",
    "s:b.ts": "",
    "h:b.ts": body,
  };
  const moves = detectMoves({
    files: ["a.ts", "b.ts"],
    since: "s",
    head: "h",
    readSource: (spec) => src[spec] ?? "",
  });
  assert.equal(moves.length, 1);
  assert.deepEqual([moves[0].from, moves[0].to, moves[0].names], ["a.ts", "b.ts", ["helper"]]);
  assert.equal(moves[0].result.ok, true);
});

test("detectMoves reports nothing when no function crossed files", () => {
  const moves = detectMoves({
    files: ["a.ts"],
    since: "s",
    head: "h",
    readSource: () => "function f() {\n  return 1;\n}\n",
  });
  assert.deepEqual(moves, []);
});

test("a delta that moved code appends a verbatim-move section to the pack", () => {
  const body = "function helper(x) {\n  return x + 1;\n}\n";
  const d = deps({
    readSource: (spec) => ({ [`s:a.ts`]: body, [`${PR.headRefOid}:b.ts`]: body })[spec] ?? "",
  });
  const out = path.join(d.cwd, "o.md");
  const r = main(["12", "--since", "s", "--out", out], d);
  assert.equal(r.code, 0);
  assert.match(fs.readFileSync(out, "utf8"), /## Verbatim move check[\s\S]*helper/);
});
