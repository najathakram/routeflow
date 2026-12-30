#!/usr/bin/env node
// Self-test for scripts/lib/compose-stack-owner.mjs (I-191 guard). Plain node, no docker:
// `node scripts/lib/compose-stack-owner.self-test.mjs`.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
// Namespace import: a missing export fails its own checks instead of crashing the whole run.
import * as guard from "./compose-stack-owner.mjs";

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
const call = (fn, ...a) => (typeof guard[fn] === "function" ? guard[fn](...a) : `no export ${fn}`);
const verdict = (o) =>
  call("stackOwnerVerdict", { repoRoot: TREE, force: false, platform: "win32", ...o });

// Docker on Windows labels the working dir with backslashes.
const MAIN = String.raw`C:\ClaudeCode\routeflow`;
const TREE = String.raw`C:\ClaudeCode\wt\some-tree`;
const VOLS = ["routeflow_postgres_data", "routeflow_redis_data"];

check(
  "the compose project is routeflow unless COMPOSE_PROJECT_NAME says so",
  guard.STACK_PROJECT,
  process.env.COMPOSE_PROJECT_NAME || "routeflow",
);
// W-894: the guard must judge the project the command will act on.
process.env.COMPOSE_PROJECT_NAME = "acme-second";
const second = await import("./compose-stack-owner.mjs?second");
const asked = [];
second.readStackWorkingDirs(
  (_bin, args) => (asked.push(args.join(" ")), { status: 0, stdout: "" }),
);
check(
  "a second project: the guard reads that project's containers",
  [second.STACK_PROJECT, asked[0].includes("com.docker.compose.project=acme-second")],
  ["acme-second", true],
);

// --- reading docker's answer -------------------------------------------------------------------
check(
  "docker output: one dir per container, duplicates folded",
  call("parseWorkingDirs", `${MAIN}\n${MAIN}\n${TREE}\r\n`),
  [MAIN, TREE],
);
check("docker output: no containers is an empty list", call("parseWorkingDirs", ""), []);
check(
  "docker output: a container with a blank label is kept as an unknown owner",
  call("parseWorkingDirs", `${MAIN}\n\n`),
  [MAIN, ""],
);
check("volume output: one name per line", call("parseVolumes", `${VOLS[0]}\r\n${VOLS[1]}\n`), VOLS);
check(
  "down -v removes volumes",
  call("removesVolumes", "docker compose --profile app down -v"),
  true,
);
check(
  "down --volumes removes volumes",
  call("removesVolumes", "docker compose down --volumes"),
  true,
);
check(
  "plain down keeps volumes",
  call("removesVolumes", "docker compose --profile app down"),
  false,
);

check(
  "windows paths compare case- and slash-insensitively",
  call("samePath", "c:/claudecode/routeflow", MAIN, "win32"),
  true,
);
check(
  "posix paths compare exactly",
  call("samePath", "/a/RouteFlow", "/a/routeflow", "linux"),
  false,
);

// --- known owner -------------------------------------------------------------------------------
check("the stack is this folder's: may run", verdict({ workingDirs: [TREE] }).ok, true);
check(
  "this folder's stack, -v: may run (the volumes are this folder's too)",
  verdict({ workingDirs: [TREE], volumes: VOLS, removesVolumes: true }).ok,
  true,
);

const refused = verdict({ workingDirs: [MAIN] });
check("REFUSAL: the stack belongs to another folder", refused.ok, false);
check("the refusal names the owning folder", refused.others, [MAIN]);
check("the refusal says how to override", /--force/.test(refused.message ?? ""), true);

const forced = verdict({ workingDirs: [MAIN], force: true });
check("--force: runs anyway", forced.ok, true);
check("--force: still names the folder it acts on", forced.others, [MAIN]);

// --- unknown owner refuses (R-1400 F1) ---------------------------------------------------------
const silent = verdict({ workingDirs: null });
check("REFUSAL: docker not answering, owner unknown", silent.ok, false);
check("the docker refusal says how to override", /--force/.test(silent.message ?? ""), true);
check(
  "--force: docker not answering runs anyway",
  verdict({ workingDirs: null, force: true }).ok,
  true,
);

const blank = verdict({ workingDirs: [TREE, ""] });
check("REFUSAL: a container with a blank working_dir label", blank.ok, false);
check(
  "the blank-label refusal says the owner is unknown",
  /unknown/i.test(blank.message ?? ""),
  true,
);

const volumesOnly = verdict({ workingDirs: [], volumes: VOLS, removesVolumes: true });
check("REFUSAL: down -v with no container but the project's volumes left", volumesOnly.ok, false);
check(
  "the volumes refusal names the volumes",
  VOLS.every((v) => (volumesOnly.message ?? "").includes(v)),
  true,
);
check(
  "REFUSAL: down -v with no container and docker volume ls not answering",
  verdict({ workingDirs: [], volumes: null, removesVolumes: true }).ok,
  false,
);
check(
  "--force: down -v with volumes left runs anyway",
  verdict({ workingDirs: [], volumes: VOLS, removesVolumes: true, force: true }).ok,
  true,
);
check(
  "down -v with no container and no volume: nothing to protect, may run",
  verdict({ workingDirs: [], volumes: [], removesVolumes: true }).ok,
  true,
);
check(
  "plain down with no container: nothing to remove, may run",
  verdict({ workingDirs: [], volumes: VOLS, removesVolumes: false }).ok,
  true,
);

// --- --force belongs to the guard only (R-1400 L1) ---------------------------------------------
check(
  "--stack-guard: a trailing --force is the guard's, not docker's",
  call("splitForce", ["docker compose --profile app down -v", "--force"], { guarded: true }),
  { args: ["docker compose --profile app down -v"], force: true },
);
check(
  "other local-env modes: --force stays with the wrapped command",
  call("splitForce", ["node scripts/seed.mjs", "--force"], { guarded: false }),
  { args: ["node scripts/seed.mjs", "--force"], force: false },
);
check(
  "no --force: args unchanged",
  call("splitForce", ["docker compose down"], { guarded: true }),
  {
    args: ["docker compose down"],
    force: false,
  },
);

// --- wiring ------------------------------------------------------------------------------------
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
for (const s of ["local:down", "local:reset", "db:down"])
  check(
    `${s} runs through local-env.mjs --stack-guard`,
    /local-env\.mjs --stack-guard --/.test(pkg.scripts[s] ?? ""),
    true,
  );
check("local:reset still removes volumes", /down -v/.test(pkg.scripts["local:reset"] ?? ""), true);
const localEnv = fs.readFileSync(path.join(ROOT, "scripts", "local-env.mjs"), "utf8");
check(
  "local-env splits --force only under --stack-guard",
  /splitForce\(argv\.slice\(sep \+ 1\),\s*\{\s*guarded:\s*flags\.has\("--stack-guard"\),?\s*\}\)/.test(
    localEnv,
  ),
  true,
);
check(
  "local-env reads the project's volumes for the guard",
  /readStackVolumes\(\)/.test(localEnv) && /removesVolumes\(command\)/.test(localEnv),
  true,
);

console.log(`\ncompose-stack-owner self-test: ${passed} passed, ${failures} failed`);
process.exit(failures ? 1 : 0);
