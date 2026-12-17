import { test } from "node:test";
import assert from "node:assert/strict";
import { locate } from "./steps.mjs";

const fakePage = () => {
  const calls = [];
  return {
    calls,
    getByLabel: (...a) => (calls.push(["getByLabel", ...a]), "L"),
    getByRole: (...a) => (calls.push(["getByRole", ...a]), "R"),
  };
};

test('"exact": true reaches getByLabel and getByRole; anything else stays loose', () => {
  const p = fakePage();
  locate(p, "fill", { label: "Copy address 1", value: "x", exact: true });
  locate(p, "fill", { label: "Copy address 1", value: "x" });
  locate(p, "fill", { label: "Copy address 1", value: "x", exact: "true" });
  locate(p, "click", { role: "button", name: "Copy address 1", exact: true });
  locate(p, "click", { role: "button", name: "Copy address 1" });
  assert.deepEqual(p.calls, [
    ["getByLabel", "Copy address 1", { exact: true }],
    ["getByLabel", "Copy address 1", { exact: false }],
    ["getByLabel", "Copy address 1", { exact: false }],
    ["getByRole", "button", { name: "Copy address 1", exact: true }],
    ["getByRole", "button", { name: "Copy address 1", exact: false }],
  ]);
});

test("select resolves through getByLabel with the same exact rule", () => {
  const p = fakePage();
  locate(p, "select", { label: "Status", value: "paid", exact: true });
  locate(p, "select", { label: "Status", value: "paid" });
  assert.deepEqual(p.calls, [
    ["getByLabel", "Status", { exact: true }],
    ["getByLabel", "Status", { exact: false }],
  ]);
});
