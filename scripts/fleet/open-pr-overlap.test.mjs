// open-pr-overlap: gh and the repo roots are injected seams; nothing here touches the network or git.
import assert from "node:assert/strict";
import test from "node:test";
import { findOverlap, main, relativize } from "./open-pr-overlap.mjs";

const ROOTS = ["C:/ClaudeCode/wt/x", "C:/ClaudeCode/routeflow"];
const row = (filename, previous = "") => JSON.stringify([filename, previous, "modified", 1, 1]);

/** gh stub: `pr list` returns the PRs, `api .../pulls/N/files` returns the REST jq lines (one page is enough here). */
const ghFor = (table) => (args) => {
  if (args[0] === "pr") {
    return JSON.stringify(table.map(({ number, title, isDraft }) => ({ number, title, isDraft })));
  }
  const n = Number(/pulls\/(\d+)\/files/.exec(args[2])[1]);
  return table.find((p) => p.number === n).rows.join("\n");
};

const TABLE = [
  { number: 1, title: "one", isDraft: false, rows: [row("a.ts"), row("b.ts")] },
  { number: 2, title: "two", isDraft: true, rows: [row("c.ts")] },
  { number: 3, title: "three", isDraft: false, rows: [row("b.ts"), row("c.ts")] },
];

test("findOverlap lists each PR with the files it shares", () => {
  const prs = TABLE.map((p) => ({
    ...p,
    paths: p.rows.map((r) => JSON.parse(r)[0]),
  }));
  assert.deepEqual(
    findOverlap(prs, ["b.ts", "c.ts"]).map((h) => [h.number, h.shared]),
    [
      [1, ["b.ts"]],
      [2, ["c.ts"]],
      [3, ["b.ts", "c.ts"]],
    ],
  );
});

test("main exits 1 and prints number, title, draft", async () => {
  const r = main(["b.ts", "./c.ts"], { gh: ghFor(TABLE), roots: ROOTS, repo: "o/r" });
  assert.equal(r.code, 1);
  assert.match(r.stdout.join("\n"), /#1\tone\tready\tb\.ts/);
  assert.match(r.stdout.join("\n"), /#2\ttwo\tdraft\tc\.ts/);
});

test("the old path of a renamed file overlaps", () => {
  const table = [{ number: 9, title: "mv", isDraft: false, rows: [row("new/b.ts", "old/a.ts")] }];
  const r = main(["old/a.ts"], { gh: ghFor(table), roots: ROOTS, repo: "o/r" });
  assert.equal(r.code, 1);
  assert.match(r.stdout[0], /#9\tmv\tready\told\/a\.ts/);
});

test("a PR with more than 100 files is read in full (paginated listing)", () => {
  const rows = Array.from({ length: 150 }, (_, i) => row(`gen/f${i}.ts`));
  rows.push(row("z/late.ts", "z/old-late.ts"));
  const table = [{ number: 7, title: "big", isDraft: false, rows }];
  const calls = [];
  const gh = (args) => {
    calls.push(args);
    return ghFor(table)(args);
  };
  const r = main(["gen/f149.ts", "z/old-late.ts"], { gh, roots: ROOTS, repo: "o/r" });
  assert.equal(r.code, 1);
  assert.match(r.stdout[0], /gen\/f149\.ts,z\/old-late\.ts|z\/old-late\.ts,gen\/f149\.ts/);
  assert.ok(
    calls.some((a) => a.includes("--paginate")),
    "must page the files API",
  );
});

test("main exits 0 when nothing overlaps", () => {
  assert.equal(main(["zzz.ts"], { gh: ghFor(TABLE), roots: ROOTS, repo: "o/r" }).code, 0);
});

test("relativize makes drive-letter and MSYS paths repo-relative and refuses outsiders", () => {
  assert.equal(relativize("C:/ClaudeCode/routeflow/apps/x.ts", ROOTS), "apps/x.ts");
  assert.equal(relativize("/c/ClaudeCode/routeflow/apps/x.ts", ROOTS), "apps/x.ts");
  assert.equal(relativize("C:/ClaudeCode/wt/x/apps/y.ts", ROOTS), "apps/y.ts");
  assert.equal(relativize("apps/x.ts", ROOTS), "apps/x.ts");
  assert.equal(relativize("D:/elsewhere/x.ts", ROOTS), null);
});

test("an absolute path overlaps once made relative, and an outside one exits 2", () => {
  const opts = { gh: ghFor(TABLE), roots: ROOTS, repo: "o/r" };
  assert.equal(main(["/c/ClaudeCode/routeflow/b.ts"], opts).code, 1);
  assert.equal(main(["D:/elsewhere/b.ts"], opts).code, 2);
});

test("main exits 2 with no files and 3 on a gh failure", () => {
  assert.equal(main([], { roots: ROOTS }).code, 2);
  const gh = () => {
    throw new Error("x");
  };
  assert.equal(main(["a.ts"], { gh, roots: ROOTS, repo: "o/r" }).code, 3);
});
