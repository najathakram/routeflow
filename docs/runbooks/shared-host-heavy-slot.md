# Shared-host heavy-job slot — `scripts/heavy-slot.mjs`

Several lanes share one dev host. Three or four heavy jobs at once (verify, Docker image builds,
Playwright, DB specs) pin the CPU for hours: a verify that takes ~15 min alone took 2 h+, and tests
that pass alone timed out. The fix is scheduling, not fewer checks: **one heavy job at a time per
host**, first come first served. The slot itself removes and narrows nothing; what a feature-branch
push runs was narrowed separately by the owner ruling in "Fast local check" below.

## What takes the slot (inside the script, so root `package.json` is untouched)

| Entry point                                                               | Label           |
| ------------------------------------------------------------------------- | --------------- |
| `npm run verify` → `scripts/verify-turbo.mjs`                             | `verify`        |
| `local-env.mjs` with `--build-sha` (`local:up`, `local:build`) or `--e2e` | `local:<cmd>`   |
| `scripts/local-db-specs.mjs` (`local:test:db`)                            | `local:test:db` |

Light modes (`--db`, `--smoke`, `--proof-stack` alone, `--smtp-specs`, `--db-specs`) do not wait.
A nested call (`heavy-slot run -- git push` → pre-push → verify) reuses the outer hold through
`RF_HEAVY_SLOT_TOKEN`, so it never deadlocks on itself. CI never takes the slot and prints nothing.

## Look at it

```bash
node scripts/heavy-slot.mjs status   # holder, queue positions and ages, last 5 runs (wait/held minutes)
```

A waiting job prints `heavy-slot: waiting (position k of n) — held by <label> on <branch>, pid <p>, <m> min`
on entry and once a minute. State lives in `~/.routeflow/heavy-slot/` (`slot-*.lock`, `queue/`,
`history.jsonl`, last 500 runs).

## Knobs

