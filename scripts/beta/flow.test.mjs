import { test } from "node:test";
import assert from "node:assert/strict";
import { createCollector } from "./flow.mjs";
import { assertLogin } from "./capture.mjs";
import { mechanicalFailures } from "./judge.mjs";

test("MF4 a 401 logged before sign-in finishes leaves the row ok", () => {
  const c = createCollector();
  c.failedRequests.push({ status: 401, url: "/api/v1/auth/me" });
  c.consoleErrors.push("Failed to load resource: 401");
  c.reset(); // called right after sign-in
  assert.deepEqual(
    mechanicalFailures([{ row: "r", width: 390, step: "goto", ok: true, ...c.snapshot() }]),
    [],
  );
  c.failedRequests.push({ status: 500, url: "/api/v1/x" });
  assert.equal(
    mechanicalFailures([{ row: "r", width: 390, step: "goto", ok: true, ...c.snapshot() }]).length,
    1,
  );
});
test("MF4 unset login variables refuse before anything launches", () => {
  assert.throws(() => assertLogin({}), /BETA_LOGIN_USER/);
  assert.throws(() => assertLogin({ BETA_LOGIN_USER: "u" }), /BETA_LOGIN_PASS/);
  assert.doesNotThrow(() => assertLogin({ BETA_LOGIN_USER: "u", BETA_LOGIN_PASS: "p" }));
});
