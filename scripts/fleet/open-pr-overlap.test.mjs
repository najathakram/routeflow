// open-pr-overlap: gh is an injected seam; nothing here touches the network.
import assert from "node:assert/strict";
import test from "node:test";
import { findOverlap, main } from "./open-pr-overlap.mjs";

const PRS = [
  { number: 1, title: "one", isDraft: false, files: [{ path: "a.ts" }, { path: "b.ts" }] },
  { number: 2, title: "two", isDraft: true, files: [{ path: "c.ts" }] },
  { number: 3, title: "three", isDraft: false, files: [{ path: "b.ts" }, { path: "c.ts" }] },
];

test("findOverlap lists each PR with the files it shares", () => {
  const hits = findOverlap(PRS, ["b.ts", "c.ts"]);
  assert.deepEqual(
    hits.map((h) => [h.number, h.shared]),
    [
      [1, ["b.ts"]],
      [2, ["c.ts"]],
      [3, ["b.ts", "c.ts"]],
    ],
  );
});

test("findOverlap normalises backslashes and leading ./", () => {
  assert.equal(findOverlap(PRS, ["./a.ts"]).length, 1);
  assert.equal(findOverlap(PRS, ["." + String.fromCharCode(92) + "a.ts"]).length, 1);
});

test("main exits 1 and prints number, title, draft when a PR overlaps", () => {
  const r = main(["b.ts"], { gh: () => JSON.stringify(PRS) });
  assert.equal(r.code, 1);
  assert.match(r.stdout.join("\n"), /#1\tone\tready/);
  assert.match(r.stdout.join("\n"), /#3\tthree\tready/);
});

test("main marks drafts", () => {
  const r = main(["c.ts"], { gh: () => JSON.stringify(PRS) });
  assert.match(r.stdout.join("\n"), /#2\ttwo\tdraft/);
});

test("main exits 0 when nothing overlaps", () => {
  assert.equal(main(["zzz.ts"], { gh: () => JSON.stringify(PRS) }).code, 0);
});

test("main exits 2 with no files and 3 on a gh failure", () => {
  assert.equal(main([], { gh: () => "[]" }).code, 2);
  assert.equal(
    main(["a.ts"], {
      gh: () => {
        throw new Error("x");
      },
    }).code,
    3,
  );
});
