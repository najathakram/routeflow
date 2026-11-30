import test from "node:test";
import assert from "node:assert/strict";
import { findSelfTests, runSelfTests } from "./run-self-tests.mjs";

const tree = {
  t: [{ name: "a.self-test.mjs" }, { name: "node_modules", dir: true }, { name: "sub", dir: true }],
  "t/sub": [{ name: "b.self-test.mjs" }, { name: "c.mjs" }],
};
const fsImpl = {
  readdirSync(d) {
    const key = d.split("\\").join("/");
    if (!tree[key]) throw new Error("ENOENT");
    return tree[key].map((e) => ({ name: e.name, isDirectory: () => Boolean(e.dir) }));
  },
};
const quiet = { log() {}, error() {} };

test("finds self-tests, skips node_modules and other files, ignores missing dirs", () => {
  const got = findSelfTests(["t", "nope"], fsImpl).map((p) => p.split("\\").join("/"));
  assert.deepEqual(got, ["t/a.self-test.mjs", "t/sub/b.self-test.mjs"]);
});
test("exit code reflects failures", () => {
  assert.equal(runSelfTests(["t"], { fsImpl, log: quiet, spawn: () => ({ status: 0 }) }), 0);
  assert.equal(
    runSelfTests(["t"], {
      fsImpl,
      log: quiet,
      spawn: (_n, a) => ({ status: a[0].includes("b.") ? 1 : 0 }),
    }),
    1,
  );
});