| Env                                                      | Default                   | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| -------------------------------------------------------- | ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RF_HEAVY_SLOTS`                                         | `1`                       | concurrent heavy jobs per host                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `<RF_HEAVY_SLOT_DIR>/slots` (file)                       | absent                    | a plain decimal integer 1..16 (UTF-8, or UTF-16 with a BOM as PowerShell 5.1 `echo 4 > slots` writes) that overrides every waiter's `RF_HEAVY_SLOTS`, re-read each poll; anything else (`0`, `17`, `0x10`, words) is ignored with one warning in the waiter's log, and `node scripts/heavy-slot.mjs status` prints the file and its value. Strict FIFO means one waiter started with a smaller count at the head would block the queue while higher slots sit free; write this file once (`echo 4 > <dir>/slots`) to set the count machine-wide |
| `RF_HEAVY_SLOT_MAX_WAIT_MIN`                             | `720`                     | total-wait backstop, then **fail closed** (exit 75, holder named, nothing ran)                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `RF_HEAVY_SLOT_MAX_HOLD_MIN`                             | `90`                      | the HOLDER ends its own job's process tree at this cap (W-759), releases the slot and exits 76 (`capped: true` in history; if the job has not returned 15 s after the kill, the slot is released anyway). A waiter gives up (exit 75) only 5 min AFTER the cap (a holder still heartbeating and past cap + grace: wedged but alive). `status` flags a holder past the cap `OVER HOLD CAP`. DB lanes run 30-60 min                                                                                                                               |
| `RF_HEAVY_SLOT_MAX_CPU_PCT`, `RF_HEAVY_SLOT_MAX_MEM_PCT` | `80`                      | owner cap (2026-10-25): a job that is first in line with a free slot still waits while machine CPU (sampled ~3 s) or memory is above the percent; one `waiting for the machine to cool` line a minute; the max wait still applies (exit 75). A percent in (0,100]; both `100` skips the sample. A sampler failure or a sampler that does not answer within ~6 s fails open. On macOS memory counts free + inactive + speculative pages (`vm_stat`), falling back to `os.freemem()`. Nested holds do not re-sample                               |
| `RF_HEAVY_SLOT_CAPPED_MAX`                               | `2`                       | job-class cap (2026-10-25): a job whose label matches `verify`, `pre-push` or `push` (the runbook's push label; case-insensitive) takes at most this many slots; other jobs fill the rest. A capped job at the cap is skipped, not waited on: the oldest ticket that is allowed to run is first in line, so it never blocks an uncapped job behind it. A positive integer; anything else uses 2                                                                                                                                                 |
| `RF_HEAVY_SLOT_DIR`                                      | `~/.routeflow/heavy-slot` | slot directory (never the git dir or tmpdir)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `<RF_HEAVY_SLOT_DIR>/max-cpu` (file)                     | absent                    | a plain integer 1..95 that overrides every waiter's `RF_HEAVY_SLOT_MAX_CPU_PCT`, re-read each check so live waiters pick it up without a restart; 96-100 and anything else are ignored (never clamped) with one warning in the waiter's log, a valid value that changes a waiter's cap logs one line, and `node scripts/heavy-slot.mjs status` prints it (owner/lead only)                                                                                                                                                                      |
| `RF_HEAVY_SLOT_PRIORITY`                                 | unset                     | `high` in the env of the WAITING process (e.g. `RF_HEAVY_SLOT_PRIORITY=high git push ...`) puts its ticket ahead of every normal ticket (FIFO among highs; capped and stale rules still apply); a normal ticket queued over 120 min ago (fixed, read from the ticket name, no knob) counts as high, so it is never starved, and carries no marker (no `(priority)`); the wait line and `status` show `(priority)` only for tickets started with the env flag (only for a build the lead names for a client's fix; see the brief below)          |
| `RF_HEAVY_SLOT=off`                                      | unset                     | run unguarded with a loud WARNING (owner/lead only)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `JEST_MAX_WORKERS`, `VERIFY_CONCURRENCY`                 | unset                     | explicit values always win over the budget below                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

On a non-CI host with >= 24 GB and no `JEST_MAX_WORKERS`, verify budgets
`max(2, floor(cpus × 0.75 / concurrency))` jest workers per task (14 cpus → 5) and prints one line.

A holder or waiter that dies is reclaimed automatically: dead pid, no heartbeat for 2 min, or another
host. A hard kill therefore frees the slot after about 2 minutes.

## Wrap any other heavy command

```bash
node scripts/heavy-slot.mjs run --label <x> -- <command> [args...]    # exits with the command's code
node scripts/heavy-slot.mjs run --label <x> --max-min 3 -- <command>  # a short job: goes first, ended after 3 min
```

**Short jobs go first.** `--max-min <n>` (above 0, at most 5) puts the job in the same front group as
`RF_HEAVY_SLOT_PRIORITY=high`, and its holder ends it `n` minutes after it got the slot: exit 76, and a line
that says to queue it again without `--max-min`. The limit counts running time only, never waiting. A long job
is not starved: after 120 minutes in the line it counts as high too. Without a slot (CI, `RF_HEAVY_SLOT=off`,
inside another hold, a `git push` or verify) there is no front place and no limit. The end reaches the whole job,
also behind `sh -c "a && b"` or a pipe: SIGTERM, then SIGKILL 15 s later (Windows: its process tree at once).

**For a builder's brief, word for word:**

> A run you expect to end within 3 minutes: `node scripts/heavy-slot.mjs run --label <x> --max-min 3 -- <command>`.
> "High" is only for runs up to 3 minutes, and `--max-min` sets it for you. Never set `RF_HEAVY_SLOT_PRIORITY=high`
> yourself, also not for the API type check (it keeps its place by itself). One exception: a build the lead names
> for a client's fix.

Why: on 2026-12-29 most jobs were marked high, and an ordinary one waited 123 minutes. `history.jsonl` keeps
`"priority":"high"` for each run that had it.

A copy of the script from before W-3563 doesn't know the flag: it answers with exit 2 and runs nothing. Use a tree
that has it.

**Never wrap `git push` or `npm run verify`.** Push with a bare `git push`. The pre-push verify takes a
verify seat, then its own heavy slot for the turbo step, and releases both before git sends anything
over the network. Lock order is always seat, then slot. A slot held around a push inverted that order:
the wrapper sat on a slot while its verify waited for a seat whose holders were queued for that same
slot. On 12-01, three `push` holds ended at the 60-min seat timeout (A6, infra review 2026-12-01). The
CLI now runs those two commands without a slot and says so. A verify that finds itself inside a slot
hold with every seat taken is refused at once (exit 75) instead of waiting.

**The API type check takes its own slot, too.** `npm run check-types -w apps/api` (or the ratchet
script itself) first waits, holding nothing, until no other API type check holds its lock and the
free-RAM floor is free, then takes its own slot, so the CLI runs it without one. While it is in the line and
another check starts, it takes its ticket out and waits outside, so it blocks nobody. If another check still took
the lock first, it gives the slot back (exit 77 in `history.jsonl`) and waits outside again. Either way it comes
back at the place of its first start, not at the back (W-3563), within the same
`RF_API_TYPECHECK_MAX_WAIT_MIN` (default 180). Its `waitSec` counts from that first start, so don't add up a
77 line and the run after it. A check inside a verify's slot waits there. Inside a slot, the API type-check gate's RAM wait is bounded by
`RF_API_TYPECHECK_RAM_WAIT_MIN` (default 10). Past that, the check fails loudly with exit 75 and the
line `not enough free RAM for api check-types: X GB < floor Y GB`. On 12-02 a Mac slot sat 39 min
on that wait (4.4 GB free, 6.4 GB floor) while 7 queued jobs, 2 of them pushes, starved.

## Before you push

- After merging master, run `npx prisma generate` in `apps/api` (the preflight now refuses a stale
  client in seconds, before queueing). Worktrees sharing `node_modules` through junctions share ONE
  generated client, so generating in one changes it for all of them.
- After changing a shared type in `packages/types`, run `npx tsc --noEmit -p apps/web` (and mobile
  if it imports it) — a type error otherwise costs a full slot hold.

## Flake triage (a test failed under load)

1. Run **only the failing file**, alone (`npx jest <file> --maxWorkers=1`).
2. Passes alone → a **load flake**. Widen _its_ timeout in a **test-only commit** (no assertion
   change, one comment saying why) and add a tracker row. Do not re-run the whole verify hoping.
3. Fails alone → a real defect; fix it.

Never re-run blindly: each blind re-run is another full verify queued behind everyone else.

## Fast local check (owner 2026-10-10)

Ruling: **fast local check, full in CI.** A feature-branch `git push` no longer runs the whole Jest
suite of the affected workspaces; the FULL suite runs in CI on every train/PR before anything merges,
and CI is the authority. The accepted cost is that a broken unrelated test can surface at train time
instead of at push. Target: a few minutes (about 3-8) per push instead of the 26-45 minute full holds.

**What a fast push runs** (the hook prints `FAST VERIFY (owner 2026-10-10): ...`; it is still ONE heavy-slot hold):

- `check-types` + `lint` for the affected workspaces, exactly as before (`AFFECTED SCOPE: ...`).
- Jest only for tests **related to the changed files**: `--changedSince=<merge-base with origin/master>`
  (plus `--passWithNoTests`, so a workspace with no related test passes).
- The two always-run tripwires stay FULL: every `@routeflow/pricing` test and api `test:repo-truth`
  (the structural pins, size ratchet included).
- The Prisma freshness preflight is unchanged (seconds, before the slot is taken).
- `campaign-check` still validates the ledger (shape, tiers, states, evidence, build-plan rows) but
  defers the report-coverage enforcement ("a test titled REG-B### in the jest report") to CI, because a
  related-only run leaves partial reports by design. It prints
  `campaign-check: report coverage deferred to CI (fast verify)`.

**What is NOT fast** (byte-identical to before): CI, master/main/detached HEAD, `FULL_VERIFY=1`, and a
bare `npm run verify` typed by hand (fast mode is switched on by the pre-push hook, below).

**How it is switched:** `.husky/pre-push` asks `node scripts/verify-mode.mjs` (fast = not CI, not
`FULL_VERIFY=1`, not master/detached, merge-base with `origin/master` computable), exports
`RF_VERIFY_MODE=fast` on `fast` (and unsets it otherwise). That one variable is what `verify-turbo.mjs`,
`decideScope` (no stale-report workspaces pulled in) and `campaign-check.mjs` read; CI never sets it, and
the readers ignore it under `CI` or `FULL_VERIFY=1`. If the merge-base cannot be computed the run falls
back to the FULL plan, loudly. To emulate by hand: `RF_VERIFY_MODE=fast npm run verify`.

**Verified-tree marker:** the `.git/rf-verified` key carries the mode (`<tree>:fast`, `<tree>:affected`,
bare `<tree>` for `FULL_VERIFY=1`), so a fast pass never lets a later `FULL_VERIFY=1` push skip, and a
full pass does not skip a fast one.

**Run everything locally:** `FULL_VERIFY=1 git push ...` (or `FULL_VERIFY=1 npm run verify`).
**Money and security branches should run `FULL_VERIFY=1` before a train when convenient**: Jest's
related-test selection follows imports it can see inside each workspace, so a change in a shared
package (for example `packages/pricing`) is covered by that package's own full run but may not select
api/web/mobile tests that reach it only through the workspace link, and specs that read repo files by
path (scripts, hooks) are not "related" to those files. CI catches these on the train; a local full run
catches them earlier.

**A pass is a token, not an exit code (W-1045):** the pre-push hook runs `node scripts/verify-gate.mjs run`,
which gives the `verify` chain a nonce and refuses the push unless `verify-turbo.mjs` wrote a matching token
(every planned turbo call returned the number 0) and the chain's last link (`verify-gate.mjs commit`) promoted
it. A verify that is killed, crashed or cut short exits non-zero or writes no token: the push is refused and no
marker is written. Fast mode takes the same path. A marker now has an evidence sibling, `rf-verified.json`.
To find markers that pre-date this (no evidence, so unproven): `node scripts/verify-gate.mjs audit` (lists every
worktree's marker; delete any `UNPROVEN` one and re-push). The heavy-slot `history.jsonl` is the second place
to look: a real verify has a `label:"verify"` line with `exit:0` and a `heldSec` that matches its plan.
