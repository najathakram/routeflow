#!/usr/bin/env node
// Machine-wide heavy-job slot CLI (see scripts/lib/heavy-slot.mjs and
// docs/runbooks/shared-host-heavy-slot.md).
//
//   node scripts/heavy-slot.mjs run --label <x> [--branch <b>] [--max-min <n>] -- <cmd...>   wait for the slot, run, release
//   node scripts/heavy-slot.mjs status                                        holder, queue, last runs
import { fileURLToPath } from "node:url";
import path from "node:path";
import { ensureGitHooks } from "./lib/check-git-hooks.mjs";
import {
  DEFAULT_MAX_HOLD_MIN,
  HOLD_CAP_EXIT_CODE,
  HeavySlotTimeout,
  INSTALL_FLOOR_EXIT_CODE,
  InstallFloorError,
  bareNpmReason,
  isNpmInstall,
  jobKind,
  npmInstallPrefix,
  TIMEOUT_EXIT_CODE,
  formatStatus,
  resolveDir,
  spawnAsync,
  unslottedReason,
  withHeavySlot,
} from "./lib/heavy-slot.mjs";
import { formatSeatStatus, locksDir, verifyCap } from "./lib/verify-seats.mjs";

/** The longest job that may still go first with --max-min. */
export const SHORT_MAX_MIN = 5;

const USAGE = `heavy-slot.mjs — one heavy local job at a time per host

Usage:
  node scripts/heavy-slot.mjs run --label <x> [--branch <b>] [--max-min <n>] -- <command> [args...]
  node scripts/heavy-slot.mjs status

--max-min <n>: a short job (at most ${SHORT_MAX_MIN} minutes) goes ahead of the ordinary ones, and is ended after n minutes
     in its slot (exit ${HOLD_CAP_EXIT_CODE}). Queue a longer one without it.

Env: RF_HEAVY_SLOT_DIR, RF_HEAVY_SLOTS (default 1), RF_HEAVY_SLOT_MAX_WAIT_MIN (default 720),
     RF_HEAVY_SLOT_MAX_HOLD_MIN (default ${DEFAULT_MAX_HOLD_MIN}), RF_HEAVY_SLOT=off (run unguarded, loud warning), CI (no slot).
`;

/** { help } | { status } | { label, branch, maxMin, cmd, args }; throws on bad usage. */
export function parseCli(argv) {
  const [verb, ...rest] = argv;
  if (!verb || verb === "--help" || verb === "-h") return { help: true };
  if (verb === "status") return { status: true };
  if (verb !== "run") throw new Error(`unknown command ${JSON.stringify(verb)}`);
  const sep = rest.indexOf("--");
  if (sep === -1 || rest.length <= sep + 1) throw new Error("run needs `-- <command...>`");
  const opts = { label: "manual", branch: undefined };
  const flags = rest.slice(0, sep);
  for (let i = 0; i < flags.length; i++) {
    if (flags[i] === "--label" && flags[i + 1]) opts.label = flags[++i];
    else if (flags[i] === "--branch" && flags[i + 1] !== undefined) opts.branch = flags[++i];
    else if (flags[i] === "--max-min") {
      opts.maxMin = Number(flags[++i]);
      if (!(opts.maxMin > 0 && opts.maxMin <= SHORT_MAX_MIN))
        throw new Error(`--max-min needs a number of minutes above 0, at most ${SHORT_MAX_MIN}`);
    } else throw new Error(`unknown or incomplete flag ${JSON.stringify(flags[i])}`);
  }
  const [cmd, ...args] = rest.slice(sep + 1);
  return { ...opts, cmd, args };
}

/**
 * After a SUCCESSFUL npm install (the `--ignore-scripts` form this CLI insists on), the tree has no `.husky/_`:
 * copy the main checkout's hooks into the install's own tree (`--prefix`/`-C`, else cwd; no husky, no git config write). Never changes the job's exit code.
 */
export function afterRun(
  cmd,
  args,
  status,
  { ensure = ensureGitHooks, cwd = process.cwd(), log = console.log, warn = console.warn } = {},
) {
  if (status !== 0 || !isNpmInstall(cmd, args)) return;
  try {
    const prefix = npmInstallPrefix(cmd, args);
    const r = ensure({ cwd: prefix ? path.resolve(cwd, prefix) : cwd });
    (r.ok ? log : warn)(`heavy-slot: ${r.message}`);
  } catch (e) {
    warn(`heavy-slot: could not ensure git hooks: ${e instanceof Error ? e.message : e}`);
  }
}

export async function main(
  argv = process.argv.slice(2),
  { after = afterRun, spawn = spawnAsync, slotOpts = {} } = {},
) {
  let cli;
  try {
    cli = parseCli(argv);
  } catch (e) {
    console.error(`heavy-slot: ${e.message}\n\n${USAGE}`);
    return 2;
  }
  if (cli.help) {
    console.log(USAGE);
    return 0;
  }
  if (cli.status) {
    console.log(formatStatus(resolveDir()));
    const { cap, source } = verifyCap({ env: process.env });
    console.log(formatSeatStatus({ dir: locksDir(process.env), cap, capSource: source }));
    return 0;
  }
  const refusal = bareNpmReason(cli.cmd, cli.args);
  if (refusal) {
    console.error(refusal);
    return 2;
  }
  const job = async () => {
    let r = await spawn(cli.cmd, cli.args);
    // Windows .cmd shims (npm, npx) need a shell; retry once that way on a plain ENOENT.
    if (r.error?.code === "ENOENT" && process.platform === "win32") {
      r = await spawn(cli.cmd, cli.args, { shell: true });
    }
    if (r.error) console.error(`heavy-slot: ${r.error.message}`);
    after(cli.cmd, cli.args, r.status);
    return r.status ?? 1;
  };
  // A6: a push or a whole verify takes its own seat and slot inside; holding one around it deadlocked the queue.
  const unslotted = unslottedReason(cli.cmd, cli.args);
  if (unslotted) {
    console.error(unslotted);
    return job();
  }
  // The limit is the price of the front place: the holder's own hold cap ends the job there.
  const short = cli.maxMin && { priority: "high", maxHoldMs: cli.maxMin * 60_000 };
  try {
    const code = await withHeavySlot(
      {
        label: cli.label,
        branch: cli.branch,
        kind: jobKind(cli.cmd, cli.args),
        ...short,
        ...slotOpts,
      },
      job,
    );
    if (short && code === HOLD_CAP_EXIT_CODE)
      console.error(
        `heavy-slot: "${cli.label}" ran past its --max-min ${cli.maxMin} limit and was ended; queue it again without --max-min.`,
      );
    return code;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    if (e instanceof InstallFloorError) return INSTALL_FLOOR_EXIT_CODE;
    return e instanceof HeavySlotTimeout ? TIMEOUT_EXIT_CODE : 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => process.exit(code));
}
