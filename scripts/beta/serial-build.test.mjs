import { test } from "node:test";
import assert from "node:assert/strict";
import { serialBuildCommands } from "./run-next-steps.mjs";

const cmd = (svc) =>
  `node scripts/local-env.mjs --build-sha -- "docker compose --profile app build ${svc}"`;

test("unset or empty: no commands, no refusal", () => {
  const logs = [];
  assert.deepEqual(
    serialBuildCommands(undefined, (m) => logs.push(m)),
    [],
  );
  assert.deepEqual(
    serialBuildCommands("", (m) => logs.push(m)),
    [],
  );
  assert.deepEqual(logs, []);
});
test('"1": api, migrate, web in that order, through local-env --build-sha', () => {
  assert.deepEqual(serialBuildCommands("1"), [
    [
      "node",
      ["scripts/local-env.mjs", "--build-sha", "--", "docker compose --profile app build api"],
    ],
    [
      "node",
      ["scripts/local-env.mjs", "--build-sha", "--", "docker compose --profile app build migrate"],
    ],
    [
      "node",
      ["scripts/local-env.mjs", "--build-sha", "--", "docker compose --profile app build web"],
    ],
  ]);
  assert.ok(cmd("api").includes("build api"));
});
test("anything else is refused with a log line and builds nothing", () => {
  const logs = [];
  assert.deepEqual(
    serialBuildCommands("yes", (m) => logs.push(m)),
    [],
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /BETA_SERIAL_BUILD/);
});
