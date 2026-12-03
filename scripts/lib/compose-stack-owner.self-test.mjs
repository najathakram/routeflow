#!/usr/bin/env node
// Self-test for scripts/lib/compose-stack-owner.mjs (I-191 guard). Plain node, no docker:
// `node scripts/lib/compose-stack-owner.self-test.mjs`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  STACK_PROJECT,
  parseWorkingDirs,
  samePath,
  splitForce,
  stackOwnerVerdict,
} from "./compose-stack-owner.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
let failures = 0;
let passed = 0;
const check = (name, got, want) => {
  const ok = JSON.stringify(got) === JSON.stringify(want);
  if (ok) passed++;
  else failures++;
  console.log(
    `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
  );
};

// Docker on Windows labels the working dir with backslashes.
const MAIN = String.raw`C:\ClaudeCode\routeflow`;
const TREE = String.raw`C:\ClaudeCode\wt\some-tree`;

check("the compose project is routeflow", STACK_PROJECT, "routeflow");
check(
  "docker output: one dir per container, blanks dropped, duplicates folded",
  parseWorkingDirs(`${MAIN}\n${MAIN}\n\n${TREE}\r\n`),
  [MAIN, TREE],
);
check(
  "windows paths compare case- and slash-insensitively",
  samePath("c:/claudecode/routeflow", MAIN, "win32"),
  true,
);
check("posix paths compare exactly", samePath("/a/RouteFlow", "/a/routeflow", "linux"), false);

check(
  "no running stack: down/reset may run",
  stackOwnerVerdict({ workingDirs: [], repoRoot: TREE, force: false, platform: "win32" }).ok,
  true,
);
check(
  "the stack is this folder's: may run",
  stackOwnerVerdict({ workingDirs: [TREE], repoRoot: TREE, force: false, platform: "win32" }).ok,
  true,
);

const refused = stackOwnerVerdict({
  workingDirs: [MAIN],
  repoRoot: TREE,
  force: false,
  platform: "win32",
});
check("REFUSAL: the stack belongs to another folder", refused.ok, false);
check("the refusal names the owning folder", refused.others, [MAIN]);
check("the refusal says how to override", /--force/.test(refused.message ?? ""), true);

const forced = stackOwnerVerdict({
  workingDirs: [MAIN],
  repoRoot: TREE,
  force: true,
  platform: "win32",
});
check("--force: runs anyway", forced.ok, true);
check("--force: still names the folder it acts on", forced.others, [MAIN]);

check(
  "unknown owner (docker not answering): may run, nothing to protect yet",
  stackOwnerVerdict({ workingDirs: null, repoRoot: TREE, force: false, platform: "win32" }).ok,
  true,
);

check(
  "--force after the command string is the guard's, not docker's",
  splitForce(["docker compose --profile app down -v", "--force"]),
  { args: ["docker compose --profile app down -v"], force: true },
);
check("no --force: args unchanged", splitForce(["docker compose down"]), {
  args: ["docker compose down"],
  force: false,
});

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
for (const s of ["local:down", "local:reset"])
  check(
    `${s} runs through local-env.mjs --stack-guard`,
    /local-env\.mjs --stack-guard --/.test(pkg.scripts[s] ?? ""),
    true,
  );
check("local:reset still removes volumes", /down -v/.test(pkg.scripts["local:reset"] ?? ""), true);

console.log(`\ncompose-stack-owner self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
