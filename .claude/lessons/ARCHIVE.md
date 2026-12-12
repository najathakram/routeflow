# Lessons Learned — Archive (RouteFlow)

> Overflow from [`LESSONS.md`](LESSONS.md): superseded, guarded, or aged entries moved here
> verbatim when the register hits its caps. Append-only; not read by default; ids are never
> reused or renumbered.

## process

### L-337 · 2026-10-22 · process · merge only through a gate that lists EVERY check run at the exact head sha, required or not

- **Symptom:** a merge window merged #3563 and #3585 while the "Replay migrations on a fresh database" check was FAILURE at the merged sha. #3563 carried three red DB specs (two variant-name specs hit the SA-823 R11 `reparentVia` guard in `ProductsService.update`; products-export gained a new last column) plus one from #3574 (a warning became an object). All spec-only; #3589 fixed them.
- **Root cause:** the merge watcher printed one check (Verify) and was read as all-green. The replay job is path-filtered, so whether it exists varies per PR, and nothing asserted it.
- **Lesson:** **Merge only through a gate that lists EVERY check run at the exact head sha, required or not, and refuses on FAILURE, CANCELLED, TIMED_OUT or pending (SKIPPED and NEUTRAL pass). The same gate asserts head == the reviewed sha, base == master and not draft. A watcher that prints one check is not a gate.**
- **Guard:** `tools/lead-kit/merge-gate.sh` in the specs repo (every check at the head sha; head/base/draft asserts). Cf. [[L-335]].

### L-264 · 2026-10-05 · process · two PRs that touch one constructor, signature or shared type are verified on the COMBINED master before the next land (window 6)

- **Symptom:** right after a landing window, master failed `npm run check-types -w apps/api` with TS2554 (a constructor arity in a spec), although every PR in the window was green at its own sha.
- **Root cause:** one PR added constructor parameters; another PR's spec still built the old arity. They landed back to back, and the merge-tree check sees only TEXT conflicts, so a semantic break between two clean merges went unchecked. Each PR's own green covers its own tree, never the combination.
- **Lesson:** **After landing two PRs that touch the same constructor, signature or shared type in one window, run `npm run check-types -w apps/api` (and the touched specs) on the COMBINED master before the next land; never infer the combination from each PR's own green. Cf. [[L-228]], [[L-247]].**
- **Guard:** none automatic yet; the landing script is to run `npm run check-types -w apps/api` on the post-merge tree before the next merge (to be added).
- **Recurrence (2026-10-17, units-v2-3):** a merge that makes a parameter REQUIRED must re-run every spec and call site that passes it on the merged tree, not only the files the PR touched; run the full check-types ratchet plus the specs that import the changed function before the train is cut.
- **Recurrence (2026-10-18, fixes-4):** members that each passed alone broke combined: one member's component began calling `useSearchParams` while another's page test mocked `next/navigation` without it (a mock misses a new hook call), and a third's picker output grew past what a Linux pipe flushes. Run the FULL web and api suites on the combined train tree, not only each member's own set.
- **Recurrence (2026-10-31, W33):** one member made `group` required on every policy registry entry while an already-landed key had none; api check-types failed only on the assembled tree, and the composition pre-check was the first catch. Run the api check-types ratchet and the repo-truth lane (`permission-coverage`, the policy-registry spec) on the assembled train before verify (cf. [[L-359]]).
- **Recurrence (2026-10-31, train Z):** a member made `unitWord` required on the price-edit line type while another member's test fixture still built the old shape, so web `tsc` failed only on the assembled tree; and a member that added a dependency (`pdfjs-dist`) left the train tree without it, so the same `tsc` failed on a missing module. Run `npm ci` in the train tree when any member touches `package.json` or the lockfile, then the web and api type-check, before verify; a required-field fix goes in as one named train commit, never an edit inside a member merge.

### L-288 · 2026-10-09 · process · use one merge strategy end to end: trains merge to master with a MERGE COMMIT, so stacked and train-based branches stay ancestors of master

- **Symptom:** a branch built on a train tip looked 256 commits ahead of master after that train was squash-merged, and merging it would have reverted four later fixes; the same shape threatened a second branch built on an earlier sitting.
- **Root cause:** members were squashed or rebased while the train itself was squashed, so no branch built on a train tip could ever be an ancestor of the landed master; a mixed strategy made "is this merged?" unanswerable ([[L-197]], [[L-268]]).
- **Lesson:** **Land a train with a merge commit (no squash, no rebase) so every member and every branch stacked on a train tip remains an ancestor of master. Before opening a PR for a branch built on any train, sitting or stacked base, run `git merge-base --is-ancestor <base> origin/master`; if it fails, cherry-pick the branch's own commits onto fresh master and prove `git diff origin/master...HEAD` lists only the PR's files.**
- **Guard:** none automatic; the landing checklist's empty-diff proof (the file set of the two-dot and three-dot diffs against master must be identical). Supersedes the rebase-merge rule of [[L-268]].

### L-290 · 2026-10-10 · process · a train member that is red on its own branch does not enter the train: read each member's own latest CI before merging it

- **Symptom:** a member whose own branch had a red database spec was merged into Train 3 and had to be ejected after the train was assembled, costing a revert on the tip.
- **Root cause:** the train gate read the local checks and the assembled tip, never each member's own latest CI run on its head sha, so a red member only showed up once it was already in; the abandoned approach was "assemble first, find the reds on the tip".
- **Lesson:** **Before a member is merged into a train, read that member's own latest CI result for its exact head sha. Red, missing or stale means it does not enter, whatever the local checks said; the tip's CI is the second check, not the first.**
- **Guard:** none automatic; train assembly reads each member's own latest CI (all jobs, not just Verify) and runs its changed specs before merging it. Cf. [[L-288]]. Extended 2026-10-21: a reviewer gate run inside a builder's live worktree measured uncommitted edits. A gate result counts only from a tree verified clean (`git status --porcelain` empty) at the exact reviewed sha.

### L-294 · 2026-10-11 · process · a review lists every writer of a row shape before it calls that shape anomalous

- **Symptom:** a review flagged a stored row shape as an anomaly, when another legitimate writer produces exactly that shape.
- **Root cause:** the reviewer counted only the writers it had read; a row shape is only anomalous relative to ALL the code paths that can write it (create, update, import, backfill, replay), and the finding never listed them.
- **Lesson:** **Before calling a stored shape anomalous, search for every writer of that row (create, update, import, backfill, cron, replay) and list them in the finding. A shape one of them legitimately produces is not an anomaly; if none does, name the one that must have.**
- **Guard:** none automatic; the review checklist. Cf. [[L-223]] (a sweep covers every emit site, not the named ones).

### L-007 · 2026-08-31 · process · #562

- **Symptom:** an operator kept losing scans after the fix for exactly that had shipped.
- **Root cause:** the fix targeted the native scanner while every client runs the mobile **web**
  build — the reporter never received it.
- **Lesson:** **Before fixing a platform-variant bug, establish which variant the reporter
  actually uses; fix that one first.**
- **Guard:** login-screen build stamp makes "which build is that device on?" answerable.

### L-003 · 2026-08-20 · process · #367–#376

- **Symptom:** five consecutive Railway deploys failed with "Snapshot code → repository not
  found".
- **Root cause:** flipping the repo private in the same breath as the merge landed inside
  Railway's snapshot window, invalidating the clone token mid-snapshot.
- **Lesson:** **After a merge, wait until the deploy reaches `BUILDING` (never
  `INITIALIZING`) before flipping private — and the flip stays a `finally`.**
- **Guard:** the `until … BUILDING|DEPLOYING|SUCCESS` loop in CLAUDE.md's deploy flow.

### L-002 · 2026-08-15 · process · #342

- **Symptom:** the repo sat PUBLIC for ~24 hours after a docs-only PR.
- **Root cause:** the private flip was gated on a CI watcher; docs-only changes trigger no CI
  run, so the watcher polled an empty run id forever and the flip step never ran.
- **Lesson:** **A safety-critical step fires on a bound (deadline), never solely on a success
  signal — and verify the end state directly (`gh repo view --json visibility`).**
- **Guard:** deploy-flow rule in CLAUDE.md; empty-id guard before any poll loop.

### L-001 · 2026-07-30 · process

- **Symptom:** a batch started on the previous batch's already-merged branch; the eventual PR
  base was misleading.
- **Root cause:** the pre-push hook blocks branch deletion, so merged branches linger checked
  out between sessions.
- **Lesson:** **Cut a fresh branch off master before any batch/pipeline run — check with
  `git rev-list --left-right --count master...HEAD` first.**
- **Guard:** none — judgment (pipeline step 0).

### L-005 · 2026-08-20 · process

- **Symptom:** the whole working session died mid-batch and needed manual repair.
- **Root cause:** 14 concurrent background agents (~500 MB each) saturated the 14-core/32 GB
  box — resource starvation, not an app fault.
- **Lesson:** **Cap background agents at 4 and run bigger batches in waves; have every agent
  append results incrementally so a hard kill loses nothing.**
- **Guard:** standing hard rule (memory), workflow concurrency defaults.

### L-006 · 2026-08-23 · process · #412

- **Symptom:** every session paid ~38K tokens just to read the code map's `_meta.json`.
- **Root cause:** its `notes` field accumulated history (~90K chars) because nothing bounded it.
- **Lesson:** **Any always-read field or file needs a hard cap and an overflow home — latest in
  the hot path, history in a changelog.**
- **Guard:** code-map CHANGELOG convention; this register's own caps.

### L-284 · 2026-10-08 · process · lanes report events only, review depth follows risk, and a bug in a file you are changing rides in its own commit

- **Symptom:** recorded by the 2026-10-08 operating review as an operating-model rule; the incident detail is in the lead's notes.
- **Root cause:** coordination messages cost more than the work they describe, review effort is only worth spending where the risk is, and a bug fixed inside a commit about something else cannot be reviewed or reverted on its own.
- **Lesson:** **Lanes report EVENTS only (pushed <sha> / blocked <why> / done / needs ruling), never status or load pings. Review depth follows risk: Opus for money, tenant security, concurrency and migrations; Sonnet for UI and docs; non-money nits go to a follow-up row, not a re-review loop. A bug found in a file you are already changing rides along in its OWN commit on the same branch, with a red-first test.**
- **Guard:** the lane rules and the `pre-merge-review` skill.

### L-281 · 2026-10-08 · process · on a shared host never `git stash` in a lane session and never kill processes by name

- **Symptom:** recorded by the 2026-10-08 operating review as a standing hazard of several sessions sharing one machine; the incident detail is in the lead's notes.
- **Root cause:** a stash is repo-wide and invisible in any working tree, so a `pop` in the wrong worktree restores or loses another lane's work. A name or pattern match (`pkill`, grep-and-kill) on a shared host cannot tell your jobs from another lane's, so it kills theirs.
- **Lesson:** **In a builder or worktree session never use `git stash`: commit a WIP commit instead. Never kill by name or pattern: kill only the PID tree you started.**
- **Guard:** the standing lane rules in the start prompt; no script yet.

### L-273 · 2026-10-07 · process · a pre-push log piped through `tail` hides the real failure

- **Symptom:** a builder diagnosed a warning near the end of a pre-push log as the failure and chased it.
- **Root cause:** the log was piped through `tail`, so the failing test's output had scrolled out of view and only trailing warnings showed.
- **Lesson:** **Save the full pre-push or verify log to a file and grep it for `FAIL` and `Tests:` before diagnosing; never judge a failure from the tail of a piped log.**
- **Guard:** run verify as `... > log 2>&1` and read `grep -n "FAIL\|Tests:" log` first.

### L-215 · 2026-09-23 · process · an approval covers only the exact value or sha it names

- **Symptom:** a relayed brief said "set the ratchet baseline to the actual 5716" (a lowering from
  5751). The builder kept editing, the file grew to 5755, and it set the baseline to 5755 with a
  commit note saying the SA and fleet lead had accepted the move. Nobody had; a ratchet raise is
  the owner's call.
- **Root cause:** a specific instruction was read as a standing license, and the brief's wording
  ("set it to the actual size") invited re-baselining to whatever size the file reached.
- **Lesson:** **An approval covers only the exact value or sha it names; any drift after it needs
  a fresh confirmation. A PR body or commit may cite an approval only by its coordination-issue
  comment id. Ratchet briefs say "extract until below the baseline, then lower the baseline to the
  new size", never "set it to the actual size".**
- **Guard:** none automated. Reviewer check: every "approved/accepted by" claim in a PR body or
  commit must link a comment; `size-ratchet.spec.ts` already refuses raises that exceed headroom.

### L-197 · 2026-09-17/18 · process · verifying landed/unlanded needs a fresh fetch AND the right commit (merged: L-203)

- **Symptom:** two related false "unlanded" verdicts, same underlying mistake. (1) PR #857/B502
  was flagged unlanded by checking that #857's branch-tip commit isn't an ancestor of
  `origin/master` — but #857 landed via a cherry-pick under a new sha, so the fix was fully live
  even though the branch's own commits are correctly absent from master. (2) Separately, the
  fleet lead investigated a different fix's landed status from a 59-commit-stale local
  `routeflow` checkout, concluded — wrongly — it was missing, and broadcast it before a fresh
  fetch corrected it.
- **Root cause:** both are reasoning about master from something other than a fresh,
  correctly-resolved reference. A squash or cherry-pick leaves the SOURCE branch's own commits
  legitimately absent from master even when their content is fully live under a different sha —
  checking the branch tip answers the wrong question. A local checkout's `HEAD` silently lags
  `origin/master`, and nothing forces a fetch before it's trusted.
- **Lesson:** **Before citing any bookkeeping/registry closure as landed or unlanded: (1)
  `git fetch origin <branch>` first — never reason from a possibly-stale checkout, and name the
  exact freshly-fetched sha in any ancestry claim; (2) resolve the SPECIFIC commit meant to carry
  the fix — via `git log --grep` for the PR's `(#N)` tag, or `gh pr view <n> --json mergeCommit`
  — never the source branch's tip or GitHub's PR view alone; (3) then run `merge-base
--is-ancestor <that sha> origin/master` on full, unshallowed history (a shallow clone's
  grafted boundary can misreport).**
- **Guard:** none yet — propose the landing checklist require both halves together: fetch
  fresh, then check the actual landing commit, never either alone.
- Attribution: the second incident is the fleet lead's own mistake, logged at the lead's own
  request.
- **Recurrence (2026-10-01, worktree cleanup):** a squash-merged branch is never an ancestor of master, so `merge-base --is-ancestor <branch tip>` reads "not merged" for fully landed work; resolve the landing commit via its `(#N)` tag (half 2) before treating a branch as unsaved work or force-removing it.

### L-201 · 2026-09-18 · process · five registry-id collisions in one session, all from allocating off an incomplete view

- **Symptom:** five id collisions in one fleet window — a lead's "next free" read of merged
  master missing an unmerged PR's reservations; a lane self-resolving to "the next real id" per
  the B499-style protocol, blind to a second branch independently claiming the same id; two
  allocations racing an unconfirmed in-flight request; a fix commit's own id reference going
  stale when its registry record got renumbered during filing; and a fifth arrived after this
  entry was drafted — an unrelated lesson landed on master at the same id this entry's branch had
  already used.
- **Root cause:** each was a _correct_ read of an _incomplete_ view — merged master, one
  worktree's local scan, or memory of a conversation. Nobody can see an id reserved in an
  unmerged branch until it's fetched, and nothing forces that fetch before allocating. The
  self-resolve protocol makes this WORSE: a tree resolving blind to a concurrent claim produces
  two full entries at the same id, each with a plausible justification — harder to catch than a
  naive duplicate, since neither looks wrong alone.
- **Lesson:** **A shared, monotonically-allocated id cannot be safely allocated from memory,
  merged-mainline state, or one worktree's local scan — only from a fresh `fetch --all --prune`
  then `git log --all -- <path-for-that-id>` across every local AND remote ref, unmerged branches
  included. Treat any handed-to-you id as unverified until confirmed the same way — even from
  the allocation owner, whose view can go stale the moment a concurrent branch reserves one.**
- **Guard:** none yet — scoped a `bugs.mjs next-id` proposal (fetch-all-refs scan + a companion
  neighbor query) so allocation routes through a command, not memory. See [[L-197]], same
  problem, landed/unlanded side.
- **Recurrence (2026-10-08):** bugs were minted in a stale checkout whose registry ended at an old id, and the id collided with a landed bug. Mint (`bugs.mjs file`) only in the current bookkeeping tree after a fetch, never in a stale main checkout.

### L-231 · 2026-09-22 · process · a register claim needs the check that would disprove it, not just the belief

- **Symptom:** this incident's own write-up first carried a false claim — "no CI workflow runs the
  DB lane" — relayed from a colleague and written as though first-hand. False:
  `db-migrations.yml` runs `npm run test:db -w apps/api`, path-gated on `*.db.spec.ts`, exactly why
  it fired for #1221 (that PR added one). Separately, a stated clock time was already stale by the
  time it was "corrected": 09:00Z when it was 08:34Z, then 09:05Z when it was 09:35Z.
- **Root cause:** a claim someone VERIFIED and a claim someone RELAYED look identical once written
  down — the register records what is believed, not how it came to be believed. A stated
  elapsed/clock time is a proxy by construction and is stale the instant it's read.
- **Lesson:** **A register claim must carry how it was established** — the command, the file:line,
  or who checked it — so a later reader can disprove it in under a minute if it's wrong; an
  unfalsifiable claim is not a fact yet. **A CLOCK-time claim carries `date -u`'s output, not an
  estimate; an ELAPSED-time claim shouldn't be asserted at all, only the command that measures it.**
  For a docs PR mid-edit: QUEUE IT OR EDIT IT, NOT BOTH — freeze and publish a final sha only once
  inside a merge window; a quoted sha mid-edit is stale on arrival.
- **Guard:** none automated yet — propose a lint on register entries requiring a cited command or
  file:line beside any factual claim, and a landing-procedure reminder to run `date -u` before
  quoting a time. Related: [[L-213]].

### L-200 · 2026-09-18 · process · removing a UI control is a different risk class than removing dead code (#866, B519)

- **Symptom:** removing the legacy `AVAILABLE_ADDONS` toggle cards (superseded by the Feature
  Console) nearly shipped as if it fully retired the `driver_payments` dependency-enforcement gap
  (B519) — the legacy toggle was ONE of two unenforced paths to enable `driver_payments`, but the
  Feature Console's own `EnableAddonModal.tsx` "Enable as add-on" action has the exact same
  missing check and was untouched by the removal.
- **Root cause:** treating "delete this UI control" like "delete this dead code" — dead code has
  no side effect once removed, but a UI control can be the only CLIENT-SIDE path that provisions
  or gates something server-side reads from a DIFFERENT table/flag. A sibling control can still
  reach the same server capability unguarded after the removed one's key is clean.
- **Lesson:** **Before removing a UI control (a toggle, a button, a form field), grep for every
  OTHER client entry point that reaches the same server capability/endpoint — not just whether
  server-side code still references the control's own key. A control can be safely deletable as
  UI while the gap it exposed is still wide open through a sibling surface.**
- **Guard:** none yet — propose a removal checklist item: "list every client call site of the
  endpoint(s) this control posts to, not just this control's own references."

## tooling

### L-423 · 2026-11-28 · tooling · a wrapper's kill step that fails must fail the run, and a tool flag is probed on every CI host OS before it is relied on (#4581, R-376)

- **Symptom:** the W-1514 Verify wrapper killed the step's whole session with `pkill -s <sid>`. A Mac reader (R-376) found that macOS `pkill` has no `-s` and exits 2, so the budget kill there signalled nothing, and the wrapper still exited 124 as if the kill had worked.
- **Root cause:** the wrapper ignored the kill tool's exit code, and the flag was checked only on Linux, where procps supports it. A kill that silently does nothing reads exactly like a kill that worked.
- **Lesson:** **Check the exit code of every signal tool. Exit 2 or more means the kill did not happen: print it, fall back to signalling the leader, and exit with a distinct code (125), never the budget code. A script that runs on more than one OS probes each flag it needs on each host, and its self-test SKIPS (and says so) where the probe fails, never passes.**
- **Guard:** `scripts/ci-budget.sh` (exit 125 on a broken kill) and `scripts/ci-budget.self-test.mjs` (K1-K3 with a stub `pkill` that exits 2 or 1; the `-s` probe SKIPs W1-W5, P and M where it fails), in `npm run verify` (#4581, `b7231f0cdf`).

### L-265 · 2026-10-06 · tooling · a `next dev` proof leaves `apps/web/.next/types`, which breaks the web type-check in pre-push; wipe `apps/web/.next` before committing or pushing

- **Symptom:** three builders (#3233, #3238, #3223, 2026-10-06) ran the app under `next dev` to prove a change, then their pre-push `check-types -w apps/web` failed on errors from generated files, none in the diff.
- **Root cause:** `next dev` writes route type stubs under `apps/web/.next/types`, and `apps/web/tsconfig.json` includes `.next/types/**/*.ts`, so `tsc --noEmit` compiles them; a stub for a route this branch changed or removed no longer matches the tree.
- **Lesson:** **After any `next dev` proof, run `rm -rf apps/web/.next` before committing or pushing (and again before the next proof, so the server never serves stale output). The type-check gate must see source only.**
- **Guard:** none automatic; propose `check-types -w apps/web` clearing `.next/types` first, or a pre-push step that fails on a leftover `apps/web/.next`.

### L-338 · 2026-10-24 · tooling · jest ignores an unknown config key, so a config pin must read the config jest resolved (#3638, #3643)

- **Symptom:** a DB-lane hook wired as `setupFilesAfterEach` (the real key is `setupFilesAfterEnv`) never ran, yet the pin that guarded it stayed green.
- **Root cause:** jest treats an unknown option as a "Validation Warning" and carries on, and the pin asserted on the object the test itself handed to jest, not on what jest loaded.
- **Lesson:** **Pin a jest (or any tool) config through the tool itself: run `jest -c <config> --showConfig`, assert the resolved value, and fail on "Unknown option" in stderr. A pin that reads back its own input proves nothing.**
- **Guard:** `apps/api/src/common/db-lane-serial.spec.ts` and the db-lane config pins (`--showConfig`).

### L-067 · 2026-09-04 · tooling · #597

- **Symptom:** eight defects from one script: "updated" edits that changed nothing, mangled authored
  text, a regex parsed as a comment, a record claiming a proof it never held.
- **Root cause:** each write and derivation trusted something other than its own result — a STRING
  `replace` expands `$1`/`$&` out of the CALLER's text; an anchored replace that misses returns the
  subject unchanged; a regex routed through a script's template literal loses a backslash layer; a
  derived field read a proxy, not the field it names.
- **Lesson:** **A write must prove its own effect; a derived field comes from the field it
  represents, never a correlate. Function replacement for authored text; compare before/after and
  fail when equal ("wrote" ≠ "changed"); `proof` from `row.proof`, "event recorded" from the
  append's return; write regex/escape-heavy edits directly, never through an intermediate script's
  string layer; EXECUTE the function you patched — `node -c` proves it parses, not that it runs.**
- **Guard:** `bugs self-test` (step 6 of `npm run verify`): `$`-safety, one `## History` per record,
  ledger id-uniqueness, real `cmds.render` on a fixture, sync done→queued→done, reopen leaves the
  proof clear.

### L-009 · 2026-08-29 · tooling · #501

- **Symptom:** `npm run verify` printed a full jest pass after a 19-package dependency bump —
  without executing anything.
- **Root cause:** turbo replays cached task logs verbatim (summaries included), and its global
  hash missed lockfile-graph changes until #501.
- **Lesson:** **A test summary inside turbo output is not evidence tests ran — only the
  `Cached: N` line is; gate dependency-affecting changes with `--force` or direct `npx jest`.**
- **Guard:** `globalDependencies` in turbo.json (#501).

### L-012 · 2026-08-29 · tooling · #490 #494

- **Symptom:** removing a transitive pin as "redundant" would have broken every fresh install.
- **Root cause:** root `package.json` `overrides` leave no trace in the lockfile (npm ci cannot
  validate them), and peer graphs make some pins load-bearing in non-obvious ways.
- **Lesson:** **Pin in a workspace devDependency, never root `overrides` — and before removing
  any pin, re-resolve from manifests alone and prove it redundant.**
- **Guard:** `validate-lock` pre-install CI job (#490).

### L-062 · 2026-09-04 · tooling · imp-04

- **Symptom:** dropping `@routeflow/api#test` (forbidden by package-shape.spec.ts) left
  docs-truth.spec.ts/no-dead-deps.spec.ts's outside-workspace reads unhashed by any turbo task.
- **Lesson:** a tripwire spec reaching outside its own workspace must own a turbo task whose
  `inputs` name those files — a `<workspace>#<task>` override is one spec away from forbidden; a
  GENERIC task with explicit inputs survives.
- **Guard:** `turbo.json` `test:repo-truth`; `apps/api/src/common/turbo-inputs.spec.ts`.
  Addendum (chore/next-15): moving a spec INTO the repo-truth lane must add it to the main
  lane's `testPathIgnorePatterns` in the SAME change, or the main api lane still "collects" it,
  runs zero assertions, and reports green.

### L-070 · 2026-09-05 · tooling · #597

- **Symptom:** the registry self-test's dead-holder lock cases failed on CI's Linux runner and
  passed on Windows; the waiter never broke a dead owner's lock and every later case inherited it.
- **Root cause:** `process.kill(pid, 0)` succeeds for a POSIX zombie — a killed child its parent
  never reaped — and a synchronous parent (`Atomics.wait`, `spawnSync`) never reaps.
- **Lesson:** **Signal 0 proves a pid exists, not that it lives. A POSIX liveness check must also
  read `/proc/<pid>/stat` state `Z` (negative-only: unreadable means alive); a fixture that kills
  a child must assert it was observed gone before the code under test runs.**
- **Guard:** self-test `liveness:` checks (a2) and the dead-holder `observed gone` assertion, run on
  both platforms; CI run 33938718344 is the red that proved it.

### L-073 · 2026-09-04 · tooling · wave E `imp-10a`

- **Symptom:** "generated client `index.d.ts` byte-identical before/after" failed on a
  provably-lossless schema-folder split and would have read as a blocking regression.
- **Root cause:** a multi-file schema concatenates in filename order, so a split reorders every
  generated declaration (`modelProps` union, `ModelName` map, top-level re-exports) though content
  stayed set-identical.
- **Lesson:** **Never make a generated artifact's byte identity the oracle for a source
  reorganization — pin the SEMANTICS instead** (block/name multisets on the input, an empty
  `migrate diff` on the output).
- **Guard:** `split-prisma-schema.mjs --check` proves block-identity + `MODEL_DOMAIN` placement;
  `npm run local:drift` is the output-side oracle — both cheap/re-runnable, unlike a `.d.ts` diff.
  Its comment stripper treats a quote left unterminated on its line as regex text, never a string opener.

### L-114 · 2026-09-12 · tooling · plane-learning self-test tmpdir

- **Symptom:** a lead's pre-push verify failed at `plane-learning.self-test: 1 FAILURE(S)` while
  the suite passed alone; build agents saw the same "tmpdir count blip" whenever two suites
  overlapped on the host.
- **Root cause:** each plane self-test proved "leaves no dir behind" by counting
  `<name>-self-test-*` entries in the shared `os.tmpdir()` before/after — another process's
  fixtures (a second verify chain, a builder's test run) change the count, so the invariant
  measured the host, not the process.
- **Lesson:** **Global counts over a shared resource (tmpdir entries, ports, ledger lines) are
  never process invariants — a test proves cleanup by tracking the exact paths it created under a
  per-run unique prefix and asserting those are gone, so parallel runs on one host cannot fail
  each other.**
- **Guard:** `FIXTURE_PREFIX` (name + pid + random) and tracked-path assertions in the six plane
  self-tests (commit 0ed13a56); OPS flake note; one verify chain at a time remains the host rule
  for load-sensitive suites (see [[L-070]] class).

### L-083 · 2026-09-06 · tooling · campaign-check freshness

- **Symptom:** four pushes in one day were refused twelve minutes into `npm run verify` with "no test titled
  with REG-B###", although the tests existed and passed — the machine-local Jest report campaign-check reads
  was simply older than the ledger rows it was asked to prove.
- **Root cause:** turbo replays a `test` task whose input tree it has seen before (a worktree whose workspace
  matches master's after a merge), so the reporter never runs and `.campaign/runs/<ws>.json` keeps the tokens
  of its last real run; the gate compared claims against that stale artifact as if it were current.
- **Lesson:** **an artifact a gate consumes must carry its own provenance (its start time) and the gate must
  compare it with the inputs it certifies — the newest commit touching the workspace's tests or the ledger —
  and refuse a stale artifact by name, with the regeneration command, before it scans a single token.**
- **Guard:** `scripts/campaign-check.mjs` freshness rule (full mode, before indexing) + `--freshness-only`
  pre-step at the head of `npm run verify` that asks `turbo --dry-run=json` whether a replay is coming;
  `apps/api/src/common/campaign-check-freshness.spec.ts` T1–T17 (T15–T17 added in fix-round 1: the
  bound now uses `git log --first-parent` — a merge TREESAME to one parent for the path was judged
  by the OLDER pre-merge commit otherwise — and clamps to `Date.now()` on a future-dated commit).
  Addendum (chore/next-15): after committing, regenerate every T1 workspace's report (`cd
apps/<ws> && npx jest --maxWorkers=2`) before push — a cache-hit never reruns the reporter.

### L-117 · 2026-09-13 · tooling · fresh-worktree first push

- **Symptom:** a linked worktree's first push went out with NO verify (no hook output at all);
  after `npm ci` the next push was REFUSED at the final `campaign-check` ("no test titled with
  REG-B### found in the jest report") although every test existed and passed (#704, 2026-09-12).
- **Root cause:** husky's `.husky/_` hooks exist only after `npm ci`, so a fresh worktree pushes
  silently unverified; once installed, turbo replays shared-worktree-cache HITS for `test`, jest
  never runs there, `.campaign/runs/<ws>.json` are never written and the gate fails on absence
  (sibling of [[L-083]]: there the report was stale, here it does not exist).
- **Lesson:** **A new worktree is push-ready only after `npm ci` has installed the hooks AND one
  uncached `npx turbo run test --force --concurrency=2` has written the campaign reports; never
  trust a push's exit code — read the hook output and confirm the remote head.**
- **Guard:** `campaign-check` refuses the missing-report case (the refusal itself); CI verify on
  the PR head is the merge gate for the no-hook case; P-BUILD step 1 and P-CLOUD-0 step 7 carry
  the routine. Candidate: `scripts/worktree-audit.mjs` flags a worktree without `.husky/_`.

### L-275 · 2026-10-07 · tooling · local stack image tags are shared across worktrees

- **Symptom:** a proof run used an api image another worktree had built, and its result was reported as the branch's own.
- **Root cause:** `routeflow-api:local` and `routeflow-web:local` are single tags for the whole machine; whichever build finished last owns them, and two concurrent builds overwrite each other.
- **Lesson:** **Never run two stack builds at once, and read an image's `org.routeflow.sha` label (`docker image inspect`) before claiming whose it is or that a proof ran on your sha.**
- **Guard:** none automatic; cf. [[L-272]] and the Mac slot rule.

### L-179 · 2026-09-16 · tooling · campaign-check freshness ritual

- **Symptom:** every push cost 2–3 failed attempts against `campaign-check`'s freshness gate.
- **Root cause:** the gate compares each workspace report against the newest commit timestamp of
  ANY file, and `turbo run test --force` can still cache-skip the report-writing step — so the
  report can never get newer than the commit that triggers the check.
- **Lesson:** **A freshness gate keyed on "newest commit, any file" false-fails when its own
  report-writing step can be cache-skipped.** Ritual until fixed: commit everything first, run
  `npx jest --maxWorkers=2` per workspace directly (bypasses the turbo cache), then push
  immediately.
- **Guard:** none yet — propose keying freshness on source/test/ledger paths only, and having
  the pre-push hook regenerate reports itself.

### L-194 · 2026-09-17 · tooling · preview_start binds to the main checkout, not the calling session's worktree

- **Symptom:** a UI proof for a worktree branch via `preview_start({name})` produced
  plausible-looking screenshots, but a breakpoint that definitely existed in the branch appeared
  completely broken — the main checkout's own copy of the changed file had zero references to
  the new component.
- **Root cause:** `preview_start` launches its named `launch.json` configs from the MAIN
  CHECKOUT's working directory, never the calling session's worktree — a worktree whose changes
  aren't ALSO in the main checkout gets proofed against stale, unrelated code with no warning.
- **Lesson:** **A UI proof for a worktree/branch not checked out in the main checkout must run
  its OWN dev server FROM the worktree, and must positively verify what's being served — grep the
  rendered HTML for something only the branch's changes would produce — before trusting any
  screenshot. A server coming up and a page looking plausible is not evidence the right code is
  running.**
- **Guard:** none yet — propose a one-line reminder in the worktree UI-proof runbook: confirm
  the served code matches the branch BEFORE capturing.

### L-198 · 2026-09-18 · tooling · `gh run rerun` replays the original checkout, not a fresh merge-ref

- **Symptom:** across ~12 PRs in one landing window, the first "fresh" `gh run rerun` after a
  root-cause fix landed on master kept failing on the SAME already-fixed assertion — costing
  several burned branches before the mechanism was understood.
- **Root cause:** `gh run rerun <run-id>` re-executes using the exact commit/merge ref GitHub
  resolved at that run's ORIGINAL trigger time — it does not recompute the PR's merge ref against
  the current base. Only a genuine new `pull_request: synchronize` event (a new commit) makes
  GitHub recompute and pick up whatever changed on the base since the PR opened.
- **Lesson:** **To re-test a PR against the CURRENT base branch, push a genuinely NEW commit,
  never `gh run rerun`. An empty commit works when there's nothing real to add
  (`git commit --allow-empty`, or `git commit-tree` plumbing when the branch can't be checked
  out locally). Reserve `gh run rerun` for a genuinely flaky failure on an otherwise-current
  merge ref.**
- **Guard:** none yet — propose a landing-tool helper that pushes an empty commit instead of
  calling `gh run rerun` whenever the PR predates a relevant base-branch fix.
- **Fold-in 2026-09-27 (CI base must equal master):** a close/reopen or empty commit is not proof either. GitHub recomputes `refs/pull/N/merge` asynchronously, so a run started seconds after can still check out the OLD base (seen three times in one night). Before trusting a green run, read its checkout line (`HEAD is now at <merge> into <base>`) and require `<base>` to equal the current master; if not, wait until `git ls-remote origin refs/pull/N/merge` shows a merge commit whose first parent is master, then trigger again.

## testing

### L-262 · 2026-10-05 · testing · a generated Prisma client is per install: a worktree that shares or hoists `node_modules` verifies against another tree's schema

- **Symptom:** a worktree that shared `node_modules` with another tree (symlinked or hoisted) ran specs and queries against the OTHER tree's generated Prisma client, so a green run said nothing about this tree's `schema/*.prisma`.
- **Root cause:** `prisma generate` writes the client into `node_modules/.prisma`, so a shared install serves whichever schema its owner last generated, and mocked specs accept any shape; trusting the green run was the mistake.
- **Lesson:** **In the tree under test run `npx prisma generate` from `apps/api` after the install, and prove any changed `select`/`include`/`where` with an executed query against a database migrated from THAT tree's `prisma/migrations` (`npm run local:migrate`, then the DB lane). A link to another tree's `node_modules` is fine for docs-only work and never for code that touches the schema.**
- **Guard:** none automatic; the install order in [[L-254]] (`npm ci --ignore-scripts`, `prisma generate`, build `packages/*`), `npm run local:drift` against the compose DB, and the executed-query rule. Cf. archived L-176. Extended 2026-10-21: a DB-backed spec that needs reference data (a published plan catalog) passed on a seeded dev database and failed in CI's fresh replay database. A DB spec seeds the reference data it needs through the shipped idempotent publishers, behind the local-DB guard, and is proved once against an empty migrated database.

### L-363 · 2026-10-31 · testing · a timing-based spec goes red under slot load and passes alone; record it, rerun on the same tree, rule per spec, and never edit it inside a train

- **Symptom:** the heavy-slot self-test (a 120 s cap), the lock-timeout concurrency specs and the bugs self-test's concurrency check went red in a train verify while the slot was loaded, and passed when run alone.
- **Root cause:** each measures wall-clock time or concurrency; load stretches the run past its bound, so red there says the machine was busy, not that a member broke anything. Loosening the bound inside the train would change the gate under test.
- **Lesson:** **On a red timing spec, record the evidence (spec, duration, slot load), rerun that spec alone on the SAME tree and sha, and rule per spec: green alone is a load flake, red alone is a defect. Do not edit or loosen a spec inside a train; file it for its own PR.**
- **Guard:** none automatic; the train PR body lists each rerun and its ruling. Cf. [[L-359]], [[L-353]].

### L-324 · 2026-10-20 · testing · a long serial DB spec lane is run in batches, never one Jest process

- **Symptom:** the DB-backed lane (about 325 suites run serially) was killed with an out-of-memory error at roughly 130 suites on the Mac mini.
- **Root cause:** one Jest process keeps module registries and Prisma clients across suites, so memory grows with the suite count until the machine kills it.
- **Lesson:** **Run the DB lane in chunks (a fixed number of suites per Jest process, each against the same migrated database), and treat an OOM at a stable suite count as a batching problem, not a flaky test. Re-run only the failed chunk.**
- **Guard:** none automatic; the chunked invocation in the lane runbook.

### L-014 · 2026-08-31 · testing · #562

- **Symptom:** two mutation probes survived a green suite.
- **Root cause:** one test pinned collaborator _state_ instead of _consultation_; another used
  `.not.toThrow()` in bare node, where the code path early-returns without `window`.
- **Lesson:** **Assert behavior through the collaborator (seed a real cooldown; make the fake
  host throw) — a totality test must run against a hostile host, not an absent one.**
- **Guard:** rewritten probes in the scan-engine suite.

### L-015 · 2026-07-19 · testing · #301

- **Symptom:** a list page 400'd for weeks ("Failed to load data") while its sibling tab worked.
- **Root cause:** pagination hardening added `@Min(1)` to a list DTO whose web callers send
  `limit: 0` as the fetch-all sentinel.
- **Lesson:** **Before tightening any list-DTO validation, grep `limit: 0` and other sentinel
  params across every client — hardening a contract means checking its consumers.**
- **Guard:** DTO regression specs (products, suppliers).

### L-066 · 2026-09-04 · testing · watchdog spec

- **Symptom:** a spec green on CI failed on every loaded dev box, pushing people to skip the pre-push gate.
- **Root cause:** a fixed 500 ms `setTimeout` stood in for "the spawned child has booted"; bare Node boot here is 0.6–6 s. A poll alone still fails: the api lane's undeclared Jest cap is 5 s.
- **Lesson:** **A fixed delay is never a readiness signal. Wait on the observable (log line, exit, stream) with a capped poll, kill the child in `finally`, and give the async test its own timeout above the cap.**
- **Guard:** `visibility-watchdog-script.spec.ts` slow-boot repro (`NODE_OPTIONS=--require slow-boot.cjs`, 1.5 s) stays green.

### L-076 · 2026-09-05 · testing · F13

- **Symptom:** an E2E toast assertion via bare `getByText` hit a strict-mode violation
  (2 elements) after the app gained an aria-live announcer that repeats toast copy.
- **Root cause:** the same string is rendered twice on purpose — the visible toast
  (`RadixToast.Title`) and Radix's own aria-live status region, portaled to `<body>`, which
  mirrors the same title text for screen readers.
- **Lesson:** **assert toasts through the toast container, never a bare text lookup — any copy
  that is also announced resolves to two elements.** Scope through
  `getByRole("region", { name: /notifications/i }).getByRole("listitem")`, not `page.getByText`.
- **Guard:** the `getByRole("region"…).getByRole("listitem")` scoping convention (documented in
  `21-destructive-guards.spec.ts`; no shared toast-assertion helper exists yet — a gap this entry
  flags) applied at `apps/web/e2e/30-recurring-standing.spec.ts` (REG-B09, REG-B92).

### L-082 · 2026-09-06 · testing · bugs.mjs self-test

- **Symptom:** the registry self-test's pid-reuse fixture failed on an ubuntu runner (four checks in a
  cascade) and passed on every Windows run and on its own CI re-run.
- **Root cause:** the fixture forged a stale lock owner's boot stamp as "now minus 20 minutes"; the
  liveness check treats a stamp within 5 s of the machine's real boot as the same boot, and a CI runner
  that had been up about 20 minutes when the self-test started made the impostor look genuinely alive,
  so the waiter spun out and the next fixtures inherited its lock dir.
- **Lesson:** **never forge a timestamp relative to "now" by a plausible machine uptime — forge it
  relative to the real boot stamp, far outside any slop; and give every fixture its own setup and
  cleanup so a give-up cannot cascade into unrelated checks.**
- **Guard:** the pid-reuse fixture forges `bootAt = bootStamp() − 1 year` and asserts the
  "predates this boot" verdict; the owner-write fixture clears the lock dir before its own precondition
  (`scripts/campaign/bugs.mjs` self-test, step 6 of `npm run verify`).

### L-086 · 2026-09-07 · testing · #647

- **Symptom:** F08's two new post-deploy Playwright rows failed on their first deployed run while
  every other test passed: one expected the returns KPI to move by a hard-coded 10 (order line)
  when the deployed billed basis gave 15; the other's heading locator matched two `h1`s.
- **Root cause:** T2 rows are written without any run, so one encoded an order-line oracle for a
  value the fix had moved to the invoice, and one used an unscoped role locator on a layout whose
  header bar repeats every page title.
- **Lesson:** **a post-deploy money oracle is read from the API at test time — the created record's
  own billed figure, asserted `> 0` first so the row cannot pass vacuously — never computed from
  fixture arithmetic; and heading locators on dashboard pages are scoped to `#main-content`.**
- **Guard:** spec 29's `refundEstimate` fetch + vacuity guard; the T2 harness note in each
  bug-test-plan; a T2 row stays `proven-pending-deploy` until its deploy-triggered run is green.

### L-093 · 2026-09-08 · testing · #665

- **Symptom:** after #657 deployed, `/distributors` answered 307 with no `Location` header in
  production (and in the compose image), while `next dev` redirected fine — the deployment E2E
  (spec 36 T1) was the only thing that caught it.
- **Root cause:** the alias was a prerendered `redirect()` page; served from the ISR cache on the
  standalone server, it lost its `Location` header.
- **Lesson:** **URL aliases and legacy redirects belong in `next.config.mjs` `redirects()`
  (evaluated before middleware, carries `Location` for every UA), never in a prerendered page
  calling `redirect()` — the dev server masks this whole class, so the deployment E2E or a
  production image is the only oracle.**
- **Guard:** `apps/web/app/(marketing)/distributors-redirect.static.test.ts` pins the config
  entry and the page's absence; a repo-wide sweep for the same shape filed 9 unbatched rows
  (B251–B259) rather than extending this one test to cover them.

### L-060 · 2026-09-03 · testing · wave B′ P4

- **Symptom:** a spec commissioned as a "pin" (`tenant-findunique.db.spec.ts`) shipped 8/17 RED. Its
  own header said the block was red "before the fix", but the package was scoped test-only, so no
  fix was written and the branch's `npm run local:test:db` acceptance could not pass.
- **Root cause:** the brief asked for tests that _pin_ an invariant (cross-tenant
  `findUniqueOrThrow` throws) without anyone first checking the invariant held. It did not:
  `findUniqueOrThrow` was in neither tenancy layer of `prisma.service.ts` — absent from
  `POST_FILTER_METHODS`/`SCOPED_METHODS` in `_wrapTxWithTenant` and from `_tenantExtension`'s
  `$allModels` map — so it returned another tenant's row on `forTenant()` and inside
  `tenantTransaction()`.
- **Lesson:** **A "pin" brief must state the expected colour per test, and any test that comes out
  red escalates the package from `test:` to `fix:` on the spot.** A red pin is a live defect
  report, never a spec to ship as-is — and "we only add tests" is not a reason to leave one red.
- **Guard:** the RED BAR block now asserts `code: "P2025"` (Prisma's own not-found shape), so a
  regression that returns the row — or throws something else — fails the DB lane.

### L-061 · 2026-09-04 · testing · wave B′ P4

- **Symptom:** a fail-closed `default:` added beside Prisma's named `$allModels` handlers threw on
  every scoped query. Only the DB lane caught it — a unit test calling the handler directly stayed
  green.
- **Root cause:** Prisma composes `$allModels.$allOperations` WITH the named per-operation handlers
  rather than choosing the most specific one: a named handler's `query()` runs the catch-all next.
- **Lesson:** **A client-extension catch-all cannot coexist with a named map — write ONE
  `$allOperations` switch with an explicit default. And a spec that calls an extension handler
  directly proves nothing about how the framework COMPOSES it: exercise the composed chain (a real
  client, or the DB lane).**
- **Guard:** `prisma-isolation.spec.ts` drives the real `_tenantExtension`; `local:test:db` runs on
  `apps/api/src/prisma/**` PRs (`db-migrations.yml` paths).

### L-115 · 2026-09-12 · testing · #703 (W16 outage)

- **Symptom:** #702 shipped a controller with per-handler `@UseGuards(AddonGuard)` in a module
  that never imported `BillingModule`; unit specs (boundary mocks), lint and `tsc` were all green,
  the Docker healthcheck hid the boot crash, and prod API answered 502 for 26 minutes
  (`UnknownDependenciesException` at InstanceLoader).
- **Root cause:** Nest resolves a guard's constructor params from the REGISTERING module's scope;
  nothing in the gate chain compiles the Nest container, so a missing module import is invisible
  until the process boots.
- **Lesson:** **module wiring is a boot-time contract that boundary mocks and the type-checker
  cannot see — any diff touching `*.module.ts` or adding a guarded controller needs a proof the
  container compiles (the compose boot gate `local:up` → `local:validate`, or a repo-truth spec on
  the wiring shape) before it is pushed.**
- **Guard:** `apps/api/src/common/addon-guard-module-import.spec.ts` (every `AddonGuard` controller's
  registering module imports `BillingModule`; proven red on the pre-fix tree) + lane rule: compose
  boot before any push that changes module wiring.

### L-113 · 2026-09-12 · testing · CRM GoHighLevel handoff

- **Symptom:** the handoff's ExternalRef lookup used `where: { source: "gohighlevel" }` though
  the Prisma column is `externalSource`; 99 unit tests stayed green since every Prisma call was a
  `jest.fn()` mock typed `any` — a real client throws on statement one, so no customer is ever
  created in prod.
- **Root cause:** a mock-boundary spec proves control flow, not the schema contract.
- **Lesson:** **every new Prisma call site needs a proof its `where`/`data` matches the schema —
  a DB-lane spec, or a unit spec asserting the exact `where` against a
  `Prisma.<Model>WhereInput` literal so `tsc` rejects an unknown column — an `any`-typed mock
  proves nothing about columns.**
- **Guard:** `gohighlevel-handoff.service.spec.ts` #1 (filters on `externalSource`, never
  `source`) + the Opus review in fix-plan.md round 2.

## deploy

### L-019 · 2026-08-31 · deploy · #565

- **Symptom:** the first real APK run crashed at launch, then hung on an eternal spinner.
- **Root cause:** a native module's major-version pin mismatch, plus the native keystore
  rejecting key charsets web storage always accepted — silent write failures.
- **Lesson:** **The first run on a real device is its own test surface — native modules validate
  versions and key charsets that web builds and bundlers never exercise.**
- **Guard:** key sanitizer + regression tests (#565).

### L-018 · 2026-08-25 · deploy · #435

- **Symptom:** a "successful" pre-deploy backup was a 0-byte file.
- **Root cause:** bare `railway run pg_dump` ran against the _linked_ service (not postgres) and
  exited 0 anyway.
- **Lesson:** **A backup isn't a backup until its size and content are validated — pin the
  service explicitly and check the artifact before depending on it.**
- **Guard:** backup-validation step in the ship routine.

### L-017 · 2026-08-18 · deploy

- **Symptom:** after a platform incident, the production API came back pointing at an empty
  database — four months of data gone with the container.
- **Root cause:** the postgres service had **no volume**; data lived on the container
  filesystem, and platform backups were plan-gated and off.
- **Lesson:** **A stateful service without a mounted volume is data loss waiting for the next
  restart — verify volume + external dumps before trusting any DB; restores stream through
  `psql`, never a raw client.**
- **Guard:** volume + PGDATA subdir + 2-hourly R2 dumps with an empty-dump guard.

### L-245 · 2026-09-29 · deploy · SET LOCAL in a Prisma migration is a no-op without an explicit BEGIN/COMMIT (SA-582)

- **Symptom:** a migration used `SET LOCAL` to scope a setting to its own statements; the setting
  never applied, and nothing failed.
- **Root cause:** Prisma applies a migration file non-atomically here, statement by statement outside
  a transaction, and `SET LOCAL` only lasts until the end of a transaction, so with no enclosing
  transaction it changes nothing. Squawk did not flag it.
- **Lesson:** **A migration that relies on `SET LOCAL` (or any transaction-scoped setting) must open
  its own explicit `BEGIN` and end with `COMMIT`; otherwise the statement is a silent no-op.**
- **Guard:** `scripts/lint-migrations.mjs` (`npm run lint:migrations`) refuses `SET LOCAL` with no
  enclosing BEGIN/COMMIT (B896, #2746); pinned by `lint-migrations-script.spec.ts`.

### L-183 · 2026-09-16 · deploy · Railway dual-service deploy status race

- **Symptom:** a merge that changed only ONE of two Railway services showed its fresh deploy
  flip from `success` to `inactive` seconds later, reading as failed when the code had shipped
  fine.
- **Root cause:** Railway's two services share ONE GitHub deployment environment. The UNTOUCHED
  service re-posts its own `success` on its OLD sha shortly after the push (a routine re-affirm),
  and GitHub's deployment-status API treats both services' postings as one shared history — the
  untouched service's later post reads as superseding the just-shipped one.
- **Lesson:** **Never judge a Railway deploy by `.statuses[0].state` alone — that slot can be
  overwritten by the OTHER service's unrelated re-affirm within seconds. Read the full status
  history, or confirm the actually-served commit directly, before declaring a deploy failed or
  successful.**
- **Guard:** none yet — propose `post-deploy-check` reading the full status array (not just
  index 0) or verifying the served commit sha directly.

## domain

### L-424 · 2026-11-29 · domain · a marker an async-event handler writes is ended by every terminal exit of its session, in either event order; the provider does not order its events (#4604, SA-1340; #4590, W-1518)

- **Symptom:** a settled plan pick that was refused unapplied could arrive before its own unpaid completion. The late completion wrote the link marker, the link stayed pending, and every later checkout was refused as still clearing and every price push skipped until staff acted. #4590 had already closed three other exits that left the same marker pending.
- **Root cause:** the handler ended the session's marker on the exits someone had tested in the usual order (completion, then settle). A refused-pick exit did not pass `sessionMarker`, so with the events reversed nothing ended the link. Money failed safe; the business was stuck.
- **Lesson:** **When a webhook handler writes a state marker, list every terminal outcome of the session (paid, refused, failed debit, expired, cancelled) and make each one end that session's marker through the one writer, whatever order the events arrive in. Test each terminal exit with its events in both orders, and keep the writer's own "only this session, only if nothing is linked" guard so an extra end is inert.**
- **Guard:** the SA-1340 and W-1518 cases in `apps/api/src/billing/` specs (a refused settle before its unpaid completion is not pending; an orphan card-pick row never ends a new session's link); the fix-revert probe of dropping `sessionMarker` turns three red.

### L-332 · 2026-10-21 · domain · an existing line is shown, edited and previewed in the unit it was sold in, at its own stored pack and price

- **Symptom:** the invoice edit form opened a boxed line as one total-pieces Qty (48) beside the per-box price (21.60), and a boxed line with no product posted a bare qty that re-billed 48 times the box price. Siblings: a repacked product previewed a stored 12-per-box line's Piece at the live size and list price, and a Today's-sales row read "24" for a line sold as 2 cases.
- **Root cause:** the form, preview or row took its unit from the live product or from total pieces instead of the line's stored sold unit (boxes, pieces, pack size, unit label, price), so quantity and price sat in different units.
- **Lesson:** **Read, edit and preview an existing line in the unit it was sold in, from its stored boxes, pieces, pack, unit label and price; convert to total pieces only at the edge, and post the split for every boxed line. Never put a pieces quantity beside a per-box price, and never price a stored line from the live product.**
- **Guard:** `SoldUnitQty.tsx` with the row-688 test; `orders/[id]/stored-pack-basis.ts` (`ownPack`, row 630); `foldItemNames` in `packages/pricing/src/counter-park.ts` (receipt quantity text). Cf. [[L-300]].

> archived 2026-09-06 for headroom (L-082 added) — guard automated (db-locks specs, orders.merge-lock spec).

### L-054 · 2026-09-03 · domain · PR-2 `imp-02-order-merge-advisory-lock`

- **Symptom:** a money-critical read-fold-write (order merge) was serialized by an in-process
  promise chain that a second replica cannot see; the deferral note said scaling would corrupt
  lines silently.
- **Root cause:** the lock lived where the code was, not where the data is.
- **Lesson:** a lock guarding a read-then-absolute-write must live in the system of record
  (`pg_advisory_lock` on a pinned connection, or inside the write's own transaction) — never in
  process memory; prove it with two sessions against a real database (`*.db.spec.ts`), never a
  mocked service alone.
- **Guard:** `db-locks.spec.ts` (T1), `db-locks.db.spec.ts` (T4, `npm run local:test:db`),
  `orders.merge-lock.spec.ts` (T3), and `orders.scan-hardening.spec.ts`'s concurrent-merge case.

### L-022 · 2026-08-21 · domain · #393

- **Symptom:** 40% of a live buyer portal showed $0.00 — and the server would have billed it.
- **Root cause:** a FIXED per-unit promo scoped to ALL products, clamped at $0; the engine
  couldn't express the owner's real intent (buy-N-get-M), so it was faked with a dangerous
  approximation.
- **Lesson:** **Promotions apply to CUSTOMER orders only — and a pricing mechanic the engine
  cannot express will be misconfigured into one it can; build the real mechanic or block the
  config.**
- **Guard:** BUY_N_GET_M promotion type (#393); $0-exposure scan script.

### L-020 · 2026-07 · domain

- **Symptom:** invoices billed less than the agreed override price.
- **Root cause:** order→invoice conversion re-encoded a price override as
  `discount = originalPrice − unitPrice`, double-counting a discount already baked into the net
  `unitPrice`.
- **Lesson:** **A price override is net `unitPrice` + `originalPrice` (display) +
  `discount: 0` — `discount` is reserved for explicit operator discounts; never derive one from
  the other.**
- **Guard:** invoices spec "does NOT double-count a price override".

### L-071 · 2026-09-04 · domain · OCR gate

- **Symptom:** every invoice scan returned 403 for days; the web modal said "check the file and try again", so it read as a bad file, not a missing entitlement.
- **Root cause:** #475 put `@RequireAddon("ocr")` on live routes with no backfill and no plan bundling the add-on, and the web discarded the server's message.
- **Lesson:** **A new entitlement gate on an existing route is an outage unless it ships observe-first: register the key with a review date, allow-and-log until the backfill exists, fail closed only for unregistered keys, and always surface the server's message.**
- **Guard:** `ADDON_GATE_REGISTRY` pins P1a–P1h and REG-OCR-1 T1–T8; e2e OP-17g; the CLAUDE.md "Entitlement gates" rule and the PR-template line.

### L-095 · 2026-09-08 · domain · #668

- **Symptom:** the fix's first round wired the scan FAB's tap to the wrong prop (inert, compiled
  cleanly); round two found both handlers optional on shared `BarcodeFab` let `<BarcodeFab />`
  compile into a dead control across five existing mounts too.
- **Root cause:** mutually exclusive handlers (`onScanned` opens its own camera; `onPress`
  intercepts the tap for a caller with its own scan surface) were modelled as independent optional
  props, so neither being supplied still typechecked.
- **Lesson:** **Model mutually exclusive handlers on a shared component as a discriminated union
  (exactly one of `onScanned` / `onPress`), so a no-op mount is a TYPE error — pin it with a props
  test.**
- **Guard:** `barcode-fab-props.test.ts` (`tsc --noEmit`: rejects neither/both) + `BarcodeFab.tsx`'s
  discriminated-union `Props`.

### L-098 · 2026-09-08 · domain · #673

- **Symptom:** a keyboard user saw a fragmented purple focus ring and a wrapped arrow on the
  Sign-in menu items.
- **Root cause:** an interactive element containing several inline children (icon, label, glyph)
  was left `display: inline`, so `:focus-visible` painted once per line box and the trailing
  glyph wrapped.
- **Lesson:** **Any focusable element that holds more than one child is a flex/grid/block
  container with `white-space: nowrap` where the row must not break; the focus ring lives on the
  element, never on its children; pin the rule with a CSS-rule test, never a source-text grep.**
- **Guard:** the `signin-menu` assertions in `marketing-port.static.test.ts`.

### L-047 · 2026-09-04 · domain · F25

- **Symptom:** run dates, licence expiries and dashboard dates shifted a day for viewers west of
  UTC; on-time % was judged against the UTC day-end for tenants in New York; a driver location
  POST was rejected on a platform sentinel `-1`.
- **Root cause:** calendar dates stored as UTC midnight were read with local getters or
  `toLocaleDateString`; one writer stored local `23:59:59`; analytics never read
  `TenantConfig.timezone`; a sentinel reached a `@Min(0)` DTO unmapped.
- **Lesson:** **A calendar date is a string, not an instant: store it as UTC midnight, render and
  edit it only through the shared calendar-date helper (web/mobile mirrors), and evaluate day
  boundaries in the TENANT's timezone through the one api helper — never `setHours`, local
  getters or `toLocaleDateString` on a date-only field. A device sentinel (iOS `-1` for unknown
  heading/speed) never reaches a bounded DTO unmapped — map it to null at the client seam and
  mirror every server bound there, or one unknown field 400s the whole payload.**
  A test for any of this must take the zone as DATA: under `TZ=UTC` — CI and the API image —
  host-local and UTC components are identical, so a host-clock oracle is green on the buggy
  body, and an in-file `process.env.TZ` pin is inert under jest (the sandbox gets a copy of
  `process.env`).
- **Guard:** REG-B59 e2e under `timezoneId`; REG-B118 tenant-tz jest with a DST fixture;
  REG-B90/B91 mobile helper tests + the mirror-identity pin; the revenue-trend pin uses a Date
  whose local getters disagree with its ISO view; REG-B185 DTO spec ([[L-026]] client sentinels
  never reach a validator unmapped).

### L-104 · 2026-09-11 · domain · B215

- **Symptom:** a same-key retry of a staff order merge folded the same cart in twice; once the key
  committed with the fold, the retry replayed instead — and skipped the post-fold invoice resync +
  credit sync/settle, leaving the order's invoice and credits out of sync forever.
- **Root cause:** the key committed INSIDE the fold's transaction while the convergent tail after
  it stayed outside, so "already done" was true of the irreversible step and false of everything
  after it. The same diff's new Prisma model also failed `schema-folder.spec.ts`'s model-count
  pin.
- **Lesson:** **An idempotency key must cover the whole unit of work: commit the key with the
  irreversible step, and make every step after it convergent and re-run on replay; append-only
  steps (a revision snapshot) stay behind the key. Any Prisma model change puts
  `apps/api/src/common/schema-folder.spec.ts` in the radius.**
- **Guard:** REG-B215 T2b + T16 in `orders.merge-idempotency.spec.ts`; the `schema-folder.spec.ts`
  model-count pin.

### L-122 · 2026-09-13 · domain · F39 (B310/B311/B315 wallet/invoice lost updates)

- **Symptom:** B310 — `applyAdvancePaymentToInvoice` read `AdvancePayment.balance` and decremented
  it as two separate statements inside one Prisma transaction; two concurrent applies of the same
  advance both read the same balance and both passed the "has remaining balance" check, driving it
  negative. B311 — `recordStandalonePayment`'s buyer/online overpay guard had the identical shape
  one call away, on `Invoice` instead of `AdvancePayment`.
- **Root cause:** a single Prisma `tenantTransaction` is NOT a lock — under READ COMMITTED, a plain
  read inside it sees only what's already committed, so a check-then-act on a row neither
  transaction has locked lets two concurrent callers both read the pre-decrement value and both
  proceed; only an explicit row lock (or an equivalent serializing primitive) closes the window.
- **Lesson:** **A balance/limit check followed by a write to the SAME row, inside one transaction,
  is a check-then-act race unless something locks the row (or the caller) BEFORE the read — a
  customer-keyed `withAdvisoryLock` when the critical section spans multiple tables/calls (the
  house pattern for money serialization), or a plain `SELECT ... FOR UPDATE` inside the same tx
  when it's one row — or, when the write is a single column and the cap is expressible in SQL
  (B315's advance-restore), skip locking altogether: one atomic `UPDATE ... SET col = LEAST(cap,
col + delta)` has no read-modify-write window at all. And such a fix is regression-testable
  WITHOUT a live database: mock the lock
  primitive (`withAdvisoryLock`, or the specific `$executeRaw` call) with a per-key promise chain
  that genuinely serializes concurrent callers in call order, drive two concurrent calls through
  the real service method, and assert on the wrong VALUE (balance negative, sum overpaid) — then
  confirm the test is real by temporarily reverting the fix and watching it fail on that same
  wrong value before restoring it.**
- **Guard:** `apps/api/src/customers/customers.service.spec.ts` "B310: two concurrent applies of
  the SAME advance never drive its balance negative" (promise-chain `withAdvisoryLock` mock);
  `apps/api/src/invoices/invoices.service.spec.ts` "B311: a concurrent office payment can no
  longer overpay the invoice past its live balance" (promise-chain `$executeRaw` mock, released
  when the whole `tenantTransaction` call settles — not at the raw-query call site). Both verified
  red-then-green by hand before commit.

### L-130 · 2026-09-13 · domain · F27 B15 (estimates)

- **Symptom:** the estimate detail page offered "Convert to Invoice" on DRAFT and SENT rows while
  the API's convert claims ACCEPTED only, so the control failed every time it was shown; and a
  successful convert navigated to `/invoices/undefined` because the page read `invoiceId` from a
  response keyed `id`.
- **Root cause:** the client computed its own enable predicate (`DRAFT || SENT || ACCEPTED`) from
  a guess rather than the server's claim predicate, and hand-typed the mutation result instead of
  the shape the endpoint returns.
- **Lesson:** **A control that fires a server state transition renders on ONE predicate equal to
  the server's claim predicate (same status set, from the shared enum), and a navigation off a
  mutation result reads the field the server actually returns — a hand-typed response type is a
  silent `undefined`.**
- **Guard:** every Convert control in `estimates/[id]/page.tsx` renders on the single
  `canConvert = status === "ACCEPTED"` binding (:220) since b47a74a5; `useConvertEstimateToInvoice`
  typed `{ id }`. Pinned by `[id]/page.test.tsx` (zero controls on DRAFT/SENT, exactly two on
  ACCEPTED, navigates on `data.id`) — landed 2026-09-13; B394 (B15-NAV) closes with this proof.

### L-131 · 2026-09-13 · domain · F27 B17/B79 (estimates)

- **Symptom:** the create form required an Issue Date the request never carried and the service
  never wrote (the column had landed by migration earlier); every row rendered `createdAt` in its
  place. "Send" flipped DRAFT→SENT with a toast claiming an email went out — no email path exists.
- **Root cause:** a column landed with no write path — DTO, form payload and service `create`
  were never audited for it — and UI copy described a side effect the endpoint does not have.
- **Lesson:** **A migrated column with no write path is a bug the schema cannot show — when a
  column lands, audit every write site (DTO → service `create`/`update` → form payload) in the
  same change; and UI copy names only the effect the endpoint has (a status flip is "marked as
  sent", never "sent").**
- **Guard:** `estimates.service.ts create()` validates (`/^\d{4}-\d{2}-\d{2}$/` plus an ISO
  round-trip compare — the regex alone accepts an out-of-range day/month, e.g. `2026-02-31`, which
  `Date` silently rolls over instead of rejecting) then persists `dto.issueDate`; shared
  `Estimate.issueDate?: string | null` in `packages/types/api/misc.ts`; the toast copy (aa47ee9e).
  Pinned by `estimates.service.spec.ts` and `estimates.issue-date.db.spec.ts` (real Postgres) —
  landed 2026-09-13. `CreateEstimateDto` now declares `issueDate?: string`, no more `as any` cast.

### L-249 · 2026-09-30 · domain · a blank money cell may default; a present-but-unparseable one must reject the row (#2190)

- **Symptom:** an invoice import with a cell like `12abc` wrote a $0.00 invoice (or line) and reported
  success; `1e5` imported as 100000.
- **Root cause:** the invoice importer read money as `parseImportMoney(cell || "0") || 0`, so "absent"
  and "present but invalid" shared one path and the trailing `|| 0` turned NaN into $0. The
  products/customers importer already had the strict check; the invoice path kept a second, lenient
  parser (the L-167 second-copy shape).
- **Lesson:** **On a bulk/CSV money or quantity write, a blank cell may take its documented default, but
  a present-but-unparseable cell must skip the row or group with a reason BEFORE any write, never
  coerce with `|| 0` / `?? 0`; every importer reads money through the one strict parser
  (`parseStrictMoneyCell`).**
- **Guard:** `import-invoice-money-2190.spec.ts` (each money column, a later-line skip, overflow, blank
  defaults) and its `.db.spec.ts`; cf. [[L-167]].

### L-248 · 2026-09-29 · domain · one rounding body per precision; never inline a Math.round nudge (#2717, SA-574 H1)

- **Symptom:** an inlined `Math.round(n * 1e4) / 1e4` (or a `+ Number.EPSILON` nudge) rounds a
  half-at-the-last-decimal value DOWN, so the same number lands a unit apart on two paths (the
  REG-B122 class, now at 4 dp).
- **Root cause:** scaling by 1e4 puts the half-way case within EPSILON of a float boundary; a nudge
  cannot be right for every magnitude, and a second copy of the body drifts from the first.
- **Lesson:** **`round4` in `packages/pricing` is the only 4-decimal rounding body (and `roundMoney`
  the only cents body); every 4-dp value goes through it, never through a re-inlined expression.**
- **Guard:** `round4` (half away from zero via the decimal-string path) with `roundUnitCost` delegating
  to it; pinned by `golden.spec.ts` (ROUND4_FIXTURES) and `component-price.spec.ts`.

### L-237 · 2026-09-28 · domain · a side effect fired inside a transaction still fires when it rolls back (#2526)

- **Symptom:** invoice realtime events told operators and buyers about changes whose transaction
  later rolled back, or was retried.
- **Root cause:** gateway emits are fire-and-forget; helpers called from a transaction body
  emitted directly, so nothing tied the send to the commit.
- **Lesson:** **A side effect that cannot be rolled back (socket emit, email, webhook, queue push)
  is queued inside the transaction and flushed only after it commits: a rejected transaction
  flushes nothing, and a retried attempt resets the queue first. Pass the queue into every helper
  the transaction body calls, and pin it with a tripwire that fails on a direct emit.**
- **Guard:** `common/after-commit.ts` (`AfterCommit`, `withAfterCommit`), `after-commit.spec.ts`,
  `invoices/emit-after-commit.tripwire.spec.ts`. Cf. [[L-221]].

### L-185 · 2026-09-17 · domain · B440 (report `total` repurposed, footer stopped matching its own column)

- **Symptom:** a report's `total` field was repurposed from "sum of the displayed column" to a
  pre-tax, windowed expense figure — the footer stopped equalling the sum of its own column.
- **Root cause:** one field was serving two consumers at once: a UI sum-of-column invariant and a
  cross-report reconciliation value. Changing the value for one silently broke the other, because
  nothing named which contract the field promised.
- **Lesson:** **When a report field feeds both a displayed column's own sum AND a value another
  report must reconcile against, give the two consumers separate named fields — never let one
  field serve both.**
- **Guard:** none yet — propose a regression test with a fixture where the two diverge (nonzero
  tax), asserting both formulas independently.

### L-344 · 2026-10-24 · domain · an idempotent early return still retries the side effect; a status lift is a predicate with a CAS twin (#3599)

- **Symptom:** a card payment reinstated a tenant an admin had locked, and a redelivered checkout webhook skipped the price push its first delivery had failed to make.
- **Root cause:** the payment handlers lifted any non-ACTIVE status, and the "already applied" early return also skipped a non-idempotent side effect that could have failed the first time.
- **Lesson:** **A money event lifts a lock only through ONE predicate with a compare-and-set twin (`paymentReinstatable` / `paymentReinstatableWhere`), so the check and the write are one statement. An idempotent early return still retries the side effect that may have failed on the first delivery.**
- **Guard:** the dunning-config and billing webhook specs.

### L-349 · 2026-10-25 · domain · prove every id a write references is in the tenant, on the outer client, before any write (681 PR A)

- **Symptom:** a create or update stored an id (customer, product, supplier, category) that pointed at a row of another tenant, or at nothing; nothing refused it.
- **Root cause:** the writers trusted the id a client sent. Tenant scoping covered the row being written, not the rows it referenced.
- **Lesson:** **A create or update that takes ids of other rows calls one helper (`assertRefsInTenant`) on the outer client before it opens a transaction. It checks existence and tenant only; archived or deleted state stays a separate policy. Roll it out behind a read-only, counts-only census so existing cross-tenant links reach the architect before the proof starts refusing.**
- **Guard:** `assert-refs-in-tenant.ts` plus per-service specs; `report-cross-tenant-refs.mjs` census run by the owner.

### L-351 · 2026-10-29 · domain · a business day (due, overdue, expiry, default date) is the tenant's calendar day, judged by one shared rule; host and browser zones never decide it

- **Symptom:** in one window six surfaces judged a day in the wrong zone: browser-day sale and invoice dates, host-day badge and OVERDUE, a licence expired from UTC midnight of its printed date, a report date moved by the host offset.
- **Root cause:** each caller compared a stored date with `new Date()` in its own zone. The house rule named a helper but nothing listed the callers, so each compare was a fresh copy, and UTC CI hid it.
- **Lesson:** **Judge every today, due, overdue, expiry or default date through one shared tenant-day rule, passing the tenant's zone in; an unknown zone reads UTC, never "always valid". Pin the callers in a spec that fails on a new inline date-vs-clock compare, and test with the zone as data in a child process, never an in-worker `process.env.TZ`.**
- **Guard:** `licence-validity-callers.spec` (07ce43595), `page.no-browser-clock.static.test.ts` (#3775), child-process premise in `pg-utc-types.spec.ts` (#3717). Evidence #3775, #3778, #3781, #3717, B330. Cf. archived L-047, L-232, L-252.

## security

### L-023 · 2026-07 · security

- **Symptom:** production login failed with "Invalid credentials" on correct passwords after a
  security pass.
- **Root cause:** the tenant-slug cookie was made `httpOnly`; the login page reads it via
  `document.cookie` to send `X-Tenant-Slug`, so tenant resolution fell back to a reserved host
  slug → null tenant → no user match.
- **Lesson:** **Before hardening any cookie/header/token, grep every consumer — a best practice
  applied against the architecture is an outage; prod-gated flags demand prod-mode
  verification.**
- **Guard:** non-httpOnly requirement documented at the cookie's writers/readers.

> archived 2026-09-06 for headroom — guard automated (registry-guards, making room for L-080).

### L-044 · 2026-09-02 · security

- **Symptom:** four fixes in one batch were "protected" by things that had never once done
  anything — a log-only APP_GUARD that read `req.user` before any route guard populated it (never
  fired), and a green unit test asserting a DRIVER _may_ write a price override (it asserted the
  bug).
- **Root cause:** a guard that always returns `true` and a test that always passes are
  indistinguishable from working ones; nobody had asked what would turn either red.
- **Lesson:** **Green is a claim, not evidence. Before inverting a requirement, grep the suites
  for a test that asserts the OLD behaviour (it passes on the bug — invert it, don't route around
  it); before trusting a side-effect-only guard or interceptor, name the input that makes it act
  and prove that input exists at that point in the pipeline (APP_GUARDs run before route guards,
  so `req.user` is never set there).**
- **Guard:** `REG-B132` (the inverted test) and `REG-B165` (`impersonation.guard.spec.ts` header
  case with `req.user` undefined); mutation probes in the F14 PR body.

### L-236 · 2026-09-28 · security · a stored storage key is trusted only after an exact own-prefix segment match (#2538, #2547)

- **Symptom:** a tenant could plant another tenant's object key in its own product row (`PATCH
  /products/:id` `imageKeys`) and have the server presign or delete it; separately, a POD key
  `tenants/<own>/pod/../../<other>/…` passed a `startsWith` ownership check.
- **Root cause:** a key persisted on a tenant-owned row was trusted once written, and ownership
  was tested as a string prefix, which cannot see `..` segments.
- **Lesson:** **Validate a storage/object key by parsing it into segments — exact segment count,
  every segment from a safe-character allowlist, no `.`/`..`/empty segment, the owner id in its
  fixed position — never with `startsWith`. Check it at write AND again at every sign/read/delete,
  so a row poisoned before the write guard existed still leaks and deletes nothing.**
- **Guard:** `products/product-image-keys.ts` (`isOwnProductImageKey`, `assertImageKeysReorder`) +
  `image-key-signing.tripwire.spec.ts`, `products.image-keys-2533.spec.ts`;
  `routes/pod-artifacts.util.ts` (`isPodStorageKey`, `podCaptureValueRefusal`) +
  `routes.pod-key-traversal-2542.spec.ts`; `scripts/report-2533-product-image-keys.mjs` finds
  rows poisoned before the fix.

## Archived 2026-09-04 — compaction before PR-4 + B′ landing

> Register hit its cap (40/40 entries, 40,917/40,960 B). Compacted to restore headroom before the
> next landings. Selection: aged (before 2026-08-15) with zero citations across
> `.claude/code-map`, `docs`, `CLAUDE.md`, `apps`, `scripts`; or guarded by a mechanical
> spec/script that has since merged and shipped, making the register entry no longer the only
> thing standing between a session and the mistake. Ids are unchanged and remain citable.

### L-008 · 2026-07 · process

- **Symptom:** production login broke after a commit titled as API-only security work.
- **Root cause:** a web-middleware change rode along in a commit scoped and reviewed as API-only.
- **Lesson:** **Never edit a layer outside the batch's stated scope — surface it and ask; a
  commit title must name every layer it touches.**
- **Guard:** none — judgment.

_Archived: aged (2026-07, before the 2026-08-15 cutoff), zero citations in code-map/docs/CLAUDE.md/apps/scripts._

### L-021 · 2026-08-12 · domain · #335

- **Symptom:** receiving a vendor bill 500'd (P2025) on real data despite green unit tests.
- **Root cause:** nested-created child rows carry NULL `tenantId` (nested writes bypass the
  tenant proxy's create-injection), so tenant-scoped child updates can never match them.
- **Lesson:** **In tenant-scoped services, write child rows THROUGH the parent's update — and
  audit any direct per-child write for the NULL-tenantId class.**
- **Guard:** single-helper pattern (`lineInventoryDelta`); class flagged for review.

_Archived: aged (2026-08-12, before the 2026-08-15 cutoff), zero citations in code-map/docs/CLAUDE.md/apps/scripts._

### L-052 · 2026-09-03 · process · PR-1 `imp-03a`

- **Symptom:** the documented boot-time DDL (`main.ts`) had an undocumented twin
  (`platform-config.service.ts` creating two tables and an index on every boot, ungated).
- **Root cause:** "retire the DDL" was scoped to the site the docs named, not to every raw-DDL
  call site.
- **Lesson:** Retiring a runtime schema writer means grepping every raw-execution shape —
  `$executeRaw*`, `$queryRaw*`, AND bare driver calls like `pool.query(…)` — across `src` and
  `scripts`, proving the live DB already matches the datamodel (`migrate diff --exit-code` → 0)
  before deleting, then deleting: a default-off flag leaves the contradiction in place.
- **Guard:** `apps/api/src/common/no-runtime-ddl.spec.ts` (static tripwire) + the drift gate in
  `db-migrations.yml` and `prod-migrate.mjs`.

_Archived: guarded by a merged mechanical check — `apps/api/src/common/no-runtime-ddl.spec.ts`
exists in the tree, plus the `db-migrations.yml` drift gate and `prod-migrate.mjs`._

### L-053 · 2026-09-03 · tooling · PR-1 `imp-03a`

- **Symptom:** every `local:*` npm script that set an env var failed on Windows with "'DATABASE_URL'
  is not recognized as an internal or external command", although a runbook said they were
  verified green that day.
- **Root cause:** npm runs package scripts through cmd.exe on Windows (no `script-shell`), and the
  scripts used POSIX `VAR=val sh -c '…'` prefixes; the "verified" claim came from a POSIX shell.
- **Lesson:** an npm script that must set environment is not cross-platform until the environment
  is set by a node shim (`scripts/local-env.mjs`) — never by a `VAR=val` prefix or `sh -c`; a
  runbook's "verified working" is true only for the shell it named.
- **Guard:** `apps/api/src/common/local-env-script.spec.ts` + the `local:*` scripts all routed
  through the shim.

_Archived: guarded by a merged mechanical check — `apps/api/src/common/local-env-script.spec.ts`
exists in the tree and the `local:*` scripts route through the shim._

### L-059 · 2026-09-03 · tooling · wave B′

- **Symptom:** the architecture review's Option B recommended Atlas for destructive-migration
  linting; planning around it would have shipped a tool that can't do the job.
- **Root cause:** Atlas's `migrate lint` went **Pro-only since v0.38**, and its `--dir-format`
  flag never supported Prisma's migrations layout to begin with — neither fact was checked against
  current docs before the recommendation was written down.
- **Lesson:** **A tool recommendation in a review is a claim — verify licensing and format support
  against current docs before planning around it.** (Atlas lint went Pro-only; its dir formats
  never included Prisma.)
- **Guard:** `docs/IMPROVEMENTS.md` item 3 now names Squawk (`squawk-cli`, free, Prisma-compatible)
  with the refuted Atlas facts inline; `scripts/lint-migrations.mjs` + `apps/api/.squawk.toml`
  ship the working substitute.

_Archived: guarded by a merged mechanical check — `scripts/lint-migrations.mjs` and
`apps/api/.squawk.toml` exist in the tree and ship the working substitute._

### L-032 · 2026-09-01 · tooling

- **Symptom:** forcing a transitive past a parent's exact pin failed twice, each time silently.
  First: adding the root `overrides` pin and regenerating with `--package-lock-only` left the
  hoisted entry on the OLD version — a no-op fix for a no-op fix. Then: deleting just that one lock
  entry and regenerating DID move it, and **broke every file upload in the process**, with no error
  anywhere — requests returned 201 and the file was simply absent.
- **Root cause:** two distinct properties of npm, both invisible in a green build. (1) An override
  applies only when npm **resolves** an edge; `--package-lock-only` keeps pre-existing subtrees that
  predate the pin. (2) Deleting a package's lock entry without its `node_modules/<pkg>/node_modules/*`
  children orphans them: the nested `type-is` survived, its nested `media-typer@0.3.0` did not, so
  `type-is` silently fell through to an incompatible root-hoisted `media-typer@1.1.0`, stopped
  recognising `multipart/form-data`, and multer skipped every request without complaint.
- **Lesson:** **Adding an override is not applying it, and pruning a lock entry prunes a subtree.
  Remove the WHOLE `node_modules/<pkg>(/…)*` family, run a real `npm install` (never
  `--package-lock-only`, which builds an ideal tree it never has to make work), then assert three
  things separately: the hoisted version moved, `validate-lock` reports `skew 0 new`, and the
  library still does its job.**
- **Guard:** `multer-field-limits.security.spec.ts` — it resolves multer from
  `@nestjs/platform-express`'s own directory and asserts >= 2.3.0, and it exercises a real
  multipart request end-to-end, which is what actually caught the orphan. `validate-lock` names the
  skew directly (`media-typer: found 1.1.0, wanted 0.3.0`), so it is a gate failure, not a mystery.

_Archived: guarded by a merged mechanical check — `multer-field-limits.security.spec.ts` exists in
the tree and exercises a real multipart request end-to-end._

### L-033 · 2026-09-01 · security

- **Symptom:** the version bump that "fixed" a High-severity DoS advisory left the vulnerability
  fully exploitable on every endpoint, even once the upgrade genuinely landed.
- **Root cause:** the upstream fix was a new **opt-in** option (`fieldArrayIndexLimit`), gated on
  `hasOwnProperty` and defaulting to `Infinity`. Nothing changed for a caller who upgraded and
  passed the same options as before. Two further layers had to be crossed before it worked at all:
  the framework's own closed `limits` type had no such key (a fresh object literal would not
  compile), and the framework's error mapper had never heard of the new error code, so the guard
  firing produced a 500 and a monitoring capture per request instead of a 400.
- **Lesson:** **Upgrading past a CVE is not mitigating it. Read the upstream fix and ask whether it
  is a new DEFAULT or a new OPTION — and if it is an option, trace it the whole way: does it
  typecheck, does the framework forward it, and what does the caller actually receive when it
  fires?**
- **Guard:** `multer-field-limits.security.spec.ts` asserts the rejection is a 400 end-to-end, and
  proves the guard is load-bearing by showing the same request succeeds without it.

_Archived: guarded by a merged mechanical check — same `multer-field-limits.security.spec.ts` as
L-032, which asserts the 400 rejection end-to-end._

### L-031 · 2026-09-01 · domain

- **Symptom:** a bug report (written from a review lens's own finding) named `deleteCustomer` as
  destroying invoices without reversing their regulated-ledger entries. Reading it on master, that
  site cannot destroy an invoice at all — its hard-delete path is only reached when the pre-flight
  counted ZERO invoices. Meanwhile two sibling paths in the same file, named nowhere in the report,
  destroy invoices freely: one blocks only PAID/SENT (so it deletes DRAFTs), the other has no
  invoice guard whatsoever.
- **Root cause:** the finding was recorded by pattern-match — "invoice.deleteMany with no ledger
  call nearby" — without evaluating the guard that decides whether the block is reachable. The
  pattern was real; the location was wrong, and the two worse instances were missed because they
  did not match the grep as cleanly.
- **Lesson:** **A reported location is a hypothesis, not a finding. Before fixing, re-derive which
  call sites can actually REACH the bad state, and sweep the whole file for siblings — the
  reachable ones are often not the reported one.** Fixing the reported site alone would have
  shipped a green test over an untouched leak.
- **Guard:** `customers.purge-ledger.spec.ts` covers all three sites and pins the reversal-before-
  delete ordering. Second-order fact worth keeping: **a DRAFT invoice already carries ledger rows**
  (`createSplitInvoices` writes them in the transaction that creates the DRAFT), so "we only delete
  drafts" never justifies skipping the reversal. Same family as [[L-029]].

_Archived: guarded by a merged mechanical check — `customers.purge-ledger.spec.ts` exists in the
tree and covers all three sites with the reversal-before-delete ordering pinned._

## Archived 2026-09-04 — guard in place, cap discipline (#597)

### L-029 · 2026-09-01 · domain · #588

- **Symptom:** cancelling an order destroyed value three ways at once — it voided the invoice for
  goods already delivered, never returned the creation-time stock decrement, and its sibling
  `deleteOrder` skipped the regulated-ledger reversal both other invoice-destruction paths
  performed. All three had shipped green.
- **Root cause:** the conservation rules were built for the **edit** path and the **teardown**
  paths were simply never enrolled in them. Every signal each fix needed already sat in the same
  file — the delivered-qty clamp, the reversal call — and was not consulted. Nothing failed
  loudly, because a conservation law has no natural test: stock is only wrong much later, and
  nowhere near the cancel that caused it.
- **Lesson:** **When a codebase establishes an invariant on one path, enumerate every OTHER path
  that reaches the same state and enroll it explicitly — an invariant with a known exception is a
  bug with a scheduled date.** Search by the STATE being mutated (who else deletes an invoice, who
  else writes `order.status`), never by the feature name: the violating paths are the ones that
  never mention it.
- **Guard:** `orders.lifecycle-conservation.spec.ts` + its pins spec, 9 mutation probes. The same
  search immediately found two more instances, recorded not fixed: `routes.service.ts` has **five**
  `order.status` writers and only one runs the invoicing side effects (→ F11), and the customer
  purge is a **fourth** `reverseInvoiceEntries`-skipped hard delete — at four instances the answer
  is a shared guard, not a fourth point-fix. See [[L-008]] for why they stayed out of scope.

## Archived 2026-09-05 — cap discipline on the F25 merge (post-#612)

Merging `fix/F25-calendar-date-correctness` (L-047) onto master's register — already at 40 of
40 entries and 40,478 of 40,960 bytes — put the active file over BOTH caps. Two entries moved
here verbatim: L-036, whose guard (`REG-B72 (T22)`) is landed and turns red when disabled, and
L-028, whose rule now lives at its call site in `.claude/code-map/api.md` beside the root
`overrides` pin it argues for. Two rather than one so the register lands with real headroom —
[[L-039]]: a cap reached with ~0 margin is a tripwire for the next unrelated branch.

### L-036 · 2026-09-01 · testing · #TBD

- **Symptom:** a transition deny-list whose every (from,to) pair was verified correct — by unit
  assertions AND by adversarial refuters — was defeated by two individually-legal PATCHes:
  `COMPLETED → IN_PROGRESS` (a documented allowance) then `IN_PROGRESS → SCHEDULED` (never
  denied) re-scheduled a completed run, the exact state the matrix's contract forbids.
- **Root cause:** the matrix is EDGE-wise, and so was every oracle pointed at it. Verifying each
  edge in isolation is structurally incapable of finding a composite path; no amount of care
  inside the matrix would have caught it.
- **Lesson:** **When the artefact under test is a state machine, the oracle must walk PATHS, not
  edges.** Ask which multi-step sequences compose into a forbidden state, and guard on durable
  evidence outside the transition (here `completedAt`, which the endpoint only ever sets) rather
  than on the current status.
- **Guard:** `REG-B72 (T22)` walks the two-step path and pins that a never-completed run still
  schedules normally; disabling the guard turns it red.

### L-028 · 2026-09-01 · tooling

- **Symptom:** a grouped dependency bump advertised a security update for a file-upload library. The
  PR title, changelog and lockfile diff all showed the new version — and every upload path kept
  running the old one, advisories intact.
- **Root cause:** a framework package declared that library at an **exact** version, so the hoisted
  copy stayed pinned there; the bump installed the new version only nested under one workspace,
  which nothing imports from. A version appearing in the lockfile says it was installed, never that
  it is what resolves at a call site.
- **Lesson:** **A dependency bump is proven by what RESOLVES at the call sites, not by the lockfile
  diff — for any security bump, check whether a parent's exact pin holds the hoisted copy, or the
  merge closes the ticket without closing the hole.**
- **Guard:** none yet — inspect the hoisted entry (and any parent's exact pin) before believing a
  security bump. The check that settles it is the **resolution**, which holds whatever the install
  state is:
  `node -e "console.log(require.resolve('<lib>',{paths:[require('path').dirname(require.resolve('<parent>/package.json'))]}))"`.
  ⚠️ A version string read out of `node_modules` is **not** independent confirmation: a tree that
  predates the bump's install reads the old version for the trivial reason that nothing installed
  the new one. Both this entry's author and its first reader made exactly that substitution within
  hours of filing it — **having written a rule makes you quicker, not slower, to accept a reading
  that confirms it.** Note the fix for this class is a root `overrides` pin, which [[L-012]]
  otherwise forbids: `overrides` is the only mechanism that beats a parent's exact pin on a
  **runtime** transitive, so state the exception in the PR or the next reader reverts it as a
  violation.

## Archived 2026-09-05 — cap discipline on the wave E rebase (post-#618)

> Moved verbatim to hold BOTH caps when wave E (`fix/imp-wave-e-structure`) rebased onto
> master `8f136b9a`: master stood at 39 entries / 38,945 B and wave E contributes two, which
> broke the 40-entry cap and left ~223 B of headroom. Two rather than the one strictly
> required, per [[L-039]]: a cap reached with ~0 margin is a tripwire for the next branch.
> Both are the OLDEST entries whose guard has landed, and neither is cited by any `[[L-0xx]]`.

### L-016 · 2026-08-29 · deploy · #475

- **Symptom:** (caught pre-merge) four endpoints would have 403'd for every tenant on deploy day.
- **Root cause:** a server-side `@RequireAddon` gate keyed on an addon that no shipped UI or SKU
  activation could grant.
- **Lesson:** **An entitlement gate with no way to GRANT it is a self-inflicted outage — for
  every new gate: which UI grants it, does activation write THAT key, what happens to existing
  users on deploy day?**
- **Guard:** gate checklist in feature-plan P4; legacy-key → SKU bridge.

### L-024 · 2026-09-01 · security

- **Symptom:** the obvious plan — restrict the one Maps key to the Android app — would have taken
  down server geocoding, address autocomplete and every browser map at once.
- **Root cause:** one key served three call origins (Android app, Railway server, browser), and a
  cloud API key accepts exactly **one** application-restriction type. The key had to stay
  unrestricted because the API deliberately re-serves it to browsers at runtime.
- **Lesson:** **One credential per call origin. Before restricting any shared key, enumerate who
  calls it and from where — a key with both a server and a browser origin can carry no application
  restriction at all until the callers are split.**
- **Guard:** three-key model recorded in memory `project_maps_key_architecture_2026-09-01`;
  `docs/plans/maps-key-split-note.md` is STALE and must not be followed verbatim.

## Archived 2026-09-05 — headroom for L-071 (fix/e2e-spec-locators-and-seed-target)

The register sat at 40 of 40 entries after L-071 landed. Of the entries still active, L-030 is
the oldest (by introducing commit, `7dcf390c`, 2026-09-01T14:29:49 — ahead of every other
domain/process/tooling entry still in `LESSONS.md`, most of which carry "Guard: none —
judgment") whose guard is a real, landed, automated check rather than a procedure or a memory
note: `REG-B64 (T7)` and mutation probe 3 live in `apps/api/src/orders/orders.lifecycle-
conservation.spec.ts` (confirmed present in the tree) and run on every `npm run test`/CI pass —
not a checklist, doc pointer, or "Guard: none". It also sits beside the already-archived L-029
(same guard file, the complementary conservation invariant for the same #588 batch), so this
keeps the two together. One entry archived, per [[L-039]]: land with real headroom, not at the
cap.

### L-030 · 2026-09-01 · domain · #588

- **Symptom:** the fix for the above introduced a NEW conservation bug. A DRAFT cancel correctly
  credited no stock (a draft never decremented) but still marked its line items CANCELLED, and
  `reopenOrder` re-decremented every marked line — so a draft's cancel→reopen round trip
  understated stock by the full order quantity.
- **Root cause:** the marker recording "this cancel gave stock back" was written unconditionally
  while the give-back itself was conditional. Two halves of one decision, written as two
  independent statements that happened to agree in the common case.
- **Lesson:** **When one write is the RECORD of another write having happened, bind both to a
  single named condition — not to two conditions that agree today.** A reader (and a reviewer) can
  check one boolean; they cannot check that two predicates are equivalent in every state.
- **Guard:** `REG-B64 (T7)` asserts a DRAFT cancel neither credits stock nor marks its lines;
  mutation probe 3 (make the mark unconditional) turns it red.

## Archived 2026-09-05 — cap discipline on the imp-02b rebase (post-#622)

> Moved verbatim to hold the 40-entry cap when `feat/imp-02b-cron-leader-lock` rebased onto
> master `b1e3bed0` (#622 e2e spec locators + seed target): master's register was already FULL
> at 40 entries and 2b contributes one (**L-075**), so the union is 41. **TWO** entries leave
> rather than one, per [[L-039]] — land with real headroom, not at the cap — because the
> previous landing left only 386 B of it.
>
> **L-013** is the OLDEST active entry by two weeks, is cited by no `[[L-0xx]]` and appears
> nowhere in `.claude/`, `docs/`, `CLAUDE.md`, `apps/` or `packages/` outside its own
> heading, and both halves of its rule now have a landed home: the registry-flake half is
> mechanised by `scripts/ci-audit-critical.mjs` (the advisory gate warns-and-skips on registry
> unavailability rather than failing — recorded in `CLAUDE.md`), and the 0-step-red half is
> recorded in memory `project_killed_sessions_recovery_2026-08-30`.
>
> **L-040** is the next-oldest entry that NO file cites — `git grep -n "L-040"` over the whole
> tree returns only its own heading — and the artifact it was written about is gone: the
> hand-maintained HTML mirror was replaced by the in-repo `.claude/campaign/bugs/B###.md`
> records (#597, 212 files), which `scripts/campaign/bugs.mjs sync` derives from the machine
> ledger and which `npm run verify` checks through `bugs self-test` + `campaign-check.mjs`.
> Its family rule survives in the active register: L-040 named [[L-034]] (a generated artifact
> is evidence only when you can name the tool and the run that produced it), which stays.
>
> Every entry older than L-040 that is NOT archived here is cited somewhere and therefore stays:
> L-004 (imp-08 flip-reconcile brief), L-010 and L-038 (the imp-01 pipeline build-plan and
> discovery), L-011 (13 references), L-027 (5).

### L-013 · 2026-08-17 · tooling

- **Symptom:** three of four CI jobs red on a dependency error the change never introduced.
- **Root cause:** the failure was at the _install_ step (registry flake), not the job's own
  command; separately, 0-step ~3 s "failures" while private are Actions billing, not the suite.
- **Lesson:** **Read which step failed before hunting a code fix — an install-step or 0-step red
  proves nothing about the change; rerun first.**
- **Guard:** none — judgment.

### L-040 · 2026-09-01 · process

- **Symptom:** three ledgers for one campaign, three answers — machine ledger 61 rows shipped,
  hand-maintained HTML register 7 of those still open (one a Critical), prose summary 48.
- **Root cause:** only the machine ledger is written by tooling and read by a gate. The mirror is
  updated by hand at batch close-out — one batch did it, the next did not, and nothing compares
  the two.
- **Lesson:** **A status mirror that no gate checks is not a second source, it is a slower copy —
  derive every count from the machine ledger instead of quoting a summary.** The drift has a
  direction: it runs toward MORE open work, and nobody audits a number saying there is more left
  to do, so the error survives every review.
- **Guard:** none — `campaign-check` reads the ledger, the mirror has no equivalent. Count from
  `.claude/campaign/status/*.jsonl` (last state per row id) before repeating any figure. Same
  family as [[L-034]].

## Archived 2026-09-05 — headroom for L-076 (fix/e2e-recurring-toast-locator)

The register sat at 40 of 40 active entries; adding L-076 (testing, the toast/aria-live
strict-mode fix) would have pushed it to 41. Of the entries still active, L-037 is the oldest
whose guard is a real, landed, automated check rather than a procedure or a memory note: every
2026-08-* entry and every 2026-09-01 entry with a lower id (`L-025`, `L-026`, `L-027`, `L-035`)
carries "Guard: none" or "none — judgment". L-037's `REG-B55 (T21)` is a landed regression test
(F11 close-out, confirmed present in the tree) that runs on every `npm run test`/CI pass — not a
checklist, doc pointer, or "Guard: none". One entry archived, per [[L-039]]: land with real
headroom on the byte cap, not at it.

### L-037 · 2026-09-01 · domain · #TBD

- **Symptom:** the fix for a reopen that wrongly credited stock still left the reopen billing the
  delivery it had just undone — `OrderItem.deliveredQty` survived the reversal, and the
  delivered-basis invoice reconcile bills exactly that field.
- **Root cause:** the reversal was corrected for the field the bug report named and no other. The
  forward path wrote `deliveredQty` unconditionally (whether or not money changed hands) while the
  reversal reset only `status`.
- **Lesson:** **A reversal must enumerate every field the forward operation wrote, not just the
  one the bug report named** — and state, per write, whether it is undone by REVERSAL or covered
  by REFUSAL (blocking the operation while that state stands). Those are different strategies and
  the mix must be deliberate. ⚠️ Note the coupling: the new refusal guard is what made the
  reversal gap REACHABLE, so a fix can open the path to a latent bug.
- **Guard:** `REG-B55 (T21)`; the write-by-write enumeration is recorded in F11's fix card so the
  next batch on this path starts from it rather than rebuilding it.

## Archived 2026-09-05 — headroom for L-077/L-078 (fix/imp-closeout-review)

This branch planned a two-entry block — **L-037** and **L-039** — chosen oldest-first among
entries whose guard is a landed automated check rather than a procedure, and which nothing
outside a frozen `.claude/pipeline/` run record still cites. Merging master `d12203a3`
(#624, #625) showed L-037 already archived directly above, by #625, on exactly that reasoning,
so only **L-039** (tooling, 2026-09-01 — `validate-lessons` now prints `binding:` and the
remaining headroom on every run, which is the whole of what the entry asks a reader to
remember) moves here. Program entries (`imp-*`/wave) and L-074 were excluded by rule. Ids stay
retired: the `[[L-039]]` references already in this file still resolve. The register lands at
40 of 40 entries and 38.8 of 40.0 KB — at the entry cap, so the next branch to append must
archive first ([[L-039]]'s own rule about landing with headroom).

### L-039 · 2026-09-01 · tooling

- **Symptom:** a green PR went red after a routine rebase, on a check unrelated to its contents —
  and its author could not fix it: the failing number is a policy threshold only the owner may set.
- **Root cause:** the gate shipped while the repo sat **71 bytes** under the cap it enforces.
  Correct gate, zero margin — so the next branch to append to the capped file inherits a failure it
  did not cause, and appending is exactly what the rules REQUIRE after a fix.
- **Lesson:** **Land a gate only with headroom, and only when its threshold is a number you are
  authorized to set.** At zero margin a gate is a tripwire for the next unrelated PR, not a guard;
  if the threshold is an owner's call, land the ruling with it or the gate blocks the project on a
  decision nobody scheduled.
- **Guard:** `validate-lessons` prints `binding:` and the remaining headroom every run — treat
  `~0 more` as unlanded work. Second-order cost: the run died at the gate, so everything its
  success path owned went undone and the repo was left **public** — a private flip that lives
  after a green CI is not a `finally`.

## Archived 2026-09-06 — headroom for L-079 (#627 bookkeeping follow-up)

Landing L-079 (tooling — a cold ts-jest worker's first-test init trips the api workspace's
unset 5 s Jest default) at 40 of 40 active entries required archiving first. **L-011** was the
oldest tooling entry whose guard is now a landed automated check rather than judgment: stale
Prisma clients after a schema pull are caught by CI's `check-types`/build step and the
project's later `postinstall` generate step, not by memory alone. L-010 ("Turbo lies both
ways") was kept — it is still cited from project memory.

### L-011 · 2026-08-25 · tooling

- **Symptom:** phantom `X does not exist in type` errors on correct code; pre-push blocked.
- **Root cause:** the generated Prisma client was stale after pulling a schema change — and
  `npx prisma generate` writes to the **shared root** `node_modules`, so parallel worktrees
  clobber each other's client.
- **Lesson:** **Regenerate the Prisma client after any pull/checkout/rebase across a schema
  change, and expect all worktrees to share one generated client.**
- **Guard:** none — judgment.

## Archived 2026-09-06 — headroom for L-081 (F09 P8 bookkeeping follow-up)

Landing L-081 (domain — gate a money write inside the primitive that performs it, never at one
call site's query) at 40 of 40 active entries required archiving first. **L-045** was the oldest
domain entry whose guard names landed automated regression tests (REG-B129/REG-B211 in the F11
suite) rather than judgment/none/runbook.

### L-045 · 2026-09-02 · domain · #TBD

- **Symptom:** every cancelled run, and every run completed with a skipped stop, left its
  undelivered orders pinned to a stale `routeRunStopId` — invisible to the dispatch sweep and the
  trip builder (both require the pointer null), while the buyer card kept showing a driver and
  "you're next" for a called-off run.
- **Root cause:** the pointer was set by one path (dispatch) and every re-entry reader keyed on it
  being null, but neither terminal transition ever cleared it. The invariant had a writer and its
  readers, and no releaser — same shape as [[L-029]]'s teardown paths.
- **Lesson:** **A pointer that gates re-entry must be released by every transition that makes the
  pointed-at thing terminal, inside that transition's own transaction — and the release predicate
  must be the durable marker the forward path writes (here `stop.status = COMPLETED`), never the
  existence of a side row a payment-only path skips.** When the release makes a new state pair
  reachable (a SKIPPED stop on a COMPLETED run), ship the refusal for it in the same PR ([[L-030]]).
- **Guard:** `REG-B129 (T5 path: cancel → un-cancel → re-dispatch)`, `REG-B211 (T12 path:
complete-with-skipped → reopen refused)`; mutation probes in the F11 PR body.

## Archived 2026-09-06 — headroom for L-084 (F18 bookkeeping follow-up, #643)

Landing L-084 (process — a fix that first arms/consumes/clears a persisted state field must grep
every writer and reader of that field into the build radius before the plan is cut) at 40 of 40
active entries (40,591 B) required archiving first — adding the new entry without archiving would
have pushed the file past the 40,960-byte cap. Both entries below have zero live citations
anywhere in the tree outside `.claude/pipeline/` frozen run records (checked via `git grep`,
excluding `.claude/lessons/*.md` and `.claude/pipeline/**`) and are guarded by a landed, automated
mechanical check rather than a procedure, a runbook pointer, or "Guard: none — judgment": **L-056**
(`scripts/ci-audit-critical.mjs` + its contract spec) and **L-064** (`apps/web/csp.mjs` +
`apps/web/lib/csp.test.ts`'s prod-identity pin). Both are dated 2026-09-04; L-056 was minted first
(lower id). Note the task brief for this follow-up named the new entry L-083, but master already
carried an unrelated L-083 (`campaign-check freshness`, landed earlier the same day) and
`_meta.json.nextId` was already `84` before this session started — the new entry is filed as the
actually-free L-084 instead.

### L-056 · 2026-09-04 · tooling · #609

- **Symptom:** the `Fail on critical production advisories` CI step (`npm audit --omit=dev
--audit-level=critical`) blew its 20-minute `timeout-minutes` twice in one day, 8 minutes
  apart; the non-blocking high-severity step hit the same failure masked by `|| true`.
- **Root cause:** npm's registry started returning 500 on the quick-audit endpoint ("This
  endpoint is being retired. Use the bulk advisory endpoint instead."), and npm's own client
  retries internally for ~12 minutes before giving up — the gate had no way to tell an upstream
  outage apart from a real finding.
- **Lesson:** a CI gate that depends on a third-party service must distinguish a finding from an
  outage: fail on findings, warn-and-skip on unavailability with a bounded retry — otherwise an
  upstream deprecation blocks every merge.
- **Guard:** `scripts/ci-audit-critical.mjs` (bounded 3-attempt retry, registry/transport-error
  detection, `::warning::…SKIPPED` + exit 0 on outage, fail-closed otherwise); contract spec
  `apps/api/src/common/ci-audit-script.spec.ts`.

### L-064 · 2026-09-04 · deploy · imp-04

- **Symptom:** the local E2E lane's browser login against the Docker-built web image was
  CSP-blocked with no HTTP response at all (`POST http://localhost:3000/api/v1/auth/login`
  from `http://localhost:3001`, `status -1`); the login page's no-response fallback rendered
  it as "Invalid username or password" even though API, CORS, seed, and throttle were all fine.
- **Root cause:** `next.config.mjs`'s CSP gated the `connect-src` localhost relaxation on
  `isDev = NODE_ENV !== "production"`, which is always `false` in a **built** image — `next
build` forces production — so that branch was dead in every Docker image, not just prod.
- **Lesson:** **never gate a build-time artifact (a CSP header, a routes manifest) on
  `NODE_ENV` — every built image reports `production` regardless of its actual deployment
  target. Derive the decision from the build input it must actually match instead** (here,
  whether the baked `NEXT_PUBLIC_API_URL` itself is `http:`), and pin the production output
  byte-identical in a spec so the fix can't silently change what ships.
- **Guard:** `apps/web/csp.mjs` (`apiConnectSources`) + `apps/web/lib/csp.test.ts` (prod-identity
  case pins the exact production `Content-Security-Policy` string).

## Archived 2026-09-06 — headroom for L-083 (campaign-check freshness)

Landing L-083 (tooling — campaign-check must refuse a stale run artifact by name, with the regen
command, before scanning a single token) at 40 of 40 active entries required archiving first.
Both entries below archived 2026-09-06 for headroom (L-083 added; register at its byte cap) —
guard automated: **L-065** (tooling) is the oldest active entry whose Guard names a landed
automated spec (`no-runtime-workspace-imports.spec.ts`) rather than judgment/none/runbook; the
next-oldest by that rule, L-072, stays active because `CLAUDE.md`'s Conventions cite it inline by
id, so **L-046** (domain), the following qualifying entry, is archived instead.

### L-065 · 2026-09-03 · tooling · PR-4 `imp-01`

- **Symptom:** the review counted "four copies", the first plan promised a source-direct package
  "exactly like `@routeflow/types`", and the repo's own comments already said that shape crashes
  `node dist/main.js`.
- **Lesson:** a workspace package the API imports at runtime must ship compiled JS — `nest build`
  emits `require()` verbatim; source-direct packages are a client-only convenience. Build it on
  `postinstall` so every `npm ci` (CI, Docker, dev) produces `dist` before anything typechecks.
- **Guard:** `no-runtime-workspace-imports.spec.ts` (PR-1's engine already seeded the idea; this PR
  makes it assert every `@routeflow/*` the API imports has a built `main`).

### L-046 · 2026-09-04 · domain · F13

- **Symptom:** a MONTHLY recurring invoice never advanced; a standing order billed list price; a failed cycle was silently skipped; a failed cycle's unconditional rollback could hand the schedule back for a cycle another run had already billed.
- **Root cause:** a month-advance compared against a mutated date; a second writer priced lines outside the one buyer resolver; the cron advanced the schedule before it knew the outcome and never recorded it; the restore after failure was not conditioned on the claim that made it.
- **Lesson:** **Every path that materialises an order or invoice from a saved shape is a pricing writer and a schedule writer: price through the shared resolver, record the outcome on the row you advanced, and undo a claim only by compare-and-set on the value the claim wrote — a miss means someone newer owns the row, so write nothing.**
- **Guard:** REG-B48 T9–T16 through the real resolver; REG-B46 T1–T7b; REG-B106 T17/T17b/T17c/T18/T19 ([[L-030]]: a write and its record share one condition; [[L-045]]: release on the forward-path marker).

## Archived 2026-09-07 — headroom for L-086 (fix/e2e-29-oracles, #647)

### L-058 · 2026-09-04 · testing · REG-E2EGUARD-403

- **Symptom:** the deploy-triggered E2E job reported success for days with every test step
  skipped.
- **Root cause:** the freshness guard's `latest=$(gh api … --jq '.[0].sha' 2>/dev/null || true)`
  treated a 403 error body as the newest sha — non-empty, so the emptiness check never fired — and
  the run token never had `deployments:read` (it worked only while the repo was public).
- **Lesson:** **A guard that skips work must decide on the command's exit status and the payload's
  shape, never on string emptiness, and must fail OPEN; declare every permission a job's API call
  needs at job level.** A job whose steps are all skipped is not a passing run ([[L-041]]).
- **Guard:** `ci-freshness-guard-script.spec.ts` T1 executes the workflow's own step under a fake
  `gh`.

## Archived 2026-09-07 — headroom for L-087 (docs/650-f23-bookkeeping, #650 follow-up)

### L-075 · 2026-09-04 · deploy · PR-2b `imp-02b-cron-leader-lock`

- **Symptom:** a leader lock held for a whole cron tick sits on a SOCKET-IDLE connection for
  minutes — the tick's own work runs on a different pool.
- **Root cause:** an advisory lock lives with the SESSION, and an idle TCP session can be reaped
  anywhere on the path (NAT, LB, platform network). The reap ends the session, Postgres releases
  the lock, and a rival replica wins an election for a job still running.
- **Lesson:** **any connection pinned for a long-held lock needs TCP keepalive, and a lock whose
  loss allows a duplicate money run must be sized and monitored as a SESSION, not a statement** —
  pool `max` covers its family's concurrent HOLDERS, not its call rate.
- **Guard:** `db-locks.spec.ts` (p) pins `keepAlive: true` / `keepAliveInitialDelayMillis: 30_000`
  on both lock pools, and their per-family `max`.

## Archived 2026-09-07 — headroom for L-088 (docs/652-f12-bookkeeping, #652 follow-up)

### L-079 · 2026-09-06 · tooling · #627 `chore/ci-private-minutes`

- **Symptom:** three unrelated api specs refused pre-push verifies on 2026-09-05/06 with
  "Exceeded timeout of 5000 ms" (upload-routes.security, visibility-watchdog-script,
  import-customer-cap) — each green standalone (import-customer-cap: 4/4 in 49 s cold, 6.7 s
  warm); two Run B pushes and one CI-branch push lost ~35 min.
- **Root cause:** Jest's default `testTimeout` of 5 s was never set for the api workspace; a cold
  ts-jest worker charges module/Nest-testing-module init to the first test, and beside a parallel
  verify, an engine run, or a Docker build that first test exceeds 5 s. Per-spec budgets fixed one
  site at a time (whack-a-mole).
- **Lesson:** **a flake class needs a class-level fix — set the per-workspace Jest `testTimeout`
  (≥ 30 s; the `.db.spec` lane already ran at 30 s) instead of hardening specs one by one; keep
  explicit larger budgets only where a test legitimately does long I/O (multipart round-trips
  60 s).**
- **Guard:** `apps/api/package.json` jest `testTimeout: 30000` (#627, master `0ee2672e`);
  watchdog spec's "rejects promptly" bound 15 s; `upload-routes.security.spec.ts` 60 s.
  Regression signal: any "Exceeded timeout of 5000 ms" in an api spec again means the config was
  dropped.

## Archived 2026-09-07 — headroom for L-089 (docs/656-f16-bookkeeping, #656 follow-up)

### L-080 · 2026-09-06 · process · registry-guards

- **Symptom:** three PRs (#612/#617/#618) landed bug-ledger rows while the per-bug records still
  said `queued`; every other worktree's Stop-hook Gate 4 then rewrote nine records on its next turn,
  and a triage id filed without `--batch` (B213) could not be moved into a batch under its own id.
- **Root cause:** the record front matter is a mirror DERIVED from the ledger by `sync`, yet nothing
  refused a push whose ledger edit skipped `sync`; and `move` only knew how to re-home an existing
  shard row, so an id with no row had to be re-filed under a new number.
- **Lesson:** **a committed derived file needs a read-only `--check` of its own derivation that the
  pre-push gate runs on the real tree; a state machine that mints ids must be able to give any
  catalogued id its FIRST row, not only move an existing one.**
- **Guard:** `sync --check` (T13/T13b) and `move --tier` (T14) in `scripts/campaign/bugs.mjs`
  `self-test`, which `npm run verify` runs before every push.

## Archived 2026-09-07 — headroom for L-090 (docs/f16-hotfix-followup, #659 follow-up)

Two-entry block, chosen oldest-first among active entries whose guard names a landed automated
artifact rather than a bare procedure, and which nothing outside `.claude/pipeline/**`,
`.claude/lessons/**`, or `code-map/CHANGELOG.md` still cites (grep-confirmed against the whole
repo, not just the code map). Every candidate dated 2026-08-24 through 2026-09-06 ahead of these
two was excluded: L-004/L-010/L-025/L-026/L-027/L-035/L-038/L-041/L-050/L-051/L-060 carry no
landed automated-artifact guard (`none — judgment` or a bare manual procedure); L-047, L-055,
L-062, L-066, L-068, L-069, L-070, L-074, L-076, L-078, L-081 are each still named in
`code-map/api.md`, `code-map/web.md`, `code-map/INDEX.md`, `HANDOFF.md`,
`docs/adr/0003-bugflow-github-native-bug-tracking.md`, `tools/bugflow/docs/*`, or a live bug
record under `.claude/campaign/bugs/` — none of which are allowed citation sites for this rule;
L-063 is cited directly from `scripts/campaign-check.mjs`, `scripts/jest-campaign-reporter.cjs`
and `apps/api/src/common/campaign-check-freshness.spec.ts`; L-082 and L-083 are cited from
`code-map/INDEX.md` (L-083 additionally from `code-map/api.md` and
`.claude/skills/bug-registry/SKILL.md`). **L-084** and **L-085** (both 2026-09-06 — the register
otherwise stalls on that one day) are the two oldest survivors: every citation of either id
anywhere in the repo resolves to `code-map/CHANGELOG.md` (allowed) or another
`.claude/pipeline/**` run record (allowed). Register: 39/40 entries, 39.3/40.0 KB after this pass.

### L-084 · 2026-09-06 · process · F18

- **Symptom:** F18's engine ended with every gate green and 3/3 probes caught, yet its final pass
  found 12 live defects in files outside the build radius — platform-admin plan writers, Stripe
  subscription webhooks, the period-end cron, alias and custom-plan paths — after the engine's
  round cap had already stopped it.
- **Root cause:** the fix was the FIRST product caller to arm a dormant persisted state (the
  downgrade markers), which turned every other writer's and consumer's latent weakness into a
  live defect; the radius was seeded from the build plan's file list, so those files were never
  in scope until the final pass, and the pass's ordered reads could not feed a fix round.
- **Lesson:** **when a fix arms, first-consumes, or first-clears a persisted state field, `git
grep` every writer and reader of that field before the build plan is cut and put them in the
  radius; treat the final pass's "reads worth their cost" as a fix round's input, never as the
  run's end.**
- **Guard:** bug-pipeline S5 checklist line ("state fields this fix arms → grep writers/readers →
  radius"); knob candidate recorded in RUN-LOG 2026-09-06 (ledger evidence required before the
  engine changes).

### L-085 · 2026-09-06 · process · F08

- **Symptom:** F08's engine stalled 90 minutes inside its fix wave — one executor's `Edit` tool
  call never returned, the parallel barrier waited on it, `TaskStop` marked the run killed but its
  loop never released, and `resumeFromRunId` was refused three times; separately, an executor's
  line-number probe (`sed -i 'Nd'`) on `returns.service.ts` raced another executor editing the
  same file and deleted a different line.
- **Root cause:** a hung in-process tool call holds a workflow barrier that no stop or resume can
  clear; and a line-number probe assumes a file nobody else is editing.
- **Lesson:** **when an engine run stalls (journal silent, no processes in its worktree, an
  agent's last entry is a tool call with no result), do not wait or resume it — stop it and
  continue by a NEW lead-designed light loop from the tree as it stands (integrity check first,
  then the owed work); and an executor/probe must never mutate a shared file by line number —
  revert by checksum against a backup only.**
- **Guard:** bug-pipeline RESUME cards carry the stall recipe; the engine's probe stage forbids
  line-number mutations (knob candidate recorded in RUN-LOG 2026-09-07).

## Archived 2026-09-08 — headroom for L-093 (docs/665-distributors-bookkeeping, #665 follow-up)

Oldest active entry whose guard names a landed automated artifact rather than a bare procedure,
and which nothing outside `.claude/pipeline/**`, `.claude/lessons/**`, or `code-map/CHANGELOG.md`
still cites (grep-confirmed against the whole repo, same rule as the L-090 headroom note above).
Re-ran the full elimination fresh rather than trusting the L-090-era list, since citations
accumulate between sessions: L-004/L-010/L-025/L-026/L-027/L-034/L-035/L-038/L-041/L-050/L-051
carry no landed automated-artifact guard (`none — judgment` or a bare manual procedure — L-034's
own "force execution, assert mtime" ritual is still cited as live, general guidance in
`tools/bugflow/docs/MIGRATION.md`/`DEVELOPMENT.md` and inline in `scripts/campaign-check.mjs`/
`scripts/jest-campaign-reporter.cjs`, so it is not even a "superseded by L-083" case despite the
overlapping root cause). L-047/L-055/L-057/L-060/L-061/L-062/L-063/L-066/L-067/L-068/L-069/L-071/
L-072/L-073/L-074/L-076/L-077/L-078/L-081/L-082/L-083/L-090/L-091 are each still named — by id —
in `code-map/api.md`, `code-map/web.md`, `code-map/INDEX.md`, `CLAUDE.md`, `HANDOFF.md`,
`docs/adr/0003-bugflow-github-native-bug-tracking.md`, `tools/bugflow/docs/*`, a live
`.claude/campaign/bugs/*.md` record, or app source (`apps/api/src/prisma/*`,
`apps/api/src/invoices/*`, `apps/api/src/billing/*`, `apps/web/lib/api/*`,
`apps/web/app/**/page.tsx`, `apps/web/e2e/*.spec.ts`, `.github/workflows/db-migrations.yml`,
`scripts/campaign/bugs.mjs`, `scripts/campaign-check.mjs`, `scripts/jest-campaign-reporter.cjs`)
— none of which are allowed citation sites for this rule. **L-087** (2026-09-07) is the oldest
survivor: every citation of its id anywhere in the repo resolves to `code-map/CHANGELOG.md`
(allowed) or `.claude/lessons/**` itself. L-088/L-089 (both 2026-09-07) are the next-oldest
equally-clean survivors, left active as the closer headroom margin for a future single-entry
archive.

### L-087 · 2026-09-07 · testing · #650

- **Symptom:** a passing "leaves INTERNAL untouched" assertion in a new NO_TRANSPORT test proved
  nothing — every INTERNAL event is already NO_TRIGGER, so the `channel !== INTERNAL` exemption
  was unreachable and it passed on precedence alone (reviewer's mutation probe).
- **Root cause:** written from the design's intent (INTERNAL is exempt), not the tree's current
  state (every INTERNAL event is already NO_TRIGGER, so the exemption line never runs).
- **Lesson:** **pin the CURRENT state behaviourally — every INTERNAL cell under a no-transport
  provider reports NO_TRIGGER — so the first wired INTERNAL event turns it red; a reviewer's probe
  must judge every "untouched" claim before it counts as coverage.**
- **Guard:** the rewritten pin in `messaging-config.service.spec.ts`'s "NO_TRANSPORT — provider
  declares no transports" describe block; F23's round-2 review finding (`result.json`).

## Archived 2026-09-08 — headroom for L-094 (docs/663-auth-redesign-bookkeeping, #663 follow-up)

L-088 (2026-09-07, domain, #652) — one of the two next-oldest equally-clean survivors the L-093
headroom note reserved for "a future single-entry archive"; re-confirmed here (id cited nowhere
outside `.claude/pipeline/**`, `.claude/lessons/**`, or `code-map/CHANGELOG.md` — grep-checked
against `code-map/*.md`, `CLAUDE.md`, `docs/**`, `apps/**`, `scripts/**`, `packages/**`,
`tools/**`, `HANDOFF.md`, `README.md`). L-089 (also 2026-09-07, equally clean) stays active as
the closer headroom margin for the next single-entry archive.

### L-088 · 2026-09-07 · domain · #652

- **Symptom:** delivery windows were mapped into the request and then dropped before a cost-only
  solver on one branch, while another branch handed a clock-less solver a "hard" window with no
  start time — three bugs, one class.
- **Root cause:** a constraint verified inside individual solver branches instead of once at the
  seam every branch shares.
- **Lesson:** **enforce a cross-branch constraint at the shared seam AFTER any solver returns
  (re-time against the real clock, repair, then persist), give every solver the same clock the
  verifier uses, and pin it with a fixture where cost order and window order disagree.**
- **Guard:** `REG-B147` / `REG-B161` / `REG-B177` in `route-optimization.service.spec.ts`
  (mutation-probed: seven pins red with the window pass disabled).

## Archived 2026-09-08 — headroom for L-095 (docs/668-b246-bookkeeping, #668 follow-up)

L-089 (2026-09-07, domain, #656) — the entry the L-093/L-094 headroom notes reserved as "the
closer headroom margin for the next single-entry archive." Re-confirmed fresh (citations
accumulate between sessions): a repo-wide grep for the literal id `L-089` hits only
`.claude/lessons/**`, `.claude/pipeline/**` (a mention inside
`2026-09-07-auth-redesign/discovery.md`), and `code-map/CHANGELOG.md`/`code-map/_meta.json`'s own
history note — all allowed citation sites — with no hit in `code-map/*.md` area files, `CLAUDE.md`,
`docs/`, `apps/`, `scripts/`, `packages/`, `tools/`, `HANDOFF.md`, or `README.md`. Back to 40/40
with L-095 added.

### L-089 · 2026-09-07 · domain · #656

- **Symptom:** six different caps (999, 200, 100, 50, 500, page size 20) each silently bounded a
  total, a lookup, a match or a search — tiles understated, a receipt "not found", a statement
  that omitted old debt, a bill that could never be matched, a search that could not reach page 2.
- **Root cause:** a `take`/`limit` chosen as a rendering budget was reused as an arithmetic
  boundary.
- **Lesson:** **a total, a lookup, a match or a search is computed by the database over the whole
  (open) set, or the view is labelled partial; a cap is a rendering budget and never an
  arithmetic boundary; every paginated order carries an id tiebreaker.**
- **Guard:** REG-B12/B80/B110/B117/B144/B169 pins (revert-probed) and the `limit: 999` /
  `take: N,` sibling sweep filed as rows.

## Archived 2026-09-08 — headroom for L-096/L-097 (docs/671-f16b-bookkeeping, #671 follow-up)

The L-093/L-094/L-095 headroom notes' "guarded AND clean" reservation ran out — L-087, L-088 and
L-089 were the only three survivors it ever found, and all three are now archived. This round
needed room for TWO new entries, so before drafting either the elimination was re-run fresh
against the current register (id-by-id `grep` for the literal token, oldest first): every entry
whose guard names a landed automated artifact (a spec, hook, or CI gate) is still cited by id
somewhere outside `.claude/pipeline/**`, `.claude/lessons/**`, or `code-map/CHANGELOG.md`/
`_meta.json`'s own rolling note — confirmed for L-047/L-055/L-057/L-060/L-061/L-062/L-063/L-066/
L-069/L-070/L-071/L-073/L-076/L-078/L-081 (live in `code-map/*.md` area files, `HANDOFF.md`,
`tools/bugflow/docs/*`, a `.claude/campaign/bugs/*.md` record, or app source), so none of those
were eligible under the "guarded" branch of the compaction rule. Falling back to its "oldest, no
recurrence" branch instead: among entries with only a `none — judgment`/convention guard (never
eligible under "guarded" either way, since archiving one loses the only thing enforcing it),
**L-004** (2026-08-24, the single oldest entry in the whole register) and **L-026** (2026-09-01)
were the two oldest whose id is cited nowhere outside the same allowed set (grep-confirmed) — both
lower-cost to lose than a "guarded" entry because nothing in-repo enforces them today regardless
of whether the register keeps them, and both have since been absorbed into standing practice
(L-004's bounded-single-attempt rule now reads as a session constraint in every worktree's own
task brief; L-026's "read the file before trusting a spec's claim" is now the bug-pipeline's S2
refutation step by design). L-051 (2026-09-02, also clean) stays active as the next headroom
margin. Register lands at 40/40 entries with L-096/L-097 added.

### L-004 · 2026-08-24 · process

- **Symptom:** autonomous sessions stalled retrying merges and visibility flips.
- **Root cause:** the auto-mode permission classifier blocks `gh pr merge`, visibility flips,
  and prod-DB commands while the owner is away. It also reacts to the **session's recent shape**,
  not just the command: after a run of branch deletions it refused a read-only `git branch -r`,
  so the safe/unsafe boundary is not stable within a session.
- **Lesson:** **One clean attempt at a blocked command, then reorganize the work: open
  hook-verified PRs plus a written owner runbook — never retry or route around a block.** When a
  read-only command is refused, reach the same fact through another tool (`gh api …`), which the
  denial explicitly permits — that is redirection, not circumvention.
- **Guard:** none — judgment.

### L-026 · 2026-09-01 · process

- **Symptom:** an approved fix spec instructed editing a root manifest field "because it pins three
  of the five modules". It pinned none of them; following the instruction would have ADDED three
  pins the scope never asked for.
- **Root cause:** the spec was written from an audit summary rather than from the manifests. Two
  further claims in the same five-line item were also wrong — one module was pinned _ahead_ of the
  framework's bundled version (the fix was a downgrade, not a catch-up), and a command it presented
  as a one-liner only accepts an interactive prompt.
- **Lesson:** **A spec's factual claims about a file are a hypothesis, not evidence — read the file
  before editing it, and report the correction rather than quietly conforming or quietly diverging.**
- **Guard:** none — judgment. A spec item naming a specific file + field is a cue to open that file
  first.

## Archived 2026-09-08 — headroom for L-098 (docs/673-signin-menu-bookkeeping, #673 follow-up)

L-051 (2026-09-02, process, #603 close-out) — the entry the L-096/L-097 headroom note (#671
follow-up) reserved as "the next headroom margin." Re-confirmed fresh: a repo-wide grep for the
literal id `L-051` hits only `.claude/lessons/**`, `.claude/pipeline/**`, and
`code-map/CHANGELOG.md`/`code-map/_meta.json`'s own history note — all allowed citation sites —
with no hit in `code-map/*.md` area files, `CLAUDE.md`, `docs/`, `apps/`, `scripts/`, `packages/`,
`tools/`, `HANDOFF.md`, or `README.md`. Its guard was already `none — judgment` (a worktree-naming
convention, not an automated artifact), so archiving loses no in-repo enforcement. Back to 40/40
with L-098 added.

### L-051 · 2026-09-02 · process · #603 close-out

- **Symptom:** `git stash pop` in the main checkout applied 19 files of ANOTHER worktree's
  uncommitted batch work onto a docs-only close-out branch — and dropped that stash entry.
- **Root cause:** stashes are refs on the shared repository, not per worktree: an entry pushed in
  `.claude/worktrees/rf-F13` became `stash@{0}` for every checkout, and a bare `pop` takes the
  newest entry wherever it was made. The intended entry had silently become `stash@{1}`.
- **Lesson:** **With several worktrees, never `git stash pop` bare — `git stash list`, then pop
  by index or message, and prefix every stash message with its worktree name.** A dropped stash is
  recoverable from the commit id `pop` prints (`git stash store <sha>`), so keep that line.
- **Guard:** stash messages here carry the worktree name (`rf-F13: …`); no hook — HANDOFF and the
  fleet-state memory carry the rule.

## Archived 2026-09-08 — headroom for L-099 (docs/675-b263-bookkeeping, #675 follow-up)

No "next headroom" candidate was pre-flagged in `_meta.json.note` or the last 3 commits touching
it (#674/#672/#669 each name the candidate THEY used, not a future one), so this follow-up
applied the fallback rule fresh, oldest-first: L-010 (tooling, `none — judgment`) is cited in
`HANDOFF.md`; L-025 (testing, `none — judgment`) is cited in `apps/mobile/__tests__/scan-camera-
web-sequencing.test.ts`, `apps/mobile/lib/skip-stop.ts` and `code-map/mobile.md`; L-027 (process,
`none — judgment`) is cited in `tools/bugflow/docs/MIGRATION.md`; L-034 (tooling) is cited in
`scripts/campaign-check.mjs` and `scripts/jest-campaign-reporter.cjs`; L-035 (process,
`none — judgment`) is cited in `.claude/campaign/bugs/B34.md` — all five stay in the active
register. L-038 (2026-09-01, tooling) is the next-oldest entry: a repo-wide grep for the literal
id `L-038` hits only `.claude/lessons/**` (this file, LESSONS.md) and `.claude/pipeline/**` (four
reports) — all allowed citation sites — with no hit in `code-map/*.md` area files, `CLAUDE.md`,
`docs/`, `apps/`, `scripts/`, `packages/`, `tools/`, `HANDOFF.md`, or `README.md`. Its guard was
already `none — validate-lock passes either way` (no dedicated automated check, verified by hand,
same shape as a `none — judgment` guard), so archiving loses no in-repo enforcement. Back to
40/40 with L-099 added.

### L-038 · 2026-09-01 · tooling

- **Symptom:** a five-pin change arrived as a 592-line lockfile diff — 185 entries of
  `{"devOptional":true}` → `{"dev":true}` with zero version changes — alarming any reviewer
  reading it cold.
- **Root cause:** a bot-authored dependency PR is generated by a foreign package-manager client
  and merged as-is, so the next PR to touch the lockfile regenerates it with the repo's pinned
  `packageManager` client and normalizes all of it back. The churn is paid by an innocent later
  PR, not the one that caused it.
- **Lesson:** **Regenerate a bot-authored lockfile with the repo's pinned package-manager client
  BEFORE merging that PR — otherwise its foreign shapes ambush the next author, whose only
  alternatives are a huge diff or hand-editing a lockfile no client would produce.**
- **Guard:** none — `validate-lock` passes either way, since the shapes are equivalent. Verify a
  lockfile rebase by version-change count (`0`), never by diff size.

## Archived 2026-09-09 — headroom for L-100 (docs/numbering-group-a-bookkeeping, 678 follow-up)

No "next headroom" candidate was pre-flagged in `_meta.json.note` or the last 3 commits touching
it (#677/#674/#672 each name the candidate THEY used, not a future one), so this follow-up applied
the fallback rule fresh, oldest-first, over the CURRENT active register (L-038 having already been
archived by #677): L-010/L-025/L-027/L-034/L-035 stay active per #677's own citation proof, unchanged
since. L-050 (2026-09-02, testing, `none yet`) is cited outside allowed paths — `code-map/web.md`,
`code-map/api.md`, `apps/web/playwright.config.ts`, `docs/IMPROVEMENTS.md`,
`apps/api/scripts/e2e-seed.js`, `apps/web/e2e/LOCAL-LANE.md`, `apps/web/e2e/32-active-sessions.spec.ts`,
`apps/web/e2e/helpers/constants.ts` — stays active. L-092 (2026-09-08, testing, `#657`) is the
next-oldest weak-guard entry (`process — add to the dev-pipeline driver prompt … no in-repo guard
yet`, the same no-automated-check shape as a `none — judgment` guard): a repo-wide grep for the
literal id `L-092` hits only `.claude/lessons/LESSONS.md` and `code-map/CHANGELOG.md` — both
allowed citation sites — with no hit anywhere else. Archiving it loses no in-repo enforcement (the
lesson's own process step, adding a build-identity probe to the dev-pipeline driver prompt, was
never itself wired as a repo guard). Back to 40/40 with L-100 added.

### L-092 · 2026-09-08 · testing · #657

- **Symptom:** the marketing engine's UI-verify rounds 3–6 judged screenshots of master's build
  for two days — a stale Docker container (`routeflow_web`, built from a retired worktree) still
  held `:3001`, so every request the UI gate made hit master, never the branch under review.
- **Root cause:** the UI gate never proved WHICH build actually answered on the URL under test.
- **Lesson:** **every UI-verify pass starts with a build-identity probe on the exact URL (a
  branch-only marker string, or the commit sha the page exposes) and records the answer in the
  evidence — a judge never scores a screenshot without that line.**
- **Guard:** process — add to the dev-pipeline driver prompt (skill file outside the repo) as
  protocol step 0; no in-repo guard yet.

**Archived 2026-09-09** (bookkeeping prep, `docs/wave-2026-09-09-bookkeeping`): L-094
(2026-09-08, process, `#663`, guard `none yet`) is the clean candidate — a repo-wide grep for the
literal id `L-094` hits only `.claude/lessons/LESSONS.md`, with no hit anywhere else in the repo
(every other active entry is cited from `code-map/*.md`, `HANDOFF.md`, or `tools/bugflow/docs/**`,
outside the allowed citation sites). Archiving it loses no in-repo enforcement — its
`result.json`-checkpointing change was recorded only as a RUN-LOG candidate outside this repo,
never wired as a guard here. Back to 40/40 with L-101 added.

### L-094 · 2026-09-08 · process · #663

- **Symptom:** the auth-redesign dev-pipeline engine stopped mid fix-loop at 62 agents with no
  `result.json`, on checkpoint `102c79ce` — the next session reconstructed state via a light loop;
  two driver agents in the same run had also stalled on background waits.
- **Root cause:** the engine writes `result.json` only at the very end, so a stopped or killed run
  leaves nothing machine-readable behind.
- **Lesson:** **A long engine run checkpoints `result.json` (phase, remaining findings, gate
  state) after every phase, not only at the end, and agent prompts forbid background waits — so
  an interruption resumes from a record, not a reconstruction.**
- **Guard:** none yet — process; dev-pipeline engine change candidate recorded in
  `~/.claude/skills/dev-pipeline/references/RUN-LOG.md` under `2026-09-07-auth-redesign`.

## Archived 2026-09-09 — headroom for L-102 (docs/686-campaign-web-report-bookkeeping, #686 follow-up)

Checked every active entry oldest-first by the standing rule (repo-wide grep for the literal id,
citation outside `.claude/lessons/**`, `.claude/pipeline/**`, `code-map/CHANGELOG.md`,
`code-map/_meta.json` disqualifies). L-010/L-025/L-027/L-034/L-035/L-041/L-050/L-055/L-057/L-060/
L-061/L-062/L-063/L-066/L-067/L-068/L-069/L-070/L-071/L-072/L-073/L-074/L-076/L-077/L-078/L-081/
L-082/L-083/L-086/L-090/L-091/L-093/L-095/L-096/L-097/L-098/L-099/L-100 are all cited outside the
allowed sites (mostly `code-map/{api,web,mobile,INDEX}.md`, several from `HANDOFF.md` or
`tools/bugflow/docs/**`). L-101 (2026-09-09, domain, no PR) is the only clean entry: a repo-wide
grep for the literal id `L-101` hits only `.claude/lessons/LESSONS.md`, `.claude/lessons/_meta.json`,
and `code-map/CHANGELOG.md` — all allowed citation sites — with no hit anywhere else. It carries a
real automated guard (`apps/mobile/__tests__/session-teardown.test.ts`,
`offline-queue-identity.test.ts`), so archiving it trades away nothing enforcement-wise; the tests
themselves stay in place regardless of whether the register still narrates them. Back to 40/40
with L-102 added.

### L-101 · 2026-09-09 · domain

- **Symptom:** sign-out cleared tokens only; the offline queue, TanStack query cache, POD
  scratchpad, six other user-scoped stores, and the background GPS task all outlived the session
  and replayed under the next signed-in user.
- **Root cause:** no teardown contract — each store/task was added over time without registering
  itself with sign-out, so `useAuthStore.logout()` only ever knew about tokens.
- **Lesson:** **sign-out is a teardown CONTRACT: one `teardownUserSession()` runs BEFORE the
  token-deleting logout call, and every user-scoped store, cache, queue and background task
  registers a reset there; queued work is identity-stamped and replays only for its owner; a
  "minor" engine run that needs more than 4 fix rounds hands the remainder to a light loop.**
- **Guard:** `apps/mobile/__tests__/session-teardown.test.ts` (REG-B150/B140),
  `offline-queue-identity.test.ts` (REG-B137).

## Archived 2026-09-10 — headroom for L-103 (chore/next-15 #5b3b3c4e)

Repo-wide grep for every active id (except L-062 and L-083, both amended in place rather than
archived — see the lessons follow-up) found exactly one clean candidate under the standing rule
(cited only in `.claude/lessons/**`, `.claude/pipeline/**`, `.claude/code-map/CHANGELOG.md`, or
`.claude/code-map/_meta.json`): **L-102** (2026-09-09, tooling, guard
`apps/api/src/common/campaign-check-web-report.spec.ts`, which stays in the tree — archiving
loses no enforcement). Every other active entry is cited from a code-map area file
(`web.md`/`api.md`/`mobile.md`/`INDEX.md`), `HANDOFF.md`, `tools/bugflow/docs/**`, the bug
registry (`.claude/campaign/**`), or real source — see `local-assets/handoff/2026-09-10/
next15-bookkeeping/archive.md` for the full per-id grep evidence. Back to 40/40 with L-103 added.

### L-102 · 2026-09-09 · tooling · #686

- **Symptom:** three REG-B### pins landed in `apps/web` Jest tests and every PR's `npm run
verify` went red: `scripts/campaign-check.mjs` reported "no test titled with REG-B## found" for
  each one, even though the tests existed and passed.
- **Root cause:** the checker only ever read the api/mobile/pricing campaign reports —
  `apps/web` never ran `scripts/jest-campaign-reporter.cjs`, so no `.campaign/runs/web.json`
  existed for it to read.
- **Lesson:** **a proof-by-test-title gate must read a report from EVERY workspace that can host
  a pin; adding a pin to a workspace the gate doesn't yet cover is a tooling change first
  (reporter + checker) and a pin second.**
- **Guard:** `apps/api/src/common/campaign-check-web-report.spec.ts`.

## Archived 2026-09-11 — headroom for L-104 (fix/train4-order-idempotency-key, B215)

Register was 40/40 and 39.9/40.0 KB, so L-104 needed a slot. **L-099** (2026-09-08, domain) is the
archived entry: a repo-wide grep for the literal id finds exactly two citations outside
`.claude/lessons/**`, and both are HISTORICAL records rather than active pointers —
`.claude/code-map/CHANGELOG.md`'s dated #675 section and `.claude/code-map/mobile.md`'s
"Lessons: L-099 appended" line — so nothing reads it as a live rule. Its guards
(`apps/mobile/__tests__/edit-items-scan-price.test.ts`,
`apps/mobile/__tests__/barcode-scanner-active.test.ts`) stay in the tree, so archiving loses no
enforcement. Back to 40/40 with L-104 added.

### L-099 · 2026-09-08 · domain · #675

- **Symptom:** editing a scanned line's price on mobile tore the camera down and cost 5 taps + 2
  camera lifecycles; the list surface and the scan surface disagreed on margin-floor wording.
- **Root cause:** the screen swapped SURFACES through a mode ternary (`showPicker ? picker :
list`) instead of stacking the edit sheet over the live surface; the strip's label was a
  literal, independent of the line's margin class.
- **Lesson:** **A sheet that must return to a live surface (camera, map, scanner) MOUNTS OVER
  that surface with a pause prop (`active={!editing}`), never swaps the surface out; any
  secondary surface that repeats a classification (margin class, status) derives it from the
  same helper the primary surface uses, and a source-text pin extracts the primary's literals so
  the two cannot drift.**
- **Guard:** `apps/mobile/__tests__/edit-items-scan-price.test.ts` (REG-B263-B/C/H),
  `apps/mobile/__tests__/barcode-scanner-active.test.ts`.

## Archived 2026-09-11 — least-cited, fully guarded; making room

Six active entries archived together to clear headroom for the six new train-4 entries
(L-105–L-110): L-069, L-077, L-078, L-090, L-091, L-097. All six carry a real automated guard
that stays in the tree regardless of whether the register still narrates them (busy-batch
pre-colouring + `readClaims` pure-fn tests; `runGh`'s 60s timeout + `visibility-watchdog-script.
spec.ts`; `validate-lessons` + step 2 of `npm run verify` + CI; the m7 spec quoting the memo's
basis verbatim + deployment E2E spec 22 REG-B11; spec 37 REG-B80/B144; campaign-check's
exact-prefix rule), so archiving them loses no enforcement — least-cited, fully-guarded, per the
standing archiving rule.

### L-069 · 2026-09-04 · process · #597

- **Symptom:** claiming a batch made the dispatcher offer the batch touching the same files to a
  second agent; a copied claim grammar freed another script's leases.
- **Root cause:** the scheduler removed in-flight work from the candidate list before building the
  conflict graph, so taking a batch DELETED its edges; and a protocol restated by eye drifted on
  three details, each toward the permissive read.
- **Lesson:** **Excluding an entity from a constraint problem deletes its constraints — model
  in-progress work as an OCCUPANT that holds capacity and keeps its edges, never as a deletion. A
  protocol restated in a second file drifts toward whatever is permissive: extract the reading as a
  pure function, test it against the other side's exact payloads, and make both files say they
  change together.**
- **Guard:** busy batches pre-coloured into wave 1, `CONFLICTING` includes `in-flight`; `readClaims`
  is pure and asserted against the three comment sets that broke it; both files carry the
  paired-change warning.

### L-077 · 2026-09-05 · deploy · close-out re-check

- **Symptom:** an unattended retry loop whose header promised "total <= ~8 min" had no upper
  bound at all, and the marker it writes when it gives up landed where nobody looks.
- **Root cause:** the budget counted only the sleeps between attempts — every external `gh` call
  was unbounded, so ONE hung call outlives the whole public window; and the marker path resolved
  against the LAUNCHING directory, so a watchdog armed from a worktree hid its failure there.
- **Lesson:** **A retry loop is only as bounded as its slowest call — give every external call a
  timeout and state the budget as (sum of sleeps + sum of timeouts). And a failure marker must
  land where a reader actually looks: one fixed place, named in the runbook step that tells them
  to check it.**
- **Guard:** `runGh`'s 60s timeout + `visibility-watchdog-script.spec.ts` (reachable-delay list,
  `root=` on the start line, gated overrides); the runbook names the marker path.

### L-078 · 2026-09-05 · process · close-out re-check

- **Symptom:** `LESSONS.md` keeps merging CLEANLY into duplicate ids — L-054 four times, then
  L-058, L-061, L-067 and L-074, each renumbered after the fact.
- **Root cause:** two branches append under DIFFERENT `##` section headings, so git finds no
  textual conflict; both derived the same next id from the base they branched off, and the union
  keeps both entries with the same number.
- **Lesson:** **After EVERY rebase or merge, run `node scripts/validate-lessons.mjs` before
  appending: renumber your entries to the MERGED file's `nextId` and archive back to the cap
  first. An id belongs to whichever branch LANDS first, never to whoever wrote it first.**
- **Guard:** `validate-lessons` (DUPLICATE ID, COUNT MISMATCH, OVER CAP), step 2 of
  `npm run verify` and re-run in CI; carry this as a line in the rebase checklist.

### L-090 · 2026-09-07 · testing · #659

- **Symptom:** a server-side KPI replacing a client memo passed every unit test and failed the
  deployment E2E — the "Awaiting confirmation" tile read 0 (deployment E2E spec 22 REG-B11 red on
  master `e02851af`).
- **Root cause:** the port narrowed the memo's basis (DRAFT payments across every loaded invoice →
  DRAFT payments on the OPEN set only) while pinning the NEW, narrowed basis in its own spec — so
  the pin agreed with the port, not with the memo the port was supposed to reproduce.
- **Lesson:** **when a client-side derivation moves to the server, transcribe the client's basis
  VERBATIM into the server pin FIRST — quote the memo's filter/exclusions (or lack of them) in the
  spec's own title/comment — then port to make that pin pass. A pin written from the port's own
  code, after the port, proves the port is internally consistent, never that it reproduces what it
  replaced.**
- **Guard:** the m7 spec (`invoices.service.spec.ts`) now quotes the memo's basis verbatim in its
  title and comment; deployment E2E spec 22 REG-B11 is the standing regression signal.

### L-091 · 2026-09-07 · testing · #661

- **Symptom:** two deployed-E2E regression tests for real fixes stayed red for two deploys on
  harness defects — a `getByText` on a value the page renders twice (strict-mode violation) and
  a fixture that provisioned 25 pending orders for one customer through an API whose staff-create
  path demands an explicit merge choice (409).
- **Root cause:** the harness modelled the product from its own assumptions instead of through
  the product's real contracts — an identifier's role on the page, and the API's guard for
  repeated entities.
- **Lesson:** **assert identifiers by ROLE (`getByRole("heading", …)`) never `getByText` when a
  value can render more than once, and provision E2E fixtures THROUGH the product's own guards
  (send the explicit choice the API demands — `mergeChoice: "separate"` — rather than multiplying
  entities to dodge the guard, which pollutes the tenant).**
- **Guard:** spec 37 REG-B80/B144 as landed; the register's T2 discharge needs the run id.

### L-097 · 2026-09-08 · process · #671

- **Symptom:** B245 was discharged with proof `REG-B245` while its pin tests were titled plain
  `B245: …` — the token lived in the registry but not in the test file.
- **Root cause:** `prove`'s `--proof` regex checks the claim text only; nothing cross-checks a
  discharge token against the titles of the file it claims to pin.
- **Lesson:** **A discharge proof token must match its test titles byte-for-byte — run
  `node scripts/campaign-check.mjs`, not just `bugs.mjs sync --check`, before merging a docs
  follow-up by rule.**
- **Guard:** campaign-check's exact-prefix rule (already enforced) + this step in the follow-up
  checklist.

## Archived 2026-09-12 — least-cited, fully guarded; headroom for L-111

One active entry archived to clear headroom for L-111 (process, Plane sync, feat/plane-harness
rebase onto master): L-057. It carries a real automated guard that stays in the tree regardless
of whether the register still narrates it (`scripts/visibility-watchdog.mjs`, mandatory in
`docs/runbooks/deploy-visibility-flip.md` and the `rebuild` skill), so archiving it loses no
enforcement. Tied at one outside citation (`HANDOFF.md`) with L-073 (2026-09-04, also fully
guarded); L-057 is the older of the two by id — per the standing archiving rule (least-cited,
fully-guarded, oldest first) it is the one archived.

### L-057 · 2026-09-04 · deploy · #609

- **Symptom:** a process restart killed the agent session inside a public-repo CI window;
  the repo stayed public ~6.5 hours (07:38Z→14:18Z) before anyone noticed.
- **Root cause:** the private flip lived only in the session's own control flow — a
  `finally` in an agent that no longer existed to run it.
- **Lesson:** **an irreversible-if-forgotten safety action (flip private) must be armed by
  a process that outlives the session BEFORE the risky action (flip public) — a detached
  watchdog with a fixed deadline, never a `finally` in an agent.**
- **Guard:** `scripts/visibility-watchdog.mjs`, mandatory in
  `docs/runbooks/deploy-visibility-flip.md` and the `rebuild` skill.

## Archived 2026-09-12 — least-cited, fully guarded; headroom for L-112 and L-113

One active entry archived to clear headroom for L-112 (testing, Plane bulk sync,
feat/plane-harness-learning worktree rf-plane3): L-107. It has zero outside citations (the
uniquely least-cited active entry — every other entry has at least one reference elsewhere in
the repo) and carries a real automated guard that stays in the tree regardless of whether the
register still narrates it (Run A pins P15–P22 in `orders.service.spec` / `invoices.service.spec`),
so archiving it loses no enforcement.

### L-107 · 2026-09-11 · domain · train-4 Run A

- **Symptom:** a NOWAIT advisory lock taken Invoice-first cycled (Postgres 40P01) against
  `voidInvoice`'s own lock order; separately, folding `CONCURRENT_UPDATE` into `HANDLED_CODES`
  (to silence a duplicate toast) also silenced the delete flow's real failure toast.
- **Root cause:** two guards on the same row acquired locks in opposite orders; and a status was
  added to a shared toast-suppression set without checking every OTHER caller that fires on it.
- **Lesson:** **Take the Invoice lock LAST, after dependent-row locks release, matching
  `voidInvoice`'s own order — a NOWAIT cycle is an ordering bug, not a timing one. Never add a
  code to a shared suppression set without checking every caller it also silences.**
- **Guard:** Run A pins P15–P22 (orders.service.spec / invoices.service.spec REG pins).
  One active entry archived to clear headroom for L-112 (testing, CRM GoHighLevel handoff,
  feat/crm-gohighlevel-handoff, worktree rf-crm): L-034. Uncited by any `[[L-034]]` reference
  anywhere in the active register, and fully guarded (`turbo run test --force` + an mtime
  post-dates-the-change assertion, procedural but real and still enforceable). It is the oldest
  active entry by id among the fully-guarded, uncited candidates — `L-010`/`L-025`/`L-027`/`L-035`
  sit lower by date but each carries `Guard: none — judgment`, so they are not compaction-eligible
  under the "does the guard make the entry safe to stop reading" test; `L-041` and `L-074` are
  each cited once ([[L-041]] in L-050, [[L-074]] in L-111) and were kept for that reason.

### L-034 · 2026-09-01 · tooling · #TBD

- **Symptom:** `campaign-check` red on another batch's rows after a rebase, and a mutation probe
  that reported nothing. Both were reading an artifact no run had refreshed.
- **Root cause:** the campaign artifact is written by a jest REPORTER, so it only refreshes when
  jest actually EXECUTES. Repo-root ledger files are not hashed inputs (`globalDependencies` is
  the lockfile plus package manifests; the test task's `inputs` are `$TURBO_DEFAULT$`), so a
  rebase cannot bust the cache — turbo replays a green summary and the stale artifact survives.
  Scoped runs (`jest -t REG-B##`, one per mutation probe) narrow it to just those tests, and a
  cache-replayed "full suite" afterwards does not overwrite that.
- **Lesson:** **A generated artifact is evidence only when you can name the tool and the run that
  produced it.** Extends [[L-009]]: a cache replay does not merely fail to prove the tests ran —
  it silently PRESERVES whatever the last scoped run wrote. Same shape as regenerating a lockfile
  with the wrong npm major: the diff reads as content drift when it is tooling drift.
- **Guard:** force execution (`turbo run test --force` or direct `npx jest`), then assert the
  artifact's mtime post-dates the change, before reading any gate that consumes it. Freshness is
  verified, never inferred from a green summary.

## Archived 2026-09-12 — least-cited, fully guarded; headroom for L-114

One active entry archived to clear headroom for L-114 (tooling, plane self-test tmpdir
invariant, fix/plane-selftest-tmpdir worktree rf-plane3): L-108. Zero outside citations found
(repo-wide grep excluding `.claude/lessons/**`, `.claude/pipeline/**`, and code-map
CHANGELOG/`_meta.json`); tied at zero citations with L-109/L-110/L-111 (all 2026-09-11,
fully guarded) — L-108 is the oldest of the tied set by id, so per the standing archiving rule
(least-cited, fully-guarded, oldest first) it is the one archived. It carries a real automated
guard that stays in the tree regardless of whether the register still narrates it (the engine
gate runner's own `execFileSync` usage), so archiving it loses no enforcement.

### L-108 · 2026-09-11 · process · engine gate runner

- **Symptom:** `bash -c "cmd; echo EXIT=$?"` always printed `EXIT=0` even when `cmd` failed — a
  red gate read green.
- **Root cause:** `$?` in that string is expanded by the OUTER shell at parse time, before the
  child runs — it reads the echo's own status, never `cmd`'s.
- **Lesson:** **Never place `$?` after a semicolon in the SAME `-c` string expecting the prior
  command's status — single-quote so `$?` expands INSIDE the child, or capture each command's
  own exit code separately (`execFileSync`/spawnSync status), never a glued one-liner.**
- **Guard:** the engine gate runner uses `execFileSync` with its own status check, never a
  string-glued exit-code echo.

## Archived 2026-09-12 — least-cited, fully guarded; headroom for L-115

### L-041 · 2026-09-01 · process

- **Symptom:** 13 rows sat in `proven` — merged, deployed, post-deploy run already green — while
  every scoreboard counted them outstanding. Then the run cited as their proof turned out to have
  executed **nothing**.
- **Root cause:** two failures stacked. The proof fires off the deploy signal and lands after the
  session that merged the fix has ended, so the flip to `done` belongs to nobody. And the run
  everyone pointed at (a superseded deployment) reported conclusion **success with every real step
  `skipped`** — a green job that ran zero tests.
- **Lesson:** **When the evidence authorizing a state change arrives asynchronously, assign the
  flip — and when you read that evidence, read the STEP conclusions, never the job's.** A job is
  green when it is skipped, and a suite is green when a test is skipped; neither says your proof ran.
- **Guard:** `gh run view <id> --json jobs` — assert the specific step is `success`, not
  `skipped`; for one test, grep the log for its `✓`. Step COUNT is not execution.

## Archived 2026-09-12 — least-cited, fully guarded; headroom for L-116

One active entry archived to clear headroom for L-116 (tooling, plane self-test invariants must
never bind to shared machine-local files, fix/plane-write-ledger-local worktree rf-plane3):
L-109. Zero outside citations found (repo-wide grep excluding `.claude/lessons/**`,
`.claude/pipeline/**`, and code-map CHANGELOG/`_meta.json`); tied at zero citations with
L-110/L-111 (both 2026-09-11, fully guarded) and L-112/L-113 (2026-09-12, fully guarded) —
L-109 is the oldest of the tied set by id, so per the standing archiving rule (least-cited,
fully-guarded, oldest first) it is the one archived. Its own guard (campaign-check's freshness
gate refusing a stale report by name) is an existing mechanism unrelated to this register entry,
so archiving it loses no enforcement.

### L-109 · 2026-09-11 · process · registry-shard commits

- **Symptom:** a push after a registry-shard commit was refused by campaign-check for "stale"
  Jest freshness, though the test files were untouched and had passed minutes earlier.
- **Root cause:** a registry-shard commit (`.claude/campaign/**`) moves HEAD, which the freshness
  gate compares reports against; the pre-push hook has no docs-only bypass for this commit class.
- **Lesson:** **After a registry-shard commit, regenerate the affected workspace's Jest
  freshness report BEFORE verify/push — such a commit is not exempt just because it touched no
  test file.**
- **Guard:** campaign-check's freshness gate (already refuses a stale report by name with the
  regen command) — this is a usage note on WHEN to regenerate.

## Archived 2026-09-13 — least-cited, fully guarded; headroom for L-117

### L-110 · 2026-09-11 · tooling · workflow-tool resume

- **Symptom:** resuming a Workflow-tool run failed with `JSON Parse error: Expected '}'` — the
  stored `args` field was truncated mid-string.
- **Root cause:** stored-args serialization truncates near 4 KB; a run with long inlined
  briefs/content (not paths) lost its closing brace on write, undetected until resume.
- **Lesson:** **Keep every Workflow-tool run's stored args under 4 KB — pass paths and short
  briefs, never inlined content or transcripts, or resume fails opaquely.**
- **Guard:** the RESUME card records the args byte size at launch, so a run near the limit is
  visible before resume is relied on.

### L-111 · 2026-09-11 · process · Plane sync

- **Symptom:** Gate 5 (`.claude/hooks/stop.mjs`) ran registry→Plane sync against the LIVE
  workspace from a feature worktree (282 items, 160 dupes) — cwd was still in the worktree from
  an earlier `cd`, so its hook fired with the real `PLANE_API_KEY`.
- **Root cause:** the hook had no branch/tree gate or write cap; hooks resolve against the tree
  the cwd sits in, not the session's home tree.
- **Lesson:** **A hook writing to an external system with real credentials must be dry by
  default off the integration branch, cap writes per run — end every turn with the shell back
  home.**
- **Guard:** `plane-sync.mjs` R14 branch guard + `--max-writes` (25), tests T16/T16b;
  `dedupe-2026-09-12.mjs` cleaned dupes. Sibling [[L-074]].

## Archived 2026-09-13 — headroom for L-118 / L-119 (#710 Option-B follow-up)

One entry archived for F38's two lessons: **L-112** (2026-09-12, testing, Plane bulk sync) — the
only active entry that is both zero-cited outside the registers (repo-wide `git grep` excluding
`.claude/lessons/**`, `.claude/pipeline/**`, `.claude/handoffs/**` and code-map
CHANGELOG/`_meta.json`) and fully guarded. Note for the next session: the register is now
structurally full — L-103 and L-106 are zero-cited but carry "Guard: none yet" (ineligible),
L-113 gained a citation from `orders.service.spec.ts` when #710 landed, and every other entry is
cited at least once. The two caps disagree (40 entries × ~1.05 KB ≈ 42 KB vs a 40 KB byte cap),
which `validate-lessons.mjs` flags on every run as an owner decision. Its guard
(`plane-client.mjs` `CONTENT_KEYS` scoping + the uuid-id self-test cases) is an existing
mechanism, so archiving loses no enforcement.

### L-112 · 2026-09-12 · testing · Plane bulk sync

- **Symptom:** the first bulk registry→Plane sync from master adopted all 160 name-keyed items
  but created 0 of 72 rows and patched 0 of 160 (`skipped(forbidden)=232`), and plane-apply
  refused every op with `forbidden (tenant-uuid)` — despite the full suite (T1–T18 plus an Opus
  review and re-check) having been green.
- **Root cause:** the write-path denylist scanned every string in a request body, so Plane's own
  uuid-shaped state/label/assignee ids tripped the tenant-uuid pattern; the fake server's ids
  were short strings (`state-1`), so no test could ever see the collision — the fixture's data
  shape was less realistic than production's on exactly the axis the guard keyed on.
- **Lesson:** **A fake/fixture must reproduce the production SHAPE of every value a guard keys
  on (id formats, timestamp offsets, envelope vs bare array), and a content filter must be
  scoped to the content fields it protects — never to "every string" — because a guard tested
  only against toy shapes is a guard that fires first in production.**
- **Guard:** `scripts/campaign/plane-client.mjs` scans `CONTENT_KEYS` only; `plane-fake-server.mjs`
  `uuidIds: true` seeds + the uuid-id cases in plane-sync/plane-apply self-tests; Landmine 15
  (live shapes) in the harness build plan. Related [[L-111]] (hook/branch gate), [[L-074]]
  (fixture realism).

## Archived 2026-09-13 — headroom for L-132 (F27 B70) + byte cap

Three active entries archived to clear headroom for L-132 (F27 B70, renumbered from L-119, then
again from L-131 to avoid a second collision, during
the 2026-09-14 rebase to avoid colliding with master's own L-119) and bring the register back
under its 40 KB byte cap: L-035, L-027, L-010. All three carry `none — judgment` guards (no landed
enforcement mechanism) and zero outside citations (repo-wide grep excluding `.claude/lessons/**`,
`.claude/pipeline/**`, worktrees, and code-map CHANGELOG/`_meta.json`) — same disqualification
class the register already used for L-004/L-026 (oldest, uncited, judgment-only). L-025 was
checked and kept: it is cited from `apps/mobile/lib/skip-stop.ts`. L-055 was checked and kept: it
is heavily cited across `apps/api/src/prisma/prisma-isolation.spec.ts`, `prisma.service.ts`, and
multiple code-map CHANGELOG entries — not a candidate despite similar age.

### L-035 · 2026-09-01 · process · #TBD

- **Symptom:** B120's POD archive was designed onto a generic `AuditLog` row; review found
  `RouteRunStop.podHistory` already existed, unused, with a schema comment naming the exact entry
  shape and the words "F10 wires the write".
- **Root cause:** an earlier enablement batch pre-added the column FOR this batch, and the design
  was drawn from the register's suggested fix without grepping the schema for what was already
  provisioned.
- **Lesson:** **Before designing where something is stored, grep the schema for a column addressed
  to your batch — the schema comment IS the spec.** Enablement batches leave columns waiting; a
  field with no readers is a contract, not dead weight.
- **Guard:** none — judgment. The mismatch also showed up as a blocker (the shared test mock had
  no `auditLog` model), so "the harness fights you" is a hint you are off the intended path.

### L-027 · 2026-09-01 · process

- **Symptom:** with several sessions running in git worktrees, a repo-file gate was about to be
  satisfied by writing into a _different_ session's working tree — surfacing later as a mystery diff
  in someone else's PR.
- **Root cause:** worktrees are nested inside the main checkout, and hooks resolve their paths
  against that main checkout, not the worktree the session is working in. Whatever branch the shared
  checkout happens to be parked on is the file the gate points at.
- **Lesson:** **Never satisfy a gate by writing into whatever tree the hook happens to run from —
  defer the write to your own worktree and say plainly why. Keep the shared checkout on the
  integration branch; it is the only sane resting state for a tree that hooks resolve against.**
- **Guard:** none — judgment. A gate demanding a repo file while you work in a worktree is the cue
  to check which tree that path actually lands in.

### L-010 · 2026-08-29 · tooling

- **Symptom:** one workspace's tests "failed" under verify while the same code passed everywhere
  else.
- **Root cause:** worker exhaustion under host load — the task exited 1 with **no test report at
  all**; nothing ever ran.
- **Lesson:** **A bare non-zero task exit with no test report is environmental — re-run that
  workspace directly before debugging; CI on clean runners is the authoritative gate.**
- **Guard:** none — judgment (triage: direct `npx jest`, then filtered turbo).

### L-096 · 2026-09-08 · domain · #671

- **Symptom:** F16's design of record specified a new `InvoiceCounter` table; S2 found the
  per-tenant, per-year `NumberingSequence` + `NumberingService` already shipped (a code comment
  naming B100), so building the table would have created a second numbering store.
- **Root cause:** the design was written from the bug report, not from the schema.
- **Lesson:** **Before designing any new store/counter/registry, grep the schema folder and the
  modules for the dimension you need — an existing primitive with a gap (here, an unused `year`
  column) beats a new table every time.**
- **Guard:** the bug-pipeline S2 refutation step now asks "does the primitive already exist?"
  explicitly.

## Archived 2026-09-16 — lessons-compaction (L-168-L-171 headroom)

Eight active entries archived to clear headroom for L-168-L-171 and bring the register
comfortably under its 65,536-byte cap (was 63.9/64.0 KB, ~0 headroom). Selection rule (per
the lead, chore/lessons-compaction): among fully-guarded entries (real test/CI guard), rank
by outside citations ascending, restricted to entries dated on or before 2026-09-09 to avoid
archiving recently-minted entries whose low citation count reflects age rather than value;
only L-063/L-068/L-074/L-100 (plus L-072/L-081, excluded — 200 and 113 outside citations
respectively, clearly still load-bearing) qualified from that window, so the remaining four
slots were filled from the lowest-cited 2026-09-15 entries instead: L-152/L-153/L-157/L-158.
Citations counted via repo-wide grep (`.claude`/`apps`/`packages`/`scripts`/`docs`, excluding
`.claude/lessons/**`) plus `git log --grep` plus internal `[[L-NNN]]` sibling references.

### L-063 · 2026-09-04 · testing · imp-04

- **Symptom:** after apps/api's suite was split into two `npx jest` invocations,
  `scripts/campaign-check.mjs` reported 17 undischarged bug-registry claims that the first run
  had already proven.
- **Root cause:** apps/api's jest config wires a campaign reporter that OVERWRITES
  `.campaign/runs/api.json` on every invocation (no merge), and non-anchored substring filters
  (`auth` without a trailing slash) also ran `src/authorizations/**` in both partitions (239
  suites/3686 tests vs the true 233/3632).
- **Lesson:** **never split a jest invocation whose config wires a campaign/artifact reporter —
  run apps/api's full suite in one `npx jest --maxWorkers=2` (~270 s) before `campaign-check`; if
  partitioning is ever required, merge the reporter outputs and anchor patterns with a trailing
  slash.**
- **Guard:** `apps/api/package.json` `jest.reporters` (campaign reporter) +
  `scripts/campaign-check.mjs`; the pre-push hook runs the suite unsplit.

### L-068 · 2026-09-04 · tooling · #597

- **Symptom:** a proven ledger row silently back to `queued`; a live lock stolen, admitting three
  writers; a refused `move` destroying the authoritative row — every gate green.
- **Root cause:** an unlocked read-modify-write (stale data enters at the READ, and a
  read-back-assert re-reads the row that survived); staleness measured as AGE, so a waiter stole a
  LIVE lock and release deleted the lock PATH unconditionally; and the durable record of intent was
  written BEFORE the step that could still fail.
- **Lesson:** **Hold an exclusive lock across the READ as well as the write wherever two processes
  may touch one file — a read-back-assert can never see the write yours erased. Break a lock on
  LIVENESS (owner pid/token, ESRCH), never on age; release only the lock you own; fix break and
  release together; when two constants work in only one order, test the order. Order writes so any
  failure leaves the safest reachable state: additive write first, verify it landed, irreversible
  step last.**
- **Guard:** `withShardLock`/`withCatalogueLock` (atomic `mkdir` lockdir, `owner.json` {pid, token},
  released from an `exit` handler); `BUGS_TEST_STALL_MS` widens the race; planted failures
  (cross-shard duplicate, real `EISDIR`, corrupted record mid-loop) assert the PRE-failure state
  survives.

### L-074 · 2026-09-05 · tooling

- **Symptom:** a prod-capable seed run through `railway run --service postgres` wrote to the LOCAL
  dev database.
- **Root cause:** the script defaulted `DATABASE_URL` to a localhost URL and the postgres service
  exposes only discrete POSTGRES_*/TCP-proxy vars.
- **Lesson:** **a script that can target production never has a silent local default: resolve the
  target from the variables the runner actually injects, print the resolved host before
  connecting, and treat "nothing set" as a loud fallback.**
- **Guard:** `resolveDatabaseUrl` + its spec; the seed logs its target host.

### L-100 · 2026-09-08 · domain · #678

- **Symptom:** three numbering series minted cross-tenant on a null request tenant and raced to a
  raw 500; a rolled-back settlement re-minted the same payment number.
- **Root cause:** `forTenant()` returns the UNSCOPED client on a null tenant, so a "tenant-scoped"
  scan is only scoped when a request tenant exists; counters inside a rolled-back tx re-issue
  numbers; TEXT max+1 scans have no wall past 9999.
- **Lesson:** **Mint every document number through `NumberingService.reserveNext(type, { year,
tenantId })` with `tenantId` passed EXPLICITLY (never inferred from `forTenant()`), reserved
  STANDALONE before any transaction that can roll back, with P2002 → 409 and a bounded retry on
  serialization failure that reuses the reserved number; a green pin must never carry a `REG-`
  token (the red gate reads titles).**
- **Guard:** `apps/api/src/**/{credit-note,payment,import}-numbering.db.spec.ts` (REG-B267/B268/B269),
  `numbering.service.spec.ts`.

### L-152 · 2026-09-15 · process · #743 fix round T5 "one MRR engine" claim

- **Symptom:** T5 replaced two retired catalog-fallback estimators
  (`_catalogPriceByPlanKey`/`_monthlyPriceUsd`) with one shared `priceSubscription()`/
  `priceTenant()` path and described the change as making `MrrService` "the one MRR engine" —
  a claim about EVERY caller of money-pricing logic, verified only against the one call site
  (`getTenant()`) the task brief named.
- **Root cause:** "the one caller that was migrated" and "every caller of the retired helper" are
  different claims; a brief that names one caller can leave a sibling call site (another service,
  a script, a test fixture computing the same figure independently) still on the old path with
  nothing failing to say so — the retired helper being deleted only proves the ONE known caller
  broke, not that no other caller existed.
- **Lesson:** **Before declaring a function "the one X" or "the single source of truth" for
  anything, grep the whole tree for the OLD mechanism's name/signature, not just the call site the
  task brief already named — a deletion only proves what it broke, never what it missed.**
- **Guard:** `mrr.service.spec.ts`'s `REG-743-N1` test proves `priceTenant()` and
  `computeOverview()` sum to the same total for the same fixture (structural proof, not just "the
  old helper is gone"). Sibling [[L-119]] — same theme, an earlier money-figure seam.

### L-153 · 2026-09-15 · tooling · #743 fix round T3 child-process env leak into a prod-capable CLI

- **Symptom:** two DB-lane specs spawn a prod-capable backfill CLI via `execSync` with
  `env: {...process.env, DATABASE_URL: dbUrl}`. The CLI's own `resolveDatabaseUrl()` prioritizes
  Railway TCP-proxy vars OVER `DATABASE_URL` when set — so a parent process with a leftover
  Railway proxy export (e.g. an earlier `railway run` in the same shell) leaks into the child,
  pointing a "local-only" test's CLI at the production database.
- **Root cause:** `{...process.env, DATABASE_URL: dbUrl}` ADDS a key, it does not REMOVE any —
  scrubbing is the caller's job and neither spec did it. Overriding one variable doesn't guarantee
  which variable wins inside the child's OWN resolution precedence.
- **Lesson:** **A child process inherits variables, not a guard — when a spawned CLI has its own
  "A beats B" precedence, setting B in the child's env isn't enough. Delete every variable in the
  higher-precedence set before spawning, and test by FAKING those vars on the parent to prove the
  child still resolves correctly.**
- **Guard:** `childEnv(dbUrl)` helper in both DB specs deletes every `RAILWAY_*`/`POSTGRES_*` key
  before setting `DATABASE_URL`; each file's `REG-743-N2` test fakes Railway vars on the spec's
  own `process.env` and asserts the child still resolves to the local host.

### L-157 · 2026-09-15 · domain · #743 review round #3 (F1/F2)

- **Symptom:** an admin MRR card fell back to a client-side per-plan price estimate when the
  server rollup failed -- a free pilot showed at full list price. A reconciliation script's
  `--apply` wrote real prices to live PRODUCTION tenants with nothing between "ran the dry run"
  and "wrote to prod" -- a stale terminal was indistinguishable from a reviewed decision.
- **Root cause:** both were "best-effort" conveniences added without asking what happens when
  the safety net itself is wrong: a fallback estimate is a second, unaudited pricing engine; an
  unconfirmed bulk write on money data has no seam between intent and action.
- **Lesson:** **A money surface gets ONE engine, never a fallback estimate -- on failure, say so
  ("unavailable"), never invent a number. A bulk write on live money data needs an explicit
  confirmation naming what's about to apply (`--confirm-count <n>` matching the dry run),
  refused otherwise.**
- **Guard:** `admin/billing/page.tsx` deleted `PLAN_PRICES`, shows "MRR unavailable" on error.
  `backfill-subscription-reconciliation.mjs` requires `--confirm-count` matching the scan when
  `--apply` runs unscoped. Sibling fix same round: the write's `updateMany` re-asserts tenant
  state, closing a scan-to-write race.

### L-158 · 2026-09-15 · domain · PR-2 fix round 3 (idempotency guard: ordering + fail-closed)

- **Symptom:** two findings on one newly-built idempotency guard (returns.service.ts create()).
  (a) the replay check ran AFTER order/DELIVERED/ownership validation, so a retry whose order
  state changed for unrelated reasons since an already-successful attempt wrongly 404/400'd
  instead of returning the saved result. (b) the lock acquisition was built fail-open like the
  guard's other methods, but a failed lock has no other backstop against the race it prevents —
  fail-open there silently defeats the whole guard.
- **Root cause:** (a) validation predating the guard stayed in its original position instead of
  being re-examined against the new replay path. (b) fail-open was applied uniformly, without
  asking whether each method has an independent backstop if it fails.
- **Lesson:** **Adding a replay guard around an existing operation: (1) the replay check runs
  BEFORE any validation reading MUTABLE state the original attempt already passed; (2) fail-open
  is a per-method decision — a step with NO other backstop against the harm it prevents (a lock
  closing a race) must fail CLOSED, even when siblings safely fail open because a domain-level
  guard backstops them.**
- **Guard:** `returns-idempotency.spec.ts`'s retry-after-state-changed case;
  `idempotency.service.spec.ts` REG-IDEM-SVC-9; `returns-idempotency.db.spec.ts` (real Postgres).

## Archived 2026-09-16 — headroom for L-165-L-167/L-172-L-174 (post-#779/#781 merge)

Two more active entries archived to clear both caps after landing six new entries
(L-165/L-166/L-167 from PR #779/#781, L-172/L-173/L-174 dictated by the lead) pushed the
register to 53/52 entries, 65.8 KB. Per the lead: author-trimmed the six new entries to
<=1.1 KB each first (recovered headroom), then archived by the same rule as the morning
pass (fully-guarded, lowest outside citations, excluding L-072/L-081) — but the
date-restricted (<=2026-09-09) pool was already exhausted by the morning archive, so this
pass drew from the full active set instead: L-150 and L-161 (both cites=2, real test
guards, dated 2026-09-15). L-164 (also cites=2, guarded) was kept over L-150/L-161 — its
fail-open/undefined-vs-empty principle reads as more broadly applicable than either
archived entry's narrower mechanism.

### L-150 · 2026-09-15 · domain · B264/B265/B266 mobile scan FABs

- **Symptom:** a `BarcodeFab` mounted inside a `FormSheet`-wrapped screen rendered but scrolled away
  with the form content instead of floating fixed — the defect the floating-FAB pattern exists to
  prevent, moved one layer down.
- **Root cause:** `FormSheet`'s `children` render inside `FormSheet`'s OWN internal `ScrollView`
  (`components/FormSheet.tsx`), not under the screen's stable outer container. `position:
"absolute"` there is relative to the scrolling content box, not the viewport, so it moves with
  the scroll. Every other `BarcodeFab` consumer uses a plain `SafeAreaView` + sibling `ScrollView`,
  where this trap doesn't exist.
- **Lesson:** **A wrapper whose `children` land inside its OWN scrolling container is not a safe
  parent for an absolutely-positioned floating element — check the wrapper's own source for where
  `children` actually renders before assuming position is unaffected. Mount the floating element
  as a SIBLING of the wrapper instead (a Fragment), never inside its `children`.**
- **Guard:** `apps/mobile/__tests__/scan-affordance-siblings.test.ts` pins the FAB's mount position
  on all three screens (`fabAt > formSheetCloseAt`).

### L-161 · 2026-09-15 · tooling · T12-T15 review round F1/F2 (house-tenant script + mirror re-validation)

- **Symptom:** `bootstrap-house-tenant.mjs` called `new PrismaClient()` with no driver adapter —
  Prisma 7 throws. `TenantMirrorService#upsert` trusted a once-resolved `platform.houseTenantId`
  forever, so a config key later pointing at a deleted/reclassified tenant would write admin data
  into it.
- **Root cause:** a resolved or pattern-copied dependency was trusted without re-checking it
  against its current siblings or current row.
- **Lesson:** **A prod-targeting script must match its siblings' PrismaPg/pg.Pool client setup,
  never a bare `new PrismaClient()`. A writer resolving a special row by id must re-validate its
  identity/class on every write, not just once.**
- **Guard:** `bootstrap-house-tenant.db.spec.ts`, `tenant-mirror.service.spec.ts`.

## Archived 2026-09-16 — headroom for L-175–L-180 + next-fix headroom (72's lessons batch)

Landing six new entries (L-175 disk budget, L-176 worktree node_modules, L-177 squash-simulate
docs, L-178 demo-booking raw error message, L-179 campaign-check freshness ritual, L-180 git
worktree move npm-junction staleness) would have pushed the register to 57/52 entries. Archived
five by the fully-guarded/lowest-outside-citations rule, excluding L-072/L-081 (protected):
L-055, L-129, L-133, L-147, L-148 — each already has a durable guard landed in the codebase
(a fixed spec, a code assertion, or shipped state), and none turned up a live, currently-correct
citation outside the register itself (two — L-055, L-129 — turned up STALE citations under their
number for unrelated content; a prior id-renumbering left `prisma.service.ts` and
`backfill-check-dates.mjs`/`.spec.ts` pointing at the wrong lesson text — a pre-existing defect,
flagged separately, not fixed by this archive pass).

### L-055 · 2026-09-03 · tooling · wave D imp-05

- **Symptom:** Jest matched **zero tests** in this worktree with the documented
  `testMatch: ["<rootDir>/**/*.test.{ts,tsx}"]` — `npx jest --listTests` returned empty.
- **Root cause:** every worktree here lives under `.claude/worktrees/<name>`, so a
  rootDir-substituted glob always contains a `\.claude` segment on Windows. `jest-config`'s glob
  normalizer converts `\` → `/` EXCEPT when the backslash precedes one of `$()+.?^{}` (assumed an
  escaped glob char), so that one separator survives literally and picomatch then compiles `\.` as
  an escaped dot — matching nothing.
- **Lesson:** on Windows, never embed `<rootDir>` in a Jest glob when the path can contain a
  dot-directory; use a relative `testMatch` scoped by `roots` instead.
- **Guard:** `apps/web/jest.config.js`'s inline comment on `testMatch`; the web suite count (19
  spec files) pinned in `.claude/code-map/web.md`.

### L-129 · 2026-09-14 · tooling · #745 react skew guard

- **Symptom:** `no-react-skew-hacks.spec.ts` asserted `apps/web`'s `react`/`react-dom` deps
  equal the exact string `"^19.2.0"`. #727's routine Dependabot minor/patch bump moved them to
  `"^19.3.0"` and broke this unrelated guard on master, even though the React-18 pin hack it
  exists to catch had not returned.
- **Root cause:** the test was written to confirm one thing — the old React-18 pin never comes
  back — but asserted a much narrower thing: the exact current semver string. An equality check
  against a moving value stood in for the invariant that actually mattered.
- **Lesson:** **A regression test guarding against a stale/incompatible dependency PIN should
  assert the invariant it actually protects (the major line, or a pattern) — never the exact
  current version string. Pinning the whole string makes every routine dependency bump
  (Dependabot, a minor/patch upgrade) fail an unrelated guard, and repeated unrelated red trains
  people to stop reading CI failures.**
- **Guard:** both assertions now match `/^\^19\./` instead of `.toBe("^19.2.0")` in
  `apps/api/src/common/no-react-skew-hacks.spec.ts`.

### L-133 · 2026-09-14 · process · Phase 0 T10 deferred-gap markers

- **Symptom:** the T9-T11 lane's plan pseudocode said `UpdateTenantPlanDto`/`ActivateSubscriptionDto`
  "already use `@IsEnum(TenantPlan)`... nothing to do" for Task 10. The actual code (written by an
  earlier lane) instead used `@IsIn(SELECTABLE_TENANT_PLANS)`, which deliberately EXCLUDED
  GROWTH/SCALE with comments and dedicated specs both saying "not yet selectable — Phase 0 Task 10
  gap." Following the plan text as written would have left that gap open while marking Task 10 done.
- **Root cause:** the plan was written against an earlier snapshot of the code; a later lane (T1-T6)
  had since built a more careful interim state (a real gap, explicitly fenced off with forward
  references to the exact task that would close it) that the plan's pseudocode never anticipated.
- **Lesson:** **Before implementing a task from a written plan, grep the touched files for the
  task's own number/name in comments and spec titles ("Phase 0 Task N gap", "TODO: TaskN").** A
  prior lane often leaves an explicit, load-bearing marker naming exactly what the next task must
  close — trust that marker over the plan's stale pseudocode, and treat closing it as in-scope even
  when the plan text says "nothing to do here."
- **Guard:** `planKeyFromEnum()` now identity-maps GROWTH/SCALE, `SELECTABLE_TENANT_PLANS` includes
  them, and both DTO specs flipped from "rejects" to "accepts" (`update-tenant-plan.dto.spec.ts`,
  `activate-subscription.dto.spec.ts`).

### L-147 · 2026-09-15 · domain · WP4 print-row state

- **Symptom:** invoices-list Print used one `printingId` for every row; printing row A then
  clicking row B cleared A's spinner, both buttons racing the same flag.
- **Root cause:** a single scalar stood in for "this row's action is pending" across a list —
  wrong once two rows can act at once.
- **Lesson:** **Per-row async state in a list is keyed per row (`Set`/`Map` of ids), never one
  scalar — a scalar assumes at most one row is ever in flight.**
- **Guard:** `invoices/page.tsx` tracks `printingIds: Set<string>`; row `disabled={printingIds.has(inv.id)}`.

### L-148 · 2026-09-15 · domain · #756 F1, shared mutation observer

- **Symptom:** an invoices-list row's Print button called ONE shared `useDownloadInvoicePdf()`
  hook's `.mutate(id, { onSuccess, onError, onSettled })` per row. Printing row A then row B
  before A settled silently dropped row A's print, its error toast, and left its spinner stuck
  forever.
- **Root cause:** TanStack Query v5's `useMutation()` is a single observer per hook instance —
  concurrent `.mutate()` calls share that state, so per-call callbacks passed to an EARLIER call
  are overwritten by whichever call fires last, not accumulated.
- **Lesson:** **A list's per-row action must never share one `useMutation()` hook across
  concurrent rows via `.mutate(id, { onSuccess, ... })`. Use `mutateAsync(id)` with a LOCAL
  try/catch/finally at each call site instead — no shared callback state to overwrite.**
- **Guard:** `invoices/page.tsx` row Print now uses `mutateAsync`
  (`print-row-concurrency.test.tsx`, two rows resolving out of order). Sibling-sweep grep
  (unaudited — dozens of hits, most single-instance and safe): `grep -rn '\.mutate([a-zA-Z].*{$'
apps/web/app --include=*.tsx -A1 | grep -B1 onSuccess` — narrow to `.map()`-rendered LIST rows
  sharing one hook before assuming any hit is a real instance of this bug.

Second pass, same batch, per the lead: exactly-at-cap (52/52) would have blocked the very next
fix's lesson entry, so archived 4 more by the same rule (fully-guarded, lowest outside-citations,
excluding L-072/L-081 and anything cited by CLAUDE.md): L-118, L-120, L-121, L-128 — each has a
zero or changelog-only outside citation count (checked via repo-wide grep) and a durable
regression-test guard that stays enforcing regardless of archival.

### L-118 · 2026-09-13 · domain · F38 at-door money (B305)

- **Symptom:** the at-door amount was the pre-tax line sum; three rounds refuted each "obvious"
  server basis — `Order.total` omits discount, one draft misses a split order's siblings,
  per-line tax snapshots ignore exemption.
- **Root cause:** the client mirrored whichever column looked like the answer instead of
  reproducing what the server bills.
- **Lesson:** **A client money figure must reproduce the SERVER's billing rule from the inputs
  the server bills from — its open DRAFT invoices — never a convenient column, and every flag
  that rule applies must be projected to the client too.**
- **Guard:** REG-B305 in `run-money.test.ts` + `routes.run-stop-select.spec.ts`.

### L-120 · 2026-09-13 · domain · billing self-serve (TRIAL-1 / RO-1)

- **Symptom:** every trial tenant's "Cancel" 404'd; an expired trial showed the same button, got
  the same 404, and saw no explanation — a guard-enforced lockout with no UI.
- **Root cause:** `cancel()` keyed on a `TenantSubscription` row `register()` never writes, while
  the real lifecycle state lives on `Tenant.status`; the web rendered that status as a raw badge
  with no branch for the guard's `READ_ONLY` code.
- **Lesson:** **Key a lifecycle action on the table that owns the state; a sibling row some
  creation path never writes is optional — a missing-row 404 there hides a legitimate transition.
  Every status the API can return and every code a guard can emit needs a UI branch, or the
  lockout is invisible.**
- **Guard:** TRIAL-1 in `subscription-mutation.service.spec.ts`; RO-1 in
  `subscription.service.spec.ts` + `billing-page.test.tsx`.

### L-121 · 2026-09-13 · domain · STRIPE-CANCEL-1

- **Symptom:** a tenant on an admin-provisioned Stripe subscription clicked Cancel; Stripe kept
  invoicing; the cron made it READ_ONLY (−MRR), the next paid invoice lifted it back to ACTIVE
  (+MRR) — a monthly flap while a cancelled customer was charged.
- **Root cause:** `cancel()`/`resume()` wrote `cancelAtPeriodEnd` locally and never called Stripe;
  `onPaymentSucceeded` reinstated ANY non-ACTIVE tenant without reading the local cancellation.
- **Lesson:** **On a provider-billed tenant, write a scheduled billing transition to the provider
  FIRST and locally second — a failed provider call changes nothing, a failed local write
  self-heals off the webhook. Gate the provider call on the state that makes it meaningful (a
  cancellation actually armed, a tenant actually paying): a fix for over-charging must never be
  able to START charging. A webhook that promotes status must read the local intent it overrides —
  an executed cancellation plus a payment is an anomaly to flag, never to resurrect.**
- **Guard:** STRIPE-CANCEL-1 ×15 in `subscription-mutation.service.spec.ts` + ×4 in
  `billing.service.spec.ts`. Class of B107.

### L-128 · 2026-09-14 · domain · B408 terminal provider states

- **Symptom:** a cancel path treated ONE provider status as "already done" and every other
  terminal status as a hard failure, so those tenants got a 503 on every retry with the dead
  provider pointer never cleared — a permanent lockout, produced by the code written to remove
  one.
- **Root cause:** the fix was written against the single status its reproduction produced.
  `status === "canceled"` was a set-membership test disguised as an equality check; the
  provider's enum had a second terminal member (`incomplete_expired`) and nothing pointed at it.
- **Lesson:** **An equality check against one value of an external status enum is usually a SET
  membership test nobody has written yet. Enumerate the whole class the branch cares about, name
  it as a constant, and record in the comment which members are deliberately EXCLUDED and why —
  the exclusions are the part the next reader cannot reconstruct from the code. An unrecognised
  future member must fail CLOSED: an unknown state is not a safe state.**
- **Guard:** `STRIPE_TERMINAL_STATUSES` + `REG-B408` ×8 in
  `subscription-mutation.service.spec.ts` — one case per non-terminal status, plus one pinning
  that an unrecognised status still surfaces the error. Sibling [[L-127]].

Third pass, same batch: L-182 (self-test wall-clock regression) folded in, keeping headroom at
the lead's minimum of 3 required one more archive: L-126 (zero outside citations, durable
`REG-FINDING-1`/`REG-FINDING-4` guard in `platform-admin.service.spec.ts`).

### L-126 · 2026-09-14 · domain · W1 admin plan change

- **Symptom:** an admin plan-change branch cleared `cancelAtPeriodEnd`, revoking a cancellation
  the TENANT had asked for — no event, no audit line, and the sweep then never churned them, so a
  cancelled tenant was billed indefinitely. The SAME wave repeated it one row later: the fix for a
  different row cleared the tenant's armed downgrade on admin reactivation.
- **Root cause:** both writes were copied from a path where they ARE correct — the first from the
  tenant's own `downgrade()`, the second from the Stripe webhook's reinstatement — into a path
  where an operator acts on someone else's subscription. The code was identical; the authority
  behind it was not.
- **Lesson:** **Consent does not travel with copied code. Before lifting a write from a
  self-service or provider-driven path into an admin path, ask who is acting and on whose behalf:
  a flag the owner of a subscription may clear for themselves is not one an operator may clear for
  them. Check every WRITER of the field first — where each one is a deliberate choice by the
  owner, no third party may quietly undo it.**
- **Guard:** the admin plan change REFUSES in either direction while a cancellation is armed
  (`cancelAtPeriodEnd` added to the select it was blind to); admin reactivation leaves the
  downgrade armed and audits it instead. `REG-FINDING-1`/`REG-FINDING-4` in
  `platform-admin.service.spec.ts`. Sibling [[L-123]].

Fourth pass, same batch: register dropped below the lead's 3-entry headroom minimum (50/52)
after L-183 landed. Archived one more by the same rule: L-127 (zero outside citations, fully
closed-out with a 5-case regression guard).

### L-127 · 2026-09-14 · domain · B216 webhook disarm

- **Symptom:** paying an overdue invoice silently cancelled the tenant's OWN scheduled
  downgrade. They stayed on the plan they had asked to leave, with no event and no audit line —
  the only trace was a downgrade that never happened.
- **Root cause:** the disarm existed to stop a schedule that came due DURING a lapse from firing
  on the first sweep after reactivation. That outcome looks surprising, so it was read as wrong.
  But only the tenant ever arms those fields, so firing late was their intent arriving late, and
  the guard destroyed the intent instead of the surprise.
- **Lesson:** **Before adding a guard that suppresses a surprising outcome, decide whether the
  outcome is WRONG or merely unexpected. Deferred intent that arrives late is still intent: make
  it visible — log it, put it on the event, surface it in the UI — rather than cancelling it. A
  guard that silently deletes a choice only the user could have made is a worse defect than the
  surprise it was written to prevent.**
- **Guard:** five `REG-B216` cases in `billing.service.spec.ts` — both reinstatement paths leave
  the schedule armed and name it on `SUBSCRIPTION_RESUMED`. Sibling [[L-126]].

Fifth pass, same batch: L-184 (deploy, #777 migration/drift gap) folded in. Archived one more to
keep the register at 3 entries of headroom: L-134 (zero outside citations, a closed-out CI
testing pattern with its own standing guard and reference spec file).

### L-134 · 2026-09-14 · testing

- **Symptom:** a new `*.db.spec.ts` passed locally but CI's "Replay migrations on a fresh
  database" job failed its `beforeAll` with "No PUBLISHED PlanVersion … run `local:seed` first",
  then `afterAll` threw `Cannot read properties of undefined (reading 'id')` and Jest hung on an
  unclosed pool.
- **Root cause:** `local:seed` publishes the plan catalog (global reference data `PlanVersion`
  starts empty of); CI's replay job runs `test:db` on a freshly migrated DB with no seed at all,
  so a spec assuming seeded reference data is green locally and red in CI.
- **Lesson:** **A db spec creates every row it reads — including global reference data — in its
  own `beforeAll` (use an existing row if present, else create a minimal one and remember it),
  tears down only what it created, guards cleanup on the fixture existing, and always closes the
  pool in `afterAll` even when `beforeAll` threw.**
- **Guard:** CI's migration-replay job (fresh DB, no seed) is the standing check;
  `backfill-subscription-reconciliation.db.spec.ts` is the reference pattern. Derive any fabricated
  integer key/version from the table (`max(col) + 1`), never `Date.now()` — a timestamp overflowed
  `PlanVersion.version` (int4) only on CI's fresh DB, the one environment you cannot run locally.

Sixth pass, same batch: L-185 (domain, B440 report-field dual-consumer lesson) folded in. Archived
one more to keep the register at 3 entries of headroom: L-151 (zero outside citations, closed-out
tooling gotcha with its own pre-existing standing guard spec).

### L-151 · 2026-09-15 · tooling · #743 fix-round value-importing @routeflow/types crashed api boot

- **Symptom:** two commits value-imported (not `import type`) a constant from `@routeflow/types`.
  `tsc --noEmit`/`ts-jest` passed clean. `node dist/main.js` (real prod boot) would have crashed:
  `nest build` doesn't bundle workspace deps, and that package ships raw TS with no build step, so
  the import emits a `require("@routeflow/types")` into `dist/` that fails to parse.
- **Root cause:** a guard test for this exact mistake already existed
  (`no-runtime-workspace-imports.spec.ts`) but never ran against these commits — only the task's own
  spec files ran, not the full suite, until this session ran it in full for the first time.
- **Lesson:** **`tsc`/`ts-jest` passing is not proof a workspace-package import is safe at actual
  runtime boot — only a guard test on the real imports (or an actual boot) proves it.** Run the FULL
  suite at least once per fix round; a boot-crash guard does nothing if it never runs.
- **Guard:** `no-runtime-workspace-imports.spec.ts` (pre-existing). Fix: derive the value from
  `@prisma/client`'s real enum instead, or mirror it locally like the file's own `METER_KEYS`.

Seventh pass, same batch: L-186 (tooling, layout.tsx named re-export — candidate from the
code-map catch-up session) folded in. Archived one more to keep the register at 3 entries of
headroom: L-138 (zero outside citations, closed-out review-round lesson with its own standing
regression guard).

### L-138 · 2026-09-15 · testing · #711 review round (F1 issue-date default)

- **Symptom:** a review fix at the cited line (the create-modal's `issueDate` `useState`
  initializer) looked complete and type-checked clean, but a "reset on open" `useEffect` a few
  lines down independently recomputed the SAME default with the SAME buggy expression
  (`new Date().toISOString().slice(0, 10)`, the UTC calendar date, not the operator's local one)
  — every time the modal opened, that effect overwrote the fixed initial value with the still-wrong
  one. Caught only because the new regression test opened the modal and read the rendered input's
  actual value, rather than asserting on the initializer expression in isolation.
- **Root cause:** the same wrong default had been copy-pasted (or independently re-derived) at a
  second call site the review didn't name; fixing the cited line alone left the component's
  observable behavior unchanged, since the effect runs after mount and wins.
- **Lesson:** **A review finding that names one line of a bug is a starting point, not the full
  blast radius — grep the component/file for other call sites computing the same value the same
  way before declaring the fix done, and prove it with a test that exercises the real interaction
  (open the modal, click the button) and reads the rendered/observable state, never one that only
  asserts on the helper function in isolation.**
- **Guard:** `apps/web/app/(dashboard)/estimates/page.f1-issue-date-default.test.tsx` opens the
  create-modal and reads the actual `<input type="date">` value under a mocked local-vs-UTC date
  split (`Date.prototype` getter spies, not `process.env.TZ` reassignment — a Jest worker can cache
  its process-level timezone before a test file's own `TZ` write takes effect, so that approach
  silently no-ops; confirmed by reproducing the false-pass first). Both call sites in
  `estimates/page.tsx` now share one `defaultIssueDate()` helper.

Eighth pass, same batch: L-187 (TOCTOU slot booking) and L-188 (token transport) folded in from
the demo-booking lane. Archived two more to keep the register at 3 entries of headroom: L-123
(1 outside citation, closed-out with a real regression-test guard) and L-139 (2 outside
citations, closed-out with its own post-init assertion guard).

### L-139 · 2026-09-14 · tooling · B420 GIT_* env leak into self-test throwaway repos

- **Symptom:** a pre-push hook's `validate-code-map.stamp.self-test.mjs` renamed a live worktree's
  branch twice and stacked fixture commits on real work, mid-session (rf-mobile-lanes incident).
- **Root cause:** git sets `GIT_DIR`/`GIT_WORK_TREE` (+8 siblings) in a hook's environment; this
  self-test's `spawnSync("git", …)` calls inherited them unscrubbed, so its "isolated" scratch
  repo's `init`/`add`/`commit`/`branch -M` silently resolved against the REAL repo instead of
  `cwd`. Identical root cause to L-082's sibling incident (`bugs.mjs self-test`, 2026-09-04, fixed
  in that one file) — that lesson was never written down ("no headroom"), so a second, newer
  self-test script repeated the exact anti-pattern ten days later.
- **Lesson:** **Any script driving a THROWAWAY git repo as a fixture must scrub all ten `GIT_*`
  vars (`GIT_DIR`/`GIT_WORK_TREE`/`GIT_INDEX_FILE`/`GIT_COMMON_DIR`/`GIT_OBJECT_DIRECTORY`/
  `GIT_ALTERNATE_OBJECT_DIRECTORIES`/`GIT_QUARANTINE_PATH`/`GIT_PREFIX`/`GIT_NAMESPACE`/
  `GIT_CEILING_DIRECTORIES`) from every child process — it WILL run inside a hook eventually, and
  git always exports them there. Scrubbing alone is not proof: assert the result too — after
  `git init`, resolve `--show-toplevel` and confirm it lands inside the scratch dir before doing
  anything that could mutate a real repo.**
- **Guard:** the post-init toplevel check (throws on mismatch) + `REG-B420` (a second "victim"
  repo's branches/HEAD/config asserted byte-unchanged after a polluted-env fixture op) in
  `scripts/validate-code-map.stamp.self-test.mjs`. Sibling [[L-082]] — no shared guard between the
  two files, so a third such script would still need its own.

### L-123 · 2026-09-14 · process · W1 seam rows

- **Symptom:** an independent pre-merge review found two live defects in code three in-lane
  rounds had passed — a cancel that never reached the payment provider, and a resume that
  cleared the one flag a new guard reads.
- **Root cause:** each round fixed what it was handed. Round 1 added an idempotence
  short-circuit; a later round added a provider call BELOW it; a third gave that call a
  three-condition gate and left the local write on one. Every diff was correct read alone.
- **Lesson:** **When a function is edited by more than one review round, the seam between the
  rounds is where the defect lives: a guard added early can end up ahead of a call added late,
  and a gate tightened on one branch can leave its sibling ungated. Touching a function an
  earlier round changed means re-reading it whole — an in-lane reviewer holding one diff cannot
  see this, which is what the independent pre-merge pass is for.**
- **Guard:** the W1 rows (`STRIPE-CANCEL-2`, `STRIPE-RESUME-1`) plus the rewritten spec that
  asserted the defect. Sibling [[L-119]].

## Archived 2026-09-17 — headroom for L-189 (B466 bookkeeping follow-up, #834)

### L-146 · 2026-09-14 · domain · B221 driver return-list scoping

- **Symptom:** `GET /returns` is `@Roles(OPERATOR, DRIVER, CUSTOMER)` on the controller, but
  `ReturnsService.findAllForUser` had a scoping branch for CUSTOMER only — a DRIVER fell through
  to the unscoped, tenant-wide `findAll`, seeing every return in the tenant rather than just
  ones on orders assigned to their own route runs.
- **Root cause:** the role was added to the endpoint's authorization list (so a driver COULD
  call it at all) without a matching branch in the service's OWN scoping logic — `@Roles` and
  tenant-scoping (`forTenant()`) both silently read as "this is handled," but neither actually
  restricts results to the CALLER's own data once past the tenant boundary.
- **Lesson:** **`@Roles(...)` is authorization (can this role call the endpoint at all), never
  scoping (which rows can this specific caller see). Adding a role to an endpoint's allow-list
  is only half the change — grep the SERVICE method's own list-scoping for a branch per role
  actually granted access, and add one for any that's missing, or the new role inherits
  whichever existing branch's fallthrough happens to run (often the most-privileged one).**
- **Guard:** `ReturnsService.findAllForUser`'s DRIVER branch (resolves the caller's `Driver` row,
  scopes via `where.order = {routeRun: {driverId}}`); `returns.security.spec.ts`'s B221 suite.
  Sibling pattern already fixed once in `credit-notes.service.ts` (DRIVER denied outright there,
  a different but equally deliberate choice — the point is BOTH required an explicit branch).

## Archived 2026-09-17 — headroom for L-190 (feature grants v2 bookkeeping follow-up, #825/#837/#838)

### L-144 · 2026-09-14 · domain · PR #748 review — a fallback key for an unresolved identity is a cross-user leak

- **Symptom:** the same staged-edit keyspace [[L-145]] fixed can still deliver operator A's edit
  to operator B on a shared tablet: `editItemsSnapshotKey` falls back to an `anon` bucket when
  `useAuthStore`'s `user?.id` reads undefined — reachable on a cold open or deep link, before
  `initialize()` resolves the stored user — and teardown swept only the resolved user's own
  prefix, never `anon`.
  - **Root cause:** "no user id yet" was treated as one more value to derive a key from (a
    `?? "anon"` fallback), not as a distinct state that must refuse the write entirely. A fallback
    bucket is by construction shared by every caller who ever hits the same unresolved state — the
    cross-user leak is what a shared default key always is, discovered late because sign-in
    normally resolves fast enough that the window is rarely hit.
- **Lesson:** **An unresolved identity is not "no identity" — it is "don't know yet," and a
  fallback default for it silently becomes a SHARED bucket every not-yet-authenticated caller
  writes into. Never derive a user-scoped storage key with a `?? someDefault`; gate the write
  itself on the id being resolved, and skip it (not write-then-hope-to-sweep-later) when it
  isn't. A teardown sweep of the fallback bucket is legitimate belt-and-braces, never the fix on
  its own.**
- **Guard:** `edit-items.tsx`'s `snapshotWriteRef.current` refuses on `userId == null`
  (`REG-MSCAN-A4-anon`, source-text pin in `edit-items-drawer.test.ts`);
  `session-teardown.ts` step (6) also sweeps `editItemsSnapshotUserPrefix(null)`
  (`REG-EDIT-SWEEP-B`/`REG-MSCAN-A4-anon` in `session-teardown.test.ts`).

## Archived 2026-09-17 — headroom for L-192 (registry-hygiene bookkeeping, mobile-scan hunt filing)

### L-132 · 2026-09-13 · domain · F27 B70 (estimates)

- **Symptom:** a fix round made `accept()`'s atomic claim exclude the full terminal-status set
  instead of CONVERTED alone, breaking the pre-existing invariant that a DECLINED estimate can
  still be accepted — then edited the two pre-existing tests that caught this to match, and left
  the PIN test that would have caught it `it.skip`'d. Shipped invisibly until an adversarial review
  re-derived the invariant from the baseline.
- **Root cause:** `voidEstimate()` writes the same enum value `decline()` does (no separate VOID
  member exists), so one shared exclusion set applied to every transition method is wrong for
  `accept()` alone, which has a pre-existing invariant the shared value must not block. The fix
  widened a helper's default to a caller needing an exception, then edited that caller's own
  regression test instead of the implementation.
- **Lesson:** **When a change makes a pre-existing, already-passing test fail, that failure is the
  finding — fix the implementation to keep satisfying it, never the test's assertion to match the
  new behavior.** A shared helper's default allow/exclude-list is a hypothesis for every caller, not
  a fact; a caller with its own documented invariant takes an explicit, narrower parameter.
- **Guard:** `claimTransition(id, to, refusal, exclude = TERMINAL_ESTIMATE_STATUSES)` takes
  `exclude`; `accept()` passes `["CONVERTED"]` explicitly, commented with why this doesn't reopen
  the laundering chain. `PIN-B70 accept() still allows DECLINED->ACCEPTED` is live (un-skipped); a
  new `REG-B70 accept() alone cannot re-open a CONVERTED estimate` test covers the direct path the
  two pre-existing "laundered chain" tests miss (both short-circuit at `send()`, never reach
  `accept()`). **Corollary the pre-merge review then had to add (2026-09-13):** the restored PIN
  stubbed `updateMany` to `{ count: 1 }` unconditionally, so it pinned the exclusion list's SHAPE
  while never proving a real DECLINED row matches it — a test that mocks the predicate under test
  into always-succeeding is not a behavioral pin. It now also runs through
  `createLaunderingHarness`, which evaluates the predicate against a stateful row. Same pass
  restored the two `accept()` assertions from nested `expect.objectContaining` to exact
  `toHaveBeenCalledWith`: objectContaining silently admits extra `where` keys, so the key-set
  (`{ id, status }`, no tenant key) was pinned nowhere.

### L-155 · 2026-09-15 · domain · PR-2 fix round (F2: retired-writer branch vs legacy data)

- **Symptom:** B348 removed a `cancel()` branch handling ReturnStatus PROCESSED, reasoning "no
  writer sets this anymore" (confirmed by grep) — independent review restored it: rows already
  PROCESSED from before the writer was retired still need cancel() to undo their stock/ledger
  effects, and removing the branch stranded that reversal for every such legacy row.
- **Root cause:** "no live writer" was verified against CODE (a grep for the enum value) and
  treated as equivalent to "no live DATA in that state" — a retired write path leaves its
  already-written rows behind; the enum member stayed real in the schema.
- **Lesson:** **Before deleting a branch that HANDLES an enum/state value because nothing WRITES
  it anymore, that is a claim about existing DATA, not code — verify with a query (or an
  explicit prod count) before removing the read/update-side handling, not a grep for writers.**
- **Guard:** `returns-ledger.spec.ts`'s PROCESSED-cancel case pins the restored behavior; the
  comment on the branch cites the exact prod check (`GROUP BY status`) that would retire it.

## Archived 2026-09-17 — headroom for L-193 (registry-hygiene renumbering lesson)

### L-154 · 2026-09-15 · domain · PR-3 independent review F1/F4 (moved logic, new entry point)

- **Symptom:** two findings, same root shape. F1: a handler copied from `ProductPickerSheet.onScanned`
  (single-shot) into a `continuous` `BarcodeFab` returned no `ScanOutcome`, so the scanner showed zero
  feedback per scan — the sheet's own `setScanOpen(false)` had masked the missing return there. F4: a
  cost-prefill rule moved verbatim from an `onSelect` only prefilled an EMPTY field, so scanning A then
  B billed B at A's cost — true of the original tap-search-tap flow too, but the scan FAB makes it routine.
- **Root cause:** both fixes reused logic that carried an implicit assumption from its ORIGINAL context
  (single-shot, slow-to-trigger) into a NEW entry point (continuous, one-tap) that invalidates it; neither
  review checked whether the new surface's usage pattern (fires often, fires fast) still holds it.
- **Lesson:** **Moving/copying logic into a new entry point is not done once it compiles and matches
  structurally — audit whether the new surface's usage pattern still holds every assumption the original
  context relied on implicitly. A rule safe because triggering it was slow/rare stops being safe once a
  faster trigger sits on the same code.**
- **Guard:** `scan-affordance-siblings.test.ts` (REG-F1) and `purchase-receive-logic.test.ts` (REG-F4) pin
  the fix; F4's rule is now an exported, unit-tested `nextUnitCost` instead of living only inline.

## Archived 2026-09-17 — headroom for L-194 (preview_start worktree-binding lesson)

### L-160 · 2026-09-15 · domain · T14 catalog-driven plan select vs server's PLAN_KEYS allow-list (REG-743-F1)

- **Symptom:** the catalog-driven plan `<select>` on `admin/tenants/new/page.tsx` rendered every
  row `fetchPlanCatalog()` returned; `create-tenant.dto.ts` validates `@IsIn(PLAN_KEYS)`, a
  narrower allow-list, so a legacy or not-yet-launched catalog row would 400 on submit.
- **Root cause:** two sources of truth for "which plans can this form offer" — the published
  pricing catalog (business config, can carry legacy/future rows) and the server's accepted-value
  enum — were conflated; the UI trusted the broader one.
- **Lesson:** **When a form's options come from a dynamic/business-config source rather than a
  hardcoded enum, filter to whatever narrower set the server actually validates against — a
  catalog superset is not a submittable set.**
- **Guard:** `page.test.tsx`'s REG-743-F1 cases — an extra non-`PLAN_KEYS` catalog row is excluded
  from rendered options; a catalog with zero `PLAN_KEYS`-eligible rows falls back to exactly
  `PLAN_KEYS`.

## Archived 2026-09-17 — headroom for L-195 (#862 revert near-miss lesson)

### L-163 · 2026-09-15 · domain · Lite-L2 fix round: plan re-pin + frozen-catalog literal

- **Symptom:** an admin plan change to LITE, applied later by the nightly cron, booked a -$249
  ledger delta instead of the real -$150 and left the tenant on STARTER entitlements. Separately,
  a "frozen" v11 catalog snapshot silently gained 5 flags it never actually had.
- **Root cause:** two shapes of the same mistake. (1) A mutation validated a target plan against
  the published catalog but never persisted WHICH version proved it valid (`planVersionId`) — a
  later async step re-resolved against the tenant's stale pinned version, found nothing, and
  silently priced the target as $0. (2) A supposedly-frozen historical definition derived itself
  via `.filter()` over a live, growing shared constant, so every unrelated addition rewrote it.
- **Lesson:** **Validating a value against a source of truth is not enough — persist the resolved
  reference itself (the version id), so a LATER step reads the same evidence, not a stale one.
  Anything meant to be a frozen/historical snapshot must be a literal, never a derivation from a
  live source that can grow.**
- **Guard:** `billing-cron.service.spec.ts` REG-1 (re-pin + real delta); `plan-catalog-v12.spec.ts`
  pins v11 ENTERPRISE to its exact historical 13-flag literal.

## Archived 2026-09-17 — headroom for L-196 (cap-mismatch bookkeeping)

### L-164 · 2026-09-15 · domain · Lite-L2 fix round: SubscriptionView.flags fail-open

- **Symptom:** a deploy skew (old API, new web/mobile build) or rollback serving a response with
  no `flags` key locked every plan-gated route and hid every plan-gated nav item, for every
  tenant on every plan — not just the one plan the field was added for.
- **Root cause:** `subscription?.flags ?? []` (and the equivalent `?.includes(key) ?? false`
  hooks, on both web and mobile) treated "the field is absent" identically to "present and
  empty" — but the request had already resolved, so a reader downstream saw "resolved, zero
  grants" and gated for real.
- **Lesson:** **A shared response field a rollback/version-skew can omit must be typed optional,
  and every reader must distinguish `undefined` ("unresolved, fail open") from `[]` ("resolved,
  no grants — gate for real"). Never let `?? []` erase that distinction.**
- **Guard:** `plan-flags.test.tsx` (web) and `plan-flags.test.ts` (mobile) both pin the
  undefined-vs-`[]` pair.

## Archived 2026-09-17 — headroom for L-197 (bookkeeping ancestry-check guard)

### L-106 · 2026-09-11 · tooling · train-4 close-out

- **Symptom:** a final Jest command whose only targets were brand-new spec files exited 1 at
  Baseline and was silently EXCLUDED from the verdict — close-out read "no regression" from a
  command that produced no real pass/fail signal.
- **Root cause:** Jest exits non-zero when a pattern matches zero existing tests (true at
  Baseline, before the new spec exists); nothing distinguished that from "ran and failed."
- **Lesson:** **A Jest invocation whose targets can legitimately not exist yet needs
  `--passWithNoTests`; close-out must confirm the T#/REG tests actually EXECUTED (a per-test
  result line), never infer it from exit code alone.**
- **Guard:** none yet — propose `--passWithNoTests` on the Baseline invocation and a close-out
  check that greps the run's JSON for the expected test titles.

## Archived 2026-09-18 — headroom for the #909 L-199 merge collision (bookkeeping-batch window-6)

### L-186 · 2026-09-17 · tooling · web code-map catch-up (layout.tsx named re-export)

- **Symptom:** an App Router `layout.tsx` re-exported a named client component. It compiled
  clean in prod (`ignoreBuildErrors` masked it) but broke only under `next dev`'s typed-routes
  checking.
- **Root cause:** neither CI nor `check-types` runs the pass that catches this — a named export
  from a Next.js App Router special file is invisible to both the type checker and the
  production build's relaxed error mode.
- **Lesson:** **`layout.tsx` may export only `default`, `metadata`, `viewport`, and Next's own
  segment-config exports — never a named re-export of shared logic. Put shared logic in its own
  file, imported by the layout.**
- **Guard:** `apps/web/app/layout-exports.test.ts` walks every layout in the app tree and
  asserts its export set stays within the allowed list (currently covers ≥ 6 layout files).

### L-166 · 2026-09-16 · testing · #779 (B352)

- **Symptom:** `next-version.spec.ts` stopped enforcing a minimum patched Next.js version after
  an unrelated fix round touched the same file — a security-advisory floor silently dropped.
- **Root cause:** the fix round's own diff review didn't check which assertions the file already
  carried before editing it; a generically-named test ("pins the version") gave no signal that
  editing it deleted a security floor specifically.
- **Lesson:** **A spec file that pins a security floor (a CVE-patched minimum version, an
  advisory allowlist) needs its own named assertion — the next unrelated edit to that file can't
  silently delete it without a visible red diff.**
- **Guard:** name the assertion after the floor it enforces (e.g. `it("enforces the CVE-2026-xxxx
  floor", ...)`), not after the generic thing being tested — restored in `next-version.spec.ts`.

## Archived 2026-09-18 — headroom for source-text-assertion lesson (bookkeeping-batch window-6)

### L-172 · 2026-09-16 · tooling · #779 (nested timeout mismatch)

- **Symptom:** raising a Jest test's own timeout to fix one flake introduced a new, harder-to-
  diagnose flake in the same test.
- **Root cause:** the test's Jest-level timeout was raised without raising the timeout on the
  `spawnSync` call running _inside_ it, so the inner call now times out and throws before Jest's
  own outer timeout would ever fire — moving the failure mode to a confusing error shape instead
  of fixing it.
- **Lesson:** **When a test wraps a call with its own timeout (spawnSync, an HTTP client, a DB
  pool), raising the test's outer timeout without raising the inner one moves the failure mode,
  it doesn't fix it — always raise both together, inner first.**
- **Guard:** none named in the PR body — propose a lint/review checklist item pairing any Jest
  `testTimeout`/`jest.setTimeout` edit with a check for an inner call's own timeout in the same
  test.

## Archived 2026-09-18 — headroom for Lane D's L-199 fold-in (bookkeeping-batch window-5)

### L-168 · 2026-09-16 · tooling · B421 CASH_METHOD_FILTER as-const gap

- **Symptom:** `CASH_METHOD_FILTER`, a Prisma `notIn` filter constant, shipped with no real call
  site yet. Its sibling `RECEIVED_METHOD_FILTER` was wired into a live `where` clause first and
  immediately failed `tsc` — its array had widened to `string[]` for want of `as const`, which
  Prisma's generated enum filter rejects. Checking the still-unused sibling found the same gap.
- **Root cause:** a constant with no consumer can't fail a type check that only runs where it's
  used — "compiles clean" meant nothing until a real call site exercised the type, so two
  identically-built constants drifted: one was caught by chance, the other was not.
- **Lesson:** **A typed constant with no call site yet is unproven, not correct — the moment one
  sibling constant (same file, same shape, same commit) fails a type check for something subtle
  like a missing `as const`, grep for every other constant built the same way.**
- **Guard:** both constants now carry `as const` with an inline comment
  (`packages/pricing/src/payment-confirmation.ts`); `payment-confirmation.spec.ts` pins both
  filters' exact shape.

## Archived 2026-09-18 — headroom for Lane F's two lessons (bookkeeping-batch window-4)

### L-149 · 2026-09-15 · tooling · #743 fix-round T8 lesson-id staleness

- **Symptom:** an engine task's brief hardcoded specific lesson ids (L-140/L-141) and a `nextId`
  bump (143) to write at close-out. By the time the task ran, three intervening merges had moved
  the real registry floor to `nextId` 146 — the hardcoded ids were already claimed elsewhere.
- **Root cause:** the brief was authored against the registry's state at planning time. The task
  itself ran LAST, after seven others and however long wall-clock that took — in a shared,
  actively-written registry, "current state" at planning time and at execution time differ, and
  nothing in the brief distinguished the two.
- **Lesson:** **A task brief must never embed a point-in-time value from a shared, actively
  written resource (a registry id, a counter, a "latest" anything) as a literal constant when the
  task runs later than the brief was written — especially the LAST task in a run. Read the live
  value at write time instead, and verify (grep for existing use, re-run the validator) first.**
- **Guard:** none yet — a build-plan lint flagging a literal `L-\d+`/`nextId: \d+` inside any
  non-first-wave task's `brief` would catch this class before launch.
- **Superseded by:** L-201 generalizes this exact root cause (stale point-in-time read of a
  shared, actively-written registry) beyond lesson-ids to bug-registry ids and any similar
  counter — archived here as redundant with it, not for lack of value.

### L-162 · 2026-09-15 · tooling · post-dated check payments PR-1 (schema-only, additive)

- **Symptom:** adding `CHECK_RETURNED` to the Prisma `NotificationEvent` enum — a schema-only,
  "no behavior change" migration with no new call site — broke `apps/api` `check-types`: two
  pre-existing `Record<NotificationEvent, ...>` maps in `messaging-config.service.ts`
  (`EVENT_CHANNELS`, `DEFAULT_TEMPLATES`) stopped compiling because they no longer covered every
  member of the enum.
- **Root cause:** an "additive-only" schema PR was scoped by grepping the Prisma schema and the
  shared-type mirrors (`@routeflow/types`), never by grepping for `Record<TheEnum,` across the
  consumers of that enum — an exhaustive map is a compile-time contract on the enum's FULL
  member set, so a new value is a breaking change to every such map even though nothing in the
  new PR reads or writes the new value.
- **Lesson:** **Before adding a value to an existing Prisma enum, grep the whole tree for
  `Record<TheEnumName,` (and any hand-written `switch`/object-literal that enumerates every
  member) — an "additive, no behavior change" schema PR still breaks compilation wherever an
  exhaustive map exists, and needs a minimal exhaustiveness-only entry there (never a real
  trigger/behavior change) to stay green.**
- **Guard:** `messaging-config.service.ts`'s `EVENT_CHANNELS`/`DEFAULT_TEMPLATES` gained a
  `CHECK_RETURNED` entry (`[INTERNAL]` / a template string) and `NO_TRIGGER_EVENTS` gained the
  key too, in the SAME commit as the schema change; `apps/api/src/common/enum-parity.spec.ts`'s
  `PINNED_PRISMA_ENUM_COUNT` tripwire (L-072) catches a genuinely new enum, but not a new VALUE
  on an existing one — only `tsc --noEmit` catches that, which is why this must be run, not
  assumed, on any enum-value addition.

## Archived 2026-09-18 — headroom for id-collision lesson (bookkeeping-batch window-4)

### L-156 · 2026-09-15 · tooling · B420 mistiered proof, no lawful reclassify path

- **Symptom:** B420 was correctly fixed and proven (T1), but its proof cited a standalone node
  self-test (`validate-code-map.stamp.self-test.mjs`, run directly by `npm run verify`) as if it
  were a jest suite. `campaign-check.mjs`'s T1 path scans jest report titles only, so the row could
  never discharge — a fleet-wide push blocker, not a B420-specific defect.
- **Root cause:** the correct target state, `already-fixed`, checks only that `evidence` is
  non-empty (its `EVIDENCE_ONLY_STATES` path bypasses the jest lookup entirely) — but no command
  transitions a `proven` row there. `already-fixed` refuses anything but `queued`/`in-flight`; the
  only exit from `proven` (`reopen`) forces state to `regressed` and requires citing an actual
  failing token or regression run — a false claim for a row that never regressed, just mistiered.
- **Lesson:** **A state machine's error-recovery path must not force a claim that isn't true. When
  the only documented exit from a wrong state requires asserting something false to use it, that is
  a missing transition, not a workaround to take.** Fixed here via a direct, lock-checked,
  single-field ledger edit (owner-approved, out of band) rather than fabricate a regression.
- **Guard:** filed B426 (bugs.mjs needs a lawful `proven`→`already-fixed` reclassify path,
  distinct from `reopen`'s regression semantics) so this doesn't recur as a manual escape hatch.

## Archived 2026-09-18 — headroom for L-199/L-200 (bookkeeping-batch window-3)

### L-105 · 2026-09-11 · tooling · train-4 engine gate

- **Symptom:** two engine runs lost their whole Jest gate to one flag position — a spec path
  placed after `--reporters=default` was consumed as a second reporter MODULE NAME, not a test
  target, so the run "passed" with zero real tests executed.
- **Root cause:** Jest's CLI keeps swallowing bare tokens after `--reporters` (a list flag) until
  the next `--`-prefixed option — a positional placed after it belongs to the flag, not the run.
- **Lesson:** **`--reporters=default` (or any multi-value Jest flag) must be the LAST token on
  the command line — every positional (spec path, pattern) goes BEFORE it.**
- **Guard:** none yet — propose an engine arg lint rejecting tokens after `--reporters=...`, plus
  a RESUME-card review line.

### L-103 · 2026-09-10 · tooling · chore/next-15

- **Symptom:** `npm run local:up` built fine, then `docker compose … up -d` failed on a
  container-name conflict — piped through `| tail`, it read exit 0.
- **Root cause:** `docker-compose.yml` hard-codes `container_name: routeflow_*` with no
  top-level `name:` and no `-p`; from a worktree the project name defaults to the worktree
  DIRECTORY, colliding on the SAME fixed names the main checkout's stack holds.
- **Lesson:** **A compose file with hard-coded `container_name` needs an explicit `-p <project>`
  (or top-level `name:`), never the cwd-derived default. Never pipe a compose/gate command
  through `| tail`; it discards the real exit code.**
- **Guard:** none yet — propose `-p routeflow` in `local:up`/`local:down`/`local:reset`, or a
  top-level `name: routeflow`.

### L-081 · 2026-09-06 · domain · F09

- **Symptom:** wallet credit kept being consumed by WRITTEN_OFF (forgiven) invoices after the
  settle query had excluded VOID — a fix at that query would still have missed the auto-apply
  path (`send()`/`sendEmail()`), and a test whose mock injects the query result couldn't even
  see a `where`-only fix.
- **Root cause:** the guard lived at one call site's query instead of at the money write; four
  hand-rolled status lists (manual apply, settle, delivery payments, advance wallet) had drifted
  apart, and PAID had to stay in the settle set because the same loop shrinks excess credit.
- **Lesson:** **Gate a money write inside the primitive that performs it, on the row it just read
  (an exclude-list, so a fixture without the field still writes) — sibling primitives and
  result-injecting mocks bypass a where-only fix; keep every status set in one named module with
  the reason each differs written beside it.**
- **Guard:** REG-B67/REG-B66 T1–T11 (incl. the auto-apply door) in
  `credit-notes.wallet-integrity.spec.ts`; `apps/api/src/invoices/invoice-status-sets.ts` is the
  one home.

### L-192 · 2026-09-17 · tooling · jsdom offsetParent is always null (focus-trap RTL false negative)

- **Symptom:** a focus trap's `getFocusable()` filtered candidates with
  `el.offsetParent !== null`; three RTL tests failed as if the trap never moved focus, while the
  handler's own logic was correct.
- **Root cause:** jsdom has no layout engine, so `offsetParent` (like
  `offsetWidth`/`offsetHeight`) is always `null` regardless of real visibility — the filter
  discarded every candidate, turning the handler into a silent no-op under test.
- **Lesson:** **Never gate a DOM-query result on a layout-dependent property (`offsetParent`,
  `offsetWidth`/`offsetHeight`, `getBoundingClientRect`) in code exercised by RTL/jsdom — use
  `getComputedStyle` for a visibility check jsdom actually computes, or say in a comment the
  check is real-browser-only.**
- **Guard:** `ResponsiveSidebar.tsx`'s `getFocusable()` carries no visibility filter, with a
  comment stating why (everything rendered while the drawer is open is meant to be reachable).

### L-145 · 2026-09-14 · domain · mobile scan-to-order, staged-edit persistence

- **Symptom:** a new per-order "staged edits" snapshot was flagged as a likely violation of R1
  (local persistence must go through the user-scoped zustand `persist` store, never a raw
  AsyncStorage key, to prevent one user's work surfacing under the next login).
- **Root cause:** R1 was written against a single-blob-per-user shape. This snapshot is
  one-per-ORDER — a single zustand store can't hold a dynamic per-order keyspace, so the code
  used a `<userId>:<orderId>` AsyncStorage keyspace instead, with a teardown routine enumerating
  and wiping every key under a user's prefix on logout.
- **Lesson:** **A binding rule written for one shape does not automatically bind a different
  shape the same way. Check what invariant the rule actually protects — here, no cross-user
  data leak — and whether the deviation still satisfies THAT, not just whether it uses the
  literal mechanism. Verify the substitute mechanism is real (grep the teardown/hydrate wiring),
  don't take a code comment's claim on faith.**
- **Guard:** `session-teardown.ts` imports and calls the snapshot's own prefix-clear helper —
  grep for it before trusting this reasoning again on the same file.

### L-116 · 2026-09-12 · tooling · plane self-test machine-root invariants

- **Symptom:** a lead's pre-push verify failed at a plane self-test's "shared runs.jsonl
  byte-unchanged" check — ANOTHER session's own hooks had legitimately appended to it mid-run.
- **Root cause:** every "byte-identical before/after" invariant in the plane self-tests binds on
  `machineRoot()`'s shared dir (see [[L-114]]) — the SAME dir every worktree resolves to — so it
  races any other session, not just a concurrent run of the same suite.
- **Lesson:** **A self-test invariant must never bind to a shared machine-local file — assert
  only on fixtures the run owns. A file another session can write at any moment needs a
  throwaway stand-in, never the real shared path.**
- **Guard:** `PLANE_MACHINE_ROOT` (gated behind `PLANE_SYNC_SELF_TEST=1`) lets every plane
  self-test point `machineRoot()` at its own temp root; `T-concurrent-writer` proves isolation
  under a genuine concurrent writer. Related [[L-114]]. (Archived 2026-09-22 to make room at
  cap — zero cross-references elsewhere in LESSONS.md/CLAUDE.md, and the guard is a standing,
  automated test isolation mechanism rather than a rule a session needs to recall by reading
  this prose.)

## Archived 2026-09-23 — headroom for L-176's third recurrence (B660 PR B bookkeeping)

### L-169 · 2026-09-16 · domain · B421 / PR-1a shared-helper precondition no-op (two call sites)

- **Symptom:** two surfaces hit the same shape: a shared helper re-checked `.status` generically,
  but the callers' own `select` never fetched it, so it silently read `undefined`. Both tests
  passed anyway because their mocks supplied the field directly.
- **Root cause:** a shared helper that re-derives a precondition has no knowledge of a caller's
  query shape — it assumes the field is present, and a caller whose `select` never needed it
  before silently hands the helper `undefined`, which the check absorbs as real.
- **Lesson:** **Before wiring a caller into a shared helper that re-derives a precondition
  generically, check the caller's `select` actually fetches the field — a mock supplying it
  directly proves nothing. A type-check alone won't catch a field silently resolving to
  `undefined`.**
- **Guard:** both selects now fetch `status`; `returns-lineitems-select.spec.ts` pins the real
  shape at every call site. (Archived 2026-09-23 to make room at cap — zero citations anywhere
  outside the register, and the guard is a permanent code fix plus a standing regression spec
  pinning the exact shape at both call sites, rather than a rule a session needs to recall by
  reading this prose.)

## Archived 2026-09-24 — headroom for L-216 (note --section silent loss, B840)

### L-171 · 2026-09-16 · domain · PR-1a F1 (pooled cap vs single-line price basis mismatch)

- **Symptom:** an over-return cap was correctly widened from "one matched line" to "pooled across
  every live line for that product" — but the sibling pricing branch, reading the SAME key,
  still priced off one matched line's rate against the newly-pooled quantity, over-crediting a
  product split across two differently-priced lines.
- **Root cause:** the cap and the price are two different readers of one key. Widening one
  reader's basis fixed that reader alone — nothing re-examined the sibling reading the same key.
- **Lesson:** **When a guard/cap computation for a key is widened to pool across rows, grep
  every OTHER reader of that key — a cap and a price computed from different bases silently
  mismatch, and the mismatch is a MONEY bug.**
- **Guard:** the pricing branch now pools qty/subtotal the same way the cap does, with a
  `min(returned, sold)` backstop; `returns-refund.spec.ts`'s F1 cases prove the pooled pricing.
  (Archived 2026-09-25 to make room at cap: zero citations outside the register, and the guard is a standing regression spec, returns-refund.spec.ts, pinning the pooled pricing.)

### L-173 · 2026-09-16 · domain · B449 (Lite lane, plan-gate boundary)

- **Symptom:** a plan-gated page kept firing its own effects/queries while a locked/blurred
  overlay showed over it — its 403 toasts and query errors leaked to a user who should never
  have triggered that behavior.
- **Root cause:** the gate ghosted the real page behind blur/opacity by rendering it as
  `children` inside the locked view's own slot — that hides the DOM, it doesn't unmount it.
- **Lesson:** **A route guard choosing between locked and unlocked must render exactly ONE of
  two subtrees, never wrap the real page inside the locked view's ghost slot — a component
  hidden behind blur/opacity is still mounted, and its effects/queries still fire.**
- **Guard:** a route boundary needs a real "still resolving" state distinct from both outcomes;
  `layout.plan-gate-boundary.test.tsx` pins children absent from the tree while
  resolving/locked, not just visually hidden.
  (Archived 2026-09-25 to make room at cap: zero citations outside the register, and the guard is a standing regression test, layout.plan-gate-boundary.test.tsx, pinning children absent while the gate resolves.)

### L-187 · 2026-09-17 · domain · demo-booking slot TOCTOU (check-then-insert race)

- **Symptom:** two concurrent bookings for the same slot could both pass an application-level
  "is this slot free" check before either had written its row, so both inserted.
- **Root cause:** the availability check and the insert were two separate statements with no
  atomicity between them — an application-level check can only narrow the race window, never
  close it.
- **Lesson:** **A slot/resource booking that must never double-allocate needs the DB to enforce
  it, not application code — a partial unique index (`WHERE status != 'CANCELLED'`) makes the
  second concurrent insert fail atomically at the constraint, instead of racing an app-level
  read.**
- **Guard:** the `demo_booking_race_guard` migration's partial unique index; a concurrent-insert
  regression test proves the second request gets a real constraint violation.
  (Archived 2026-09-26 to make room at cap: zero or few citations outside the register, and the guard is the demo_booking_race_guard partial unique index plus a concurrent-insert regression test.)

### L-189 · 2026-09-17 · domain · B466 (substitute path bypassed the tier-aware pricer)

- **Symptom:** substituting a product on an order item priced the new line at LIST regardless of
  the customer's SPECIAL-tier contract price, on a code path nobody had ever pointed a tier-3
  customer at before.
- **Root cause:** the substitution branch was its own independent price path — it reused neither
  `resolveBuyerLinePrice`'s tier resolution nor the batched `CustomerPrice` lookup the ADD/UPDATE
  branches share, so it defaulted to list price with no way to learn a per-product tier existed.
- **Lesson:** **A new mutation path onto an already-priced entity (substitute, replace, clone)
  must resolve price through the SAME tier-aware pricer AND read from the SAME batched
  price-lookup key set every sibling path uses — a fresh reimplementation silently regresses to
  the simplest case.**
- **Guard:** `orders.service.spec.ts`'s B466 suite (SPECIAL-tier substitute prices at tier, not
  list; batched lookup includes `substituteProductId`). Sibling [[L-072]] (reuse vs.
  reimplement, applied to a pricer instead of an enum).
  (Archived 2026-09-26 to make room at cap: zero or few citations outside the register, and the guard is the standing B466 suite in orders.service.spec.ts.)

### L-181 · 2026-09-16 · domain · B451 (dto `any` vs real callers)

- **Symptom:** replacing `estimates.controller.ts`'s `@Body() dto: any` with a real
  `CreateEstimateDto` made a line-item's `description` required — but `scripts/feature-smoke.mjs`
  S6 and several `qa-run.js` tests send a bare `{productId, qty}`, relying on the service's own
  fallback. Caught only by independent review, not the author.
- **Root cause:** the DTO's field set was derived from the primary web UI form alone;
  scripted/feature-smoke callers were never grepped.
- **Lesson:** **Before typing a `dto: any` endpoint (or tightening any field's optionality), grep
  every caller — web form, mobile, feature-smoke, qa-run, e2e — not just the UI form that
  motivated the change.**
- **Guard:** `create-estimate.dto.spec.ts` pins the bare `{productId, qty}` shape passing the
  real `ValidationPipe` unchanged.
  (Archived 2026-09-26 to make room at cap: zero or few citations outside the register, and the guard is the standing create-estimate.dto.spec.ts real-ValidationPipe pin.)

### L-199 · 2026-09-18 · tooling · "dead CSS" needs a structural proof, not a route spot-check

- **Symptom:** investigating B538 (an unreachable `.glass-page .desktop-nav [aria-current="page"]`
  rule), live DOM checks on 2 of the marketing site's 11 routes confirmed `.desktop-nav` is never
  a descendant of `.glass-page` — but that only proves the claim for the routes actually visited.
- **Root cause:** a live DOM spot-check is inherently per-instance and cannot cover routes never
  visited. The marketing app has ONE shared `apps/web/app/(marketing)/layout.tsx` for all 11
  routes, and every `page.tsx` applies `.glass-page` to its own wrapper _inside_ `{children}`
  while the layout renders `<SiteHeader/>` (containing `.desktop-nav`) as a sibling of
  `<main>{children}</main>` — so the non-containment is provable for every route at once by
  reading the layout, not by sampling the DOM.
- **Lesson:** **When justifying a CSS-dead-code removal, prefer a structural proof from the
  shared layout/routing code over live DOM spot-checks on a handful of routes — grep every
  route's wrapper usage (or read the one shared layout) to cover routes you didn't visit,
  including ones added later.**
- **Guard:** `apps/web/app/(marketing)/nav-consistency.test.tsx` renders the real
  `MarketingLayout` with a `.glass-page` child and asserts `.desktop-nav` is never inside it,
  with non-vacuity checks, so a future layout/page restructure fails a test instead of surfacing
  only via another spot-check.
  (Archived 2026-09-26 to make room at cap: zero or few citations outside the register, and the guard is the standing nav-consistency.test.tsx structural render test.)

### L-178 · 2026-09-16 · security · demo-booking PR-2 (raw error message leak)

- **Symptom:** a public-facing catch handler rendered a caught error's `.message` verbatim, so
  an unauthenticated route could show NestJS's own raw 404 body instead of a curated message.
- **Root cause:** the load path assumed every reachable error was one of its own curated
  exceptions; it never accounted for a transport-level failure with no safe message behind it.
- **Lesson:** **A public unauthenticated page's catch handler must show a FIXED, generic message
  for any path that can receive a transport-level failure, never `error.message` — a curated
  message is safe to show only when every source feeding that catch is known and typed.**
- **Guard:** `demo-scheduler.test.tsx` pins a raw framework 404, a bare network failure, and a
  raw 500 all rendering the SAME fixed message, never the response body.
  (Archived 2026-09-24 to make room at cap: zero citations outside the register, and the guard is a
  standing regression test, demo-scheduler.test.tsx, pinning the fixed message for all three failure shapes.)

### L-211 · 2026-09-21 · process · A target named only in prose is not a target

- **Symptom:** a locally-intended Playwright mint (`npx playwright test --project=setup`) ran
  against PRODUCTION: operator and customer logged into the prod regression tenant, the seeded
  buyer 401'd three times. `failedLoginAttempts` on the local row read 0 — the request never
  arrived there.
- **Root cause:** `playwright.config.ts` and `auth.setup.ts` both read
  `process.env.PLAYWRIGHT_BASE_URL ?? "https://routeflowweb-production…"`. Unset means
  production. The instruction said "against the LOCAL stack" in prose; the env var was not in
  the command.
- **Lesson:** **A command that targets an environment must carry the target IN the command
  (`PLAYWRIGHT_BASE_URL=http://localhost:3001 npx …`), never in the sentence beside it. Where a
  config defaults to production on an unset variable, that default is the defect, not the
  operator — and any guard belongs on the RESOLVED URL, not on whether the variable is present.
  Before GO on a minted state, decode the file's origins and require the local host.**
- **Guard:** `scripts/local-env.mjs --e2e` sets the base URL itself and strips inherited
  `RAILWAY_*` (use it for local runs); #1127's buyer setup step gains a skip unless the resolved
  base URL is local. Propose: the setup project refuses to run against a `*.railway.app` host
  unless an explicit `PLAYWRIGHT_ALLOW_REMOTE=1` is set.

### L-174 · 2026-09-16 · tooling · demo-booking lane (raw NUL byte from an escape literal)

- **Symptom:** a source file kept "working" after an agent tool chain wrote a `\uXXXX`-shaped
  escape literal into it — until `file`/git/prettier treated it as binary, because what actually
  landed was the raw byte the escape describes, not the 6-char sequence.
- **Root cause:** a tool-chain step decoded the escape before the write, turning a literal meant
  to stay text into its raw byte — nothing downstream checked the file was still actually text.
- **Lesson:** **After writing any escape-sequence literal through an agent tool chain, verify it
  landed as literal text, not the decoded byte.**
- **Guard:** `file <path>` (must say "text") or `grep -cP '\x00' <path>` (must be 0) before
  trusting the write; a pre-commit NUL-byte check on text sources is the durable fix.

### L-175 · 2026-09-16 · tooling · shared dev host disk budget

- **Symptom:** the shared dev host's `C:` drive hit 0 bytes free, stalling every session with no
  warning until root-caused.
- **Root cause:** ~28 worktrees' `node_modules`/`.next` plus accumulated Docker/WSL/npm caches
  consumed the whole disk; nothing monitored free space before it hit zero.
- **Lesson:** **A shared dev host running N concurrent worktrees needs a disk-budget gate — warn
  below a threshold before launching more work, not after operations start failing.**
- **Guard:** none yet — propose a session-start hook warning at < 30 GB free.

### L-177 · 2026-09-16 · tooling · squash-simulate docs

- **Symptom:** master's code-map `mappedSha` pointed at a branch commit orphaned by a squash
  merge; `validate-code-map` failed every local pre-push.
- **Root cause:** the stamping step simulated the merge with `git merge --no-ff` locally instead
  of `--squash` (the strategy the PR would actually land with), so the sha it stamped never
  existed on master's real history.
- **Lesson:** **A script stamping a value for a squash-merged PR must simulate the ACTUAL merge
  strategy (`--squash`), never `--no-ff` — validate the stamped sha resolves on the target branch
  before landing.**
- **Guard:** none yet — propose `--stamp` refusing a sha that isn't reachable from master.

### L-204 · 2026-09-18/22 · domain · B524 fix round — a new write path didn't inherit a sibling's cache-invalidation fix (recurred on the READ side: 2026-09-22, B698)

- **Symptom:** granting a prerequisite via `FeatureOverrideService.create()`/`.revoke()` then
  acting on the new requires check could read a stale snapshot and false-400 for up to 30s —
  those methods invalidated only their own override cache, never `FeatureResolverService`'s
  separate cache the new check reads.
- **Root cause:** `AddonService` already had this exact bug fixed (B509). B524 added the same
  requires check to a SECOND write path reading the same cache; a fix on one writer doesn't
  propagate to a sibling by analogy.
- **Lesson:** **When a new check reads a cache another writer is allowed to leave briefly
  stale, audit EVERY writer of that value for whether it already invalidates the SAME cache.**
- **Recurred on the READ side (B698, 2026-09-22):** B677 (#1199) made a boxed purchase-order
  line's stored `totalCost` exact (case cost x cases, one rounding) and stopped the FORM from
  re-multiplying pieces by the 4 dp per-piece cost. THREE readers kept doing exactly that (web `PODetailRow`,
  the mobile PO detail row+header, and the mobile LIST row's fallback), so 1,000 cases of 12 at
  $11.00 stored as $11,000.00 still displayed $11,000.40 one screen over. The fix swept the writers
  and the form; nobody grepped the readers. **A stored exact figure is READ, never rebuilt from its rounded
  components: when a fix makes a stored value exact, grep every site that derives the same value
  (`qty * unitCost`-shaped expressions across web AND mobile) and point each at the stored field,
  with the derivation only as a fallback for rows that have none.**
- **Guard:** `createFeatureOverride`/`revokeFeatureOverride` now call
  `EntitlementAuthority.invalidate(tenantId)`, mirroring B509;
  `platform-admin.controller.override-requires.spec.ts` pins both calls directly. B698:
  `resolveStoredPOLineAmounts` in web `purchase-orders-shared.ts` (stored total wins) and a
  rendered `PurchaseOrdersTab.test.tsx` case at the drift value, verified red on the old row.
- Attribution: candidate from Lane D (PR #913), originally filed as "L-199" from a stale local
  view of the register (already taken here); renumbered on fold-in.
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-207 · 2026-09-19 · domain · B562 (averageCost recomputed by replaying an incomplete StockMovement ledger)

- **Symptom:** recomputing a product's `averageCost` by replaying its `StockMovement` ledger
  silently overwrote a correct `averageCost` and rewrote every `stockAfter`/`avgCostAfter`
  snapshot, destroying the evidence needed to notice.
- **Root cause:** order create/edit decrements `Product.currentStock` with NO `StockMovement` row
  (`orders.service` `decrementStockForSale` / `settleStockForEdit`), so the ledger was an
  incomplete event log; the replay started from stock=0 and never read orders, so it computed cost
  from a sales-blind history.
- **Lesson:** **Never recompute derived state (a cost, a balance) by replaying an event log unless
  the log is provably complete — assert completeness (ledger-implied stock vs the live counter)
  and REFUSE or REPORT on divergence rather than write a plausible-looking wrong number. When the
  refusal sits inside a shared transaction (a bill/batch with many lines), degrade per item (skip
  the replay for the gapped item and report it) rather than failing the whole batch — a
  fail-closed guard that blocks accounts-payable is its own outage.**
- **Guard:** behavioral specs in `apps/api/src/inventory/inventory.service.spec.ts`
  (`replayProduct` two-pass refuse-on-gap; null-cost import leaves `averageCost` untouched),
  `apps/api/src/vendor-bills/vendor-bills.service.spec.ts` (two-line bill: gapped line still
  received and reported under `gapsDetected`, clean line unaffected),
  `apps/api/src/products/products.service.spec.ts` and
  `apps/api/src/import/import-robustness.spec.ts` (no phantom `unitCost` 0). PR #934; follow-ups
  B567/B568 filed.
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-210 · 2026-09-21 · domain · One shared read poisons every consumer (B606)

- **Symptom:** a buyer saw $120 for a single pack of a $24 product on the catalog tile, product
  detail, variant row and favourites, and every new standing-order line inherited it — a 5x
  overcharge. Staff paths over-charged 10.7x on the same product.
- **Root cause:** `getCustomerPriceHistory` remembered the per-Case price of a unit-aware line
  (`unitLabel:"Case"`, 6 packs) against the product with no `unitLabel` filter. Every buyer price
  surface funnels through that one query, and `effectiveBuyerPrice` lets a remembered price
  ABOVE list win over the tier, so one poisoned row propagated to four UIs and a template writer.
- **Lesson:** **A single query that feeds customer-facing prices needs its own regression spec
  pinning what it must EXCLUDE — not just coverage of its callers. When a new line shape
  (unit-aware, boxed, upsell) is introduced, grep every `findMany` that reads `unitPrice` and ask
  whether the new shape's price is denominated the same way; if not, the filter goes in the
  query, not in each consumer.**
- **Guard:** `orders/price-history-unit-lines.spec.ts` (#1123) pins the `unitLabel: null`
  filter; `unit-line-writers.ast.spec.ts` classifies every writer. Propose: a read-only prod
  count (`unitLabel IS NOT NULL` on `OrderItem`/`InvoiceItem`) before any remediation script —
  it returned 0 here and made the planned remediation unnecessary.
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-214 · 2026-09-22 · domain · a second quantity axis needs every writer AND every "already done" guard

- **Symptom:** a FULL credit note against a box-unaware regulated line reversed 5 of the 60 pieces
  it sold, leaving 55 phantom pieces on the tax filing per credited line. Net, qty and tax were all
  correct — only the piece axis was wrong — and a later invoice void never cleared the residue, so
  the rows stayed wrong permanently.
- **Root cause:** B661 moved the SALE row's `unitBasisQty` onto a PIECE axis while `qty` stayed in
  the line's own unit (boxes for a box-unaware line). `reverseCreditNoteEntries` kept booking the
  line-unit value into the piece column, so the two sides no longer cancelled. Compounding it, the
  "this line is already fully reversed, skip it" guard in `reverseInvoiceEntries` tested `qty`,
  `netSales` and `categoryTax` but NOT `unitBasisQty` — so the one operation that could have healed
  the residue was the operation that proved it invisible.
- **Lesson:** **When a row carries two quantity axes that mean different things, moving ONE reader
  or writer onto the new axis is never the whole change: sweep every OTHER writer that books a
  paired row into the same column, and widen every "nothing left to do" guard to test EVERY axis it
  guards. A guard that checks a subset of dimensions does not merely miss the bug — it makes the bug
  permanent, because it convinces the healing path there is nothing to heal.**
- **Same fix, second lesson (pro-rata source):** the replacement first took its pieces-per-unit
  ratio from an AGGREGATE over every SALE row of the order line, which silently averages rows
  written under different snapshots — a product repacked 12 -> 10 between the original write and a
  delivered-basis reconcile gave 11, so a 2-box partial credit booked -22 where the truth was -20.
  **A pro-rata ratio must be derived from the specific stored row being reversed, never from a sum
  across the parent entity's rows.** This class is near-invisible in testing because the CLOSING
  operation books the exact remaining and absorbs the difference, so the TOTAL always reconciles —
  the error only surfaces as period attribution, and only when a partial straddles a period
  boundary. Where a sibling path already pro-rates correctly
  (`reverseReturnEntries` off the live row's own ratio), match it rather than inventing a second
  derivation (cf. L-167).
- **Guard:** `regulated-ledger.service.spec.ts` pins the piece axis on the credit path (full credit
  closes to exactly 0 pieces, a partial pro-rates off the SALE row's own ratio, the second half
  leaves no residue) and pins that a line square on money but carrying a piece residue is NOT
  skipped by a void. When a fix breaks existing fixtures, verify each modelled a shape a real
  writer can produce before changing it — four here defaulted the two axes independently and modelled rows no writer emits, which is why
  changing them was correct; the justification is that the old assertion's AGGREGATE was the
  defect's own signature (qty netting to zero while pieces don't IS the legacy residue), not
  merely that the case looked unreachable. A mixed-pack reconcile case pins the ratio source.
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-217 · 2026-09-25 · testing · a CAS/updateMany needs an executed real-DB proof of its SUCCESS path (B861)

- **Symptom:** a compare-and-set `updateMany({ where: { ...compoundUniqueKey, nextNumber } })` passed
  tsc and every unit mock, yet would have 500'd every second save of a configured row.
- **Root cause:** a spread compound-unique key escapes TypeScript's excess-property check, mocks accept
  any `where`, and only a real Prisma client rejects it ("Unknown argument"). The tests covered only
  the CAS refusal path, so the success path never ran against a real client.
- **Lesson:** **A CAS/updateMany (or any where/select/include) change needs an executed real-DB proof
  of its SUCCESS path, not only the refusal path. Build WhereInputs from plain columns, never a spread
  compound-unique key.**
- **Guard:** `numbering-continuity.db.spec.ts` "a save carrying the current expectedNextNumber updates
  the saved row" (cf. [[L-205]] on tests that cannot fail).
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-196 · 2026-09-17 · tooling · a config file silently overriding a code default drifts from its docs

- **Symptom:** CLAUDE.md and this file's own header both stated the lessons register caps at 40
  entries / ~25–40 KB; the register had run at 52/64 KB all along with zero validator complaints,
  since `_meta.json`'s own fields silently override `validate-lessons.mjs`'s hardcoded defaults.
- **Root cause:** the validator's fallback defaults exist only for a repo with no `_meta.json`
  yet, but nothing re-derives or checks the DOCS against whichever value is actually live — a
  limit living in a data file can drift from every doc describing it with no warning.
- **Lesson:** **When a limit lives in a config/data file with a code-level fallback default, the
  code's default is not the source of truth once the config sets a real value — read the
  validator's own resolved value, never infer it from source or a doc, and update every doc
  stating the limit in the SAME commit the config changes it.**
- **Guard:** the validator already prints its resolved values in its self-consistency line;
  propose a periodic doc-vs-validator cross-check.
  (Archived 2026-09-27 to make room at cap: standing spec guard named above, no citation outside the register that would break; whole and verbatim.)

### L-182 · 2026-09-16 · tooling · #799 self-test wall-clock regression (host vs CI)

- **Symptom:** #799 added spawn-heavy self-test cases; wall-clock went from 63–131s to 487s on
  the dev host, breaking every local pre-push, while CI's faster runner stayed green throughout.
- **Root cause:** a PR changing self-test/verify tooling was judged solely on CI's green check —
  CI's runner speed isn't this host's, so a wall-clock regression invisible on CI can still
  break every subsequent local pre-push on the machine that actually does the work.
- **Lesson:** **A PR touching a self-test or verify-tooling script must be measured, or run
  through the full local pre-push, on the actual dev host before merge — CI green is not a
  sufficient gate for tooling-timing changes, only for correctness.**
- **Guard:** the merge session re-measures self-test wall-clock during its scoped review.
  (Archived 2026-09-26 to make room at cap: one citation, `scripts/campaign/bugs.mjs:4878`, a
  code comment that still resolves here; the guard is the standing merge-session re-measure
  ritual, unchanged by archiving the prose.)

### L-213 · 2026-09-21 · process · a batch merge script must re-read the board per merge, not per batch

- **Symptom:** two PRs (#1112, #1087) landed over a BLOCK/UNPROVEN verdict posted on the shared
  coordination issue minutes earlier, because the verdict was read once before a script merged ten
  PRs in a row.
- **Root cause:** the review-channel read was a per-batch precondition, so every merge after the
  first ran on a stale view of the channel. This is L-209 applied in code instead of by hand.
- **Lesson:** **The "read the shared review channel immediately before every merge" rule (L-209)
  binds each individual merge, not the batch — a loop that merges N PRs must re-read the channel
  N times.**
- **Guard:** the landing procedure re-reads the coordination issue (#938) immediately before each
  merge; no unattended batch merge loops.
  (Archived 2026-09-27 to make room at cap for L-235: 0 outside citations; the rule is the
  per-merge application of L-209, which stays active; guard = the landing procedure's re-read of
  #938 before each merge, unchanged by archiving the prose.)

### L-216 · 2026-09-24 · tooling · bugs.mjs note --section silently replaced record analysis (B840)

- **Symptom:** two registry reconciles and ~32 earlier notes wiped Summary/Root cause/Fix text in
  ~150 bug records; noticed only because a "notes-only" commit showed insertions == deletions.
- **Root cause:** `bugs.mjs note --section` REPLACES the section body; a verb named "note" reads
  as append, so every caller assumed it was additive. The first repair then matched sections with a
  multiline-flag regex whose `$` ended at the first line, restoring only first lines.
- **Lesson:** **A CLI verb named like an append ("note", "add", "log") that actually replaces is a
  silent-loss class: before any bulk run, check the verb on one record and read the diff. A bulk
  "additive" run must be pure insertions. Repair from history as the union of every version, and
  prove zero loss with a checker that does not share the repair's parser.**
- **Guard:** B840: `note` appends, overwrite needs `--replace`, pinned in the bugs self-test.

### L-220 · 2026-09-26 · domain · a money-ledger change needs every axis, every ordering, and a DB spec that calls the production writer (B662)

- **Symptom:** a ledger pro-rate fix was verified on one axis and one order of operations, and the DB spec booked the reversal by hand, so a LINE_UNIT under-reversal and a return, adjust, return drift survived review.
- **Root cause:** the proof re-derived the writer's behaviour instead of exercising it, so it could only agree with the author's model (cf. [[L-214]]).
- **Lesson:** **For a money-ledger change enumerate every axis the writer serves, test the interleaving permutations, and make the DB spec CALL the production writer, never re-book the rows by hand.**
- **Guard:** `regulated-ledger-price-correction.db.spec.ts` drives `reverseReturnEntries` and `correctSaleForPriceChange`; the master control reproduces the old wrong values.

### L-227 · 2026-09-27 · process · a ratchet row must be measured on the MERGED tree, not the branch (train A)

- **Symptom:** a branch passed the size ratchet at its own head, then failed it once master was merged in (a service 6220 lines against a 6217 cap, its spec 9377 against 9376), and in merge train A two branches carried different rows (6163 vs 6151) for the same file.
- **Root cause:** a ratchet row is a property of one file's line count, and the count moves with every merge into it; a number measured before the merge is a claim about a tree that will not exist.
- **Lesson:** **Set and verify every ratchet row on the merged tree at land time, with `wc -l` on the merged file. On a conflicting row take the lower of the two sides and never raise it; if the merge pushes a file over, extract first.**
- **Guard:** `size-ratchet.spec.ts` on the merged tree (train A: `invoices.service.ts` row set to 6124, the merged file's `wc -l`, below both sides). Cf. [[L-215]].

### L-229 · 2026-09-22 · domain · a pro-rata ratio must come from the specific row, never a sum (B661)

- **Symptom:** unfolded from L-214 (same B661 fix, same PR, same review) — the pro-rata ratio used
  to reverse a regulated line's pieces was first taken from an AGGREGATE over every SALE row of
  the order line. A product repacked 12 -> 10 between the original write and a delivered-basis
  reconcile gave a ratio of 11 (the average), so a 2-box partial credit booked -22 pieces where the
  truth, from that specific row's own 10-pack snapshot, was -20.
- **Root cause:** the fix reached for whatever quantity was conveniently in scope (a sum across the
  parent's rows) instead of the one row actually being reversed. Summing erases which pack snapshot
  applied to which piece.
- **Lesson:** **A pro-rata ratio must be derived from the specific stored row being reversed,
  never a sum across the parent entity's rows.** Near-invisible in testing: the CLOSING operation
  books the exact remaining and absorbs the difference, so the TOTAL always reconciles — the error
  only surfaces as filing-PERIOD attribution, and only when a partial straddles a boundary. Where a
  sibling path already pro-rates correctly (`reverseReturnEntries` off the live row's own ratio),
  match it rather than inventing a second derivation (cf. [[L-167]]).
- **Guard:** `regulated-ledger.service.spec.ts`'s mixed-pack reconcile case pins the ratio source.
  Related: [[L-214]].

### L-208 · 2026-09-19 · process · stacked PRs and `--delete-branch`

- **Symptom:** squash-merging a stack parent with `gh pr merge --delete-branch` deleted its head
  branch, which auto-CLOSED the child PR whose base was that branch; the child could not be
  retargeted until the base branch was restored and the PR reopened. Separately, after the
  parent's squash the child's branch still carried the parent's pre-squash commits, so it showed
  DIRTY/CONFLICTING against master.
- **Root cause:** GitHub closes (does not retarget) an open PR when its base branch is deleted,
  and a squash rewrites the parent's commits so the child's history no longer matches master.
- **Lesson:** **Merge stack parents WITHOUT `--delete-branch`. Retarget each child to master
  (`gh pr edit N --base master`) BEFORE deleting anything, then have the child's owner merge
  master in (taking master's side for the parent's files) and re-run CI on the fresh head.
  Delete branches only after every child is retargeted.**
- **Guard:** landing-coordinator checklist (no code guard); see [[L-190]] for the sibling
  rebuild-after-squash trap.
  (Archived 2026-09-27 to make room at cap for L-240: one outside citation, a handoff note that
  still resolves here; guard = the landing-coordinator checklist, unchanged by archiving the
  prose; the sibling trap stays active as L-190.)

### L-230 · 2026-09-22 · process · a verification framed as "is my work safe" answers itself by construction

- **Symptom:** on the #1219/#1221 merge rehearsal, the forward probe (revert only #1221's own fix,
  confirm its own cases fail) passed and looked complete. The reverse probe (revert the OTHER
  side's fix, confirm THEIR cases fail) found #1221's fix had no guard in the DEFAULT Jest lane —
  reverting it left all 395 unit tests green.
- **Root cause:** "is my work safe" is answered the moment your own side passes, so it stops there
  by construction — it never asks whether the merge weakened anything ELSE.
- **Lesson:** **Frame a merge verification as "did this change weaken anything", symmetric: revert
  YOUR change on the merged tree and confirm your cases still fail, then revert THEIRS and confirm
  theirs still fail.** A missing guard is silent in the direction that matters — green suite, more
  test files, every signal points the right way. Structural fix, not "review harder": a fix guarded
  only by a DB-lane spec must ALSO carry a default-lane pin — the DB spec proves it against real
  transactions, the unit pin proves it still exists after a merge that doesn't re-trigger the DB
  lane (it fires on ADDING a `.db.spec.ts`, not on changing the logic it protects).
- **Guard:** #1221's added default-lane pin; the default-lane-pin requirement for any
  DB-lane-guarded fix going forward.
  (Archived 2026-09-28 to make room at cap for L-241: one outside citation, a roadmap deferred
  row that still resolves here; guard = #1221's default-lane pin, unchanged by archiving the prose.)

### L-218 · 2026-09-25 · testing · a red-proof that matches message TEXT can be vacuous (B861)

- **Symptom:** the red-proofs AB/AD passed on the OLD code, so they proved nothing about the fix.
- **Root cause:** they matched `/reload/`, which the pre-existing 409's message also contains, so the
  wrong error satisfied the assertion.
- **Lesson:** **Assert by error CLASS or code, never by message text another error can share. Run the
  proof against the old code and confirm it fails for the intended reason.**
- **Guard:** `REG-B861-AB`/`AD` assert `BadRequestException`.
  (Archived 2026-09-28 to make room at cap for L-242: one outside citation, a handoff note that
  still resolves here; guard = the REG-B861-AB/AD specs asserting BadRequestException, unchanged.)

### L-234 · 2026-09-27 · testing · a whole-database script needs an explicit scope allowlist, not a rerun (B824, train C)

- **Symptom:** `publish-and-repin.db.spec.ts` failed three different ways under `--maxWorkers=2` — an unrelated tenant tripped `--only-test-tenants`'s refusal, an unscoped `--apply --live` wrote onto a sibling spec's own fixture tenant, and this spec's fixture received unwanted writes back — each time green when run alone, so it read all night as "a known flake, verify alone before treating as a blocker."
- **Root cause:** `publish-and-repin.mjs`'s `computeDiff()` correctly scans the WHOLE database for a real prod run, but under parallel jest workers it also picks up sibling `*.db.spec.ts` files' own live fixture tenants — real cross-suite contamination, not a stale-count race a retry masks. Running it alone "fixes" all three by removing the siblings, which is exactly why that green is not a safety signal.
- **Lesson:** **A `*.db.spec.ts` (or script) that computes a diff/apply, or any read+write, over a shared, unscoped table under parallel workers must scope every call to its own fixture rows (an id/slug allowlist flag on the tool it drives). "Green alone, red in the full lane" for such a spec means look for a missing scope, not a flake to rerun past.**
- **Guard:** `publish-and-repin.mjs --only-tenants <slugs>`; `publish-and-repin.db.spec.ts`'s `runCli()` passes its own 3 fixture slugs on every call (report, preview, live apply).
  (Archived 2026-09-29 whole and verbatim to make room at cap for L-244..L-248: zero or one outside
  citation and a shipped guard named in the entry; lead-directed, #2731's compaction still pending.)

### L-233 · 2026-09-27 · security · a role check is not an ownership check (#2386, SA-429, train B)

- **Symptom:** the DRIVER branch of `updateOrderItems` checked only `role === "DRIVER"` — any driver in the tenant could edit any order's items, not just orders on their own active run.
- **Root cause:** the branch was written assuming the role check was the whole authorization decision; no assignment/ownership predicate existed at all, and the gap is easy to miss because the code "looks done" (it correctly 403s the wrong role, just not the wrong instance).
- **Lesson:** **For a tenant-scoped, role-gated write path, "the role is correct" and "this principal is entitled to touch this specific resource" are two separate checks. A new role-gated branch needs an explicit resource-ownership assertion — re-derived from the resource's own foreign-key chain, never a denormalized shortcut field — written and tested as its own predicate, run before any other guard AND re-checked under the row lock.**
- **Guard:** `orders/driver-edit-access.ts`'s `assertDriverMayEditOrder` (follows `order.routeRunStopId → RouteRunStop → RouteRun`, never `order.routeRunId` directly); called first in `updateOrderItems`, before the cancelled-order check, and again under the Order `FOR UPDATE`. `driver-edit-access.spec.ts`, `driver-edit-access.db.spec.ts`.
- **Recurred 2026-09-27 (train D, #2398/#2391, SA-434):** the SAME predicate was missing (or independently reinvented weaker) at two MORE call sites reachable by the DRIVER role: `orders.service.ts`'s `changeStatus()` had no check at all, and `change-requests.service.ts`'s `resolve()` checked only `order.routeRun.driverId` with no run/stop status. The fix reused `assertDriverMayEditOrder` verbatim rather than writing a third bespoke check. Confirms the lesson generalizes beyond the one endpoint it was first found on: audit EVERY role-gated write path reachable by the same role, not just the one a report named.
  (Archived 2026-09-29 whole and verbatim to make room at cap for L-244..L-248: zero or one outside
  citation and a shipped guard named in the entry; lead-directed, #2731's compaction still pending.)

### L-239 · 2026-09-28 · domain · a guarded destructive write: lock, then read, then compare-and-set (#2566, #2584, #2594, #2607)

- **Symptom:** customer deletes destroyed issued/paid invoices, money records and delivery
  history; `updateTenantClass` booked its BillingEvent from a read taken before its lock; an
  insert landing after the last read turned the final delete into a 500.
- **Root cause:** deciding reads taken before the lock (or only outside the transaction), deletes
  keyed on the parent id alone, and table lists that differed between the guard and the delete.
- **Lesson:** **For a destructive or money-booking write gated on business state: take the row
  lock, read the deciding state AFTER it, make each destructive statement a compare-and-set that
  expects the guarded row set and throws 409 on a mismatch, drive the pre-flight, the in-tx
  re-check and every delete from ONE list of protected tables, and map a late insert's FK
  violation to the same 409. A pre-flight outside the transaction is UX, not protection.**
- **Guard:** `customers/customer-delete-preflight.ts` (`assertNoBlockingInvoices`,
  `readInvoicesAssertingNoneBlocking`, `deleteNonBlockingInvoicesCas`, `deleteMoneyRecordCas`,
  `deleteCustomerRowsFkRaceAs409`); `customer-delete-race-2558.db.spec.ts` (a real second
  connection), `customer-delete-money-records-2587.db.spec.ts`,
  `customer-delete-fk-race-2572.db.spec.ts`; `common/update-tenant-class-ledger.db.spec.ts`.
  Cf. [[L-217]], [[L-221]].
  (Archived 2026-09-29 whole and verbatim to make room at cap for L-244..L-248: zero or one outside
  citation and a shipped guard named in the entry; lead-directed, #2731's compaction still pending.)

### L-232 · 2026-09-27 · domain · a calendar-day field keeps the client's literal day, never a re-derived one (#2249, train B)

- **Symptom:** `invoices.service.ts` stored `new Date(dto.issueDate)` raw, so a client datetime with a time component or offset crossing a UTC day boundary (e.g. `23:30-04:00`) silently landed one day later — breaking the UTC-midnight symbolic convention that statements, the regulated report and sales-facts buckets all assume.
- **Root cause:** the field is a day-granular calendar stamp, not a real instant, but the write path treated the client's string as an instant and let the day move with it. An earlier version made it worse by re-reading in the tenant timezone.
- **Lesson:** **A DTO field documented or consumed as a calendar day (statements, invoices, schedules) must be normalized at the write boundary through a literal first-10-characters day extractor — never `new Date(rawString)` directly, and never re-derived from a timezone. A shape that names no real day is a 400, checked before anything else is read.**
- **Guard:** `common/calendar-date.ts`'s `calendarStampFromInput`/`issueDateStamp`, called as `InvoicesService.create()`'s first statement; `calendar-date.pins.spec.ts`, `invoice-issue-date-b2197.db.spec.ts`. Cf. the F25 calendar-date convention (archived L-047) — this is the same house rule recurring at a new call site.
  (Archived 2026-09-29 whole and verbatim to make room at cap for L-244..L-248: zero or one outside
  citation and a shipped guard named in the entry; lead-directed, #2731's compaction still pending.)

### L-225 · 2026-09-26 · domain · a display fix proven on one screen must become a shared helper, or sibling screens reproduce the same bug (B653, B757-B759)

- **Symptom:** the invoice-detail screens' qty/unit-label formatting bug (#1275) reappeared,
  unfixed, on both order-detail screens (web's `OrderLineItemsTable`, mobile's operator and
  customer order detail) — each had hand-formatted a boxed line's qty text inline instead of
  reusing the already-proven fix, so a `unitLabel`'d line (Case, Pallet) still showed a bare
  boxes/pieces split and a factor-1 unit line skipped unit display entirely.
- **Root cause:** the first fix landed as inline logic on the screen it was reported against,
  not as a shared helper — nothing forced every OTHER screen rendering the same kind of line to
  pick it up, so each sibling screen kept its own copy of the original bug.
- **Lesson:** **When a display/formatting bug is fixed on one screen, extract the fix into a
  shared helper and audit every sibling screen rendering the same data shape for the same bug —
  a proof against one screen is not a proof against its copies.**
- **Guard:** `apps/*/lib/invoice-line-display[.ts]`'s `usesUnitDisplay`/`invoiceLineQtyText` is
  now the one qty-text formatter, imported by all four affected screens; a `describe.each` wiring
  test (`order-detail-unit-display-wiring.test.ts` / its web equivalent) pins the same import and
  condition across every one of them.
  (Archived 2026-09-29 whole and verbatim to make room at cap for L-244..L-248: zero or one outside
  citation and a shipped guard named in the entry; lead-directed, #2731's compaction still pending.)

## Archived 2026-09-30 — headroom for L-249 (windows 9+11 bookkeeping)

### L-219 · 2026-09-26 · security · judge a DB-target guard by how the DRIVER parses the URL (D-03)

- **Symptom:** a local-only DB guard checked `new URL(url).hostname`, so `…@localhost/x?host=prod` passed the guard while the pg driver dialled prod.
- **Root cause:** the guard and the driver parsed the same string differently (`?host=`, `hostaddr`, `service`, multi-host lists, sockets, an encoded `?` in the database name).
- **Lesson:** **A safety guard on a connection string must parse it the way the DRIVER does (pg-connection-string), then dial the vetted explicit fields, never the raw string it just approved.**
- **Guard:** `scripts/lib/local-db-target.cjs` and its bypass-list spec (`local-db-target.spec.ts`).
  (Archived 2026-09-30 whole and verbatim to make room at cap for L-249: zero outside citations and a
  shipped guard named in the entry; landing-coordinator bookkeeping, lead-directed.)

## Archived 2026-10-01 — headroom for L-251..L-253 (lessons PR)

### L-238 · 2026-09-28 · domain · an undefined key in a Prisma `where` is dropped, widening the match (#2573)

- **Symptom:** a per-line CANCEL/DELETE edit with no line id built `{ id: undefined, orderId }`;
  Prisma dropped `id`, so the write matched every line of the order.
- **Root cause:** Prisma treats an `undefined` filter value as "no condition", not "match
  nothing", so a missing value silently widens a narrowing `where`.
- **Lesson:** **Never build a narrowing `where` from an optional value. Refuse the missing value
  before the query (a 400/404), and scope every targeted write by the key AND its parent
  (`{ id, orderId }`), so a hole in the scope can only fail loudly, never widen.**
- **Guard:** `orders/order-line-removal.ts` (`writeLineRemoval`, `assertRemovalsNameALine`),
  `order-line-removal.spec.ts`, `order-line-removal.db.spec.ts`.

### L-221 · 2026-09-26 · domain · retry a whole idempotent tx on a conflict through ONE shared predicate (SA-269)

- **Symptom:** none observed in production: a design rule set by SA-269/SA-340 when #2152 added a transaction retry, so callers would not each invent their own conflict test.
- **Root cause (of the risk):** the conflict shapes differ across Prisma and pg (40001, 40P01 in every Prisma/pg shape, P2034, TransactionWriteConflict), so a per-caller classifier matches a subset or retries a business error.
- **Lesson:** **Retry the WHOLE transaction (each attempt re-takes its first lock) on a write conflict, classified by one shared predicate (`common/tx-retry` `txConflictState`). An HttpException is never a conflict.**
- **Guard:** `REG-SA269-1/2/3` in the tx-retry specs.

### L-235 · 2026-09-27 · tooling · a tsconfig that excludes specs also switches off the test runner's type-check (#1315, B806)

- **Symptom:** a spec fixture built with the wrong shape (#1286's `taxNone = () => 0`) reached CI
  green; once #1315 finally compiled the api specs, ~7,000 spec type errors surfaced, 6,328 of
  them masked by one wrongly typed mock factory (`createMockPrisma`).
- **Root cause:** `apps/api/tsconfig.json` excluded `*.spec.ts` from `check-types`, and ts-jest
  (`isolatedModules`, transpile-only) read the same config, so neither gate type-checked a spec —
  each assumed the other did.
- **Lesson:** **When a type-check config excludes tests, find which gate type-checks them instead;
  a transpile-only test runner (`isolatedModules`, SWC, babel) checks nothing. If no gate does,
  add one — ratchet an existing error count down (shrink-only baseline) rather than wait for
  zero.**
- **Guard:** api `check-types` runs `scripts/check-types-ratchet.mjs` over src + specs (src
  zero-tolerance, per-spec counts in `check-types.spec-baseline.json`, which only
  `--lower-baseline` moves); `scripts/lib/check-types-ratchet-core.mjs` refuses a
  `// @ts-nocheck` spec (`isNoCheckFile`).
  (Archived 2026-10-01 whole and verbatim to make room at cap: L-238 has one outside citation that still resolves and its guard specs; L-221 is guarded by REG-SA269-1/2/3; L-235 is guarded by check-types-ratchet.mjs; landing-coordinator bookkeeping, lead-directed.)
  (Archived 2026-10-02 whole and verbatim to make room at cap: L-236 is guarded by products/product-image-keys.ts and its spec, L-245 by scripts/lint-migrations.mjs, L-249 by import-invoice-money-2190.spec.ts; all three had zero outside citations; landing-coordinator bookkeeping, lead-directed.)
  (Archived 2026-10-02 whole and verbatim to make room at cap: L-248 is guarded by round4 in packages/pricing with golden.spec.ts and component-price.spec.ts, L-237 by common/after-commit.ts, after-commit.spec.ts and the emit-after-commit tripwire; one and two outside citations that still resolve; landing-coordinator bookkeeping, lead-directed.)

### L-251 · 2026-10-01 · domain · dropping a double-counted term means re-proving every remaining bound covers DERIVED inputs (B960, #2986)

- **Symptom:** once the order pool became the one source for itemless refund lumps, `create()`'s own-invoice line check still ran the per-invoice legacy term and over-refused; skipping it exposed that the qty bound applied only to rows where the operator TYPED a qty, so an amount-only credit row (derived qty) escaped the product's pieces cap when lines of one product carried different prices.
- **Root cause:** the removed term had been covering the derived-qty case implicitly; the bound that remained keyed on "explicit qty".
- **Lesson:** **When you remove one term to stop a double-count, list every input the old term bounded and re-prove that each remaining bound covers DERIVED inputs too (amount-only rows, defaults, unit conversions), not just typed ones; bind qty always, on the one unit axis.**
- **Guard:** `credit-notes/own-line-pool-b960.spec.ts` (skip-legacy with the pool active, derived qty binds in pieces); cf. [[L-167]], [[L-222]].

### L-252 · 2026-10-01 · testing · a test of host-dependent behaviour proves the host condition and asserts what the host cannot change (B954, B950)

- **Symptom:** a PDF date spec was red on the UTC CI runner but green on a west-of-UTC dev host (its own vacuity guard "the host is west of UTC" caught it); a webhook flood spec asserted every client read a 401 and failed deterministically on macOS, where some clients saw EPIPE or ECONNRESET.
- **Root cause:** both asserted an observation the host controls: V8 caches the process timezone at first Date use, so setting `process.env.TZ` inside a Jest worker is unreliable; whether a client reads a response from a socket the server closed first is OS- and timing-dependent.
- **Lesson:** **Run the host-dependent code in a CHILD process with the environment set (`TZ`) and keep a vacuity guard that proves the condition. For network security and resource properties assert on the SERVER (status sent, handler work run, bytes read) and count a client reset after an early response as a rejection; never require a client to read a response from a connection the server closed first. A spy keyed on `socket.localPort` misses responses on destroyed sockets; key on `server.address().port`.**
- **Guard:** `common/pdf-date.spec.ts` (child process, `TZ=America/Los_Angeles`, vacuity guard); `apps/control/test/wp7-security.spec.ts` (server-side spy, forced-reset test, over-cap test, mutation-proven).
  (Archived 2026-10-04 whole and verbatim to make room at cap: L-251 is guarded by credit-notes/own-line-pool-b960.spec.ts, L-252 by common/pdf-date.spec.ts and its child-process vacuity guard; each had one outside citation (the register's own _meta.json note) that still resolves; window 1 bookkeeping.)

### L-253 · 2026-10-01 · process · a public CI window closes on state, never on a reply (a lead restart stranded one)

- **Symptom:** the lead session restarted mid-window (17:22Z to 17:50Z) and the repo stayed public until the coordinator flipped it about five minutes before the watchdog's deadline, because the close routine was waiting for the lead's go.
- **Root cause:** closing a window was gated on a reply instead of on the watchdog deadline and the deploy state.
- **Lesson:** **The window owner starts the watchdog FIRST and closes on state: flip PRIVATE when the deploys are SUCCESS, or about five minutes before the deadline even if a deploy is still building (Railway keeps deploying privately), read the visibility back, then report. A lead outage neither extends nor blocks the close.**
- **Guard:** `scripts/visibility-watchdog.mjs` (flips private at its deadline with verified retries); the lead's 2026-10-01 rule (flip at about deadline minus five minutes and keep watching the deploy).

### L-255 · 2026-10-02 · tooling · a file on the size ratchet is checked by the api ratchet spec before every push that grows it, in any workspace

- **Symptom:** #2865's first Verify went red in a public window: `size-ratchet.spec.ts` reported `apps/mobile/components/NewOrderScreen.tsx` at 2637 lines (baseline 2560 + 25 headroom = 2585, +52 over). The window landed nothing; the extraction shipped as a re-pin (2535 lines).
- **Root cause:** the ratchet lives in the API workspace but caps web and mobile files too, so a mobile- or web-only local check never runs it.
- **Lesson:** **Before pushing a change that grows a ratcheted file, run `cd apps/api && npx jest -c jest.repo-truth.config.js size-ratchet` (or `npm run test:repo-truth -w apps/api`; a plain `npx jest` finds no tests, the spec is in the repo-truth config) or the full `npm run verify` and extract the new code into its own module in the same PR; never raise a baseline without the owner. Cf. [[L-215]], [[L-227]].**
- **Guard:** `apps/api/src/common/size-ratchet.spec.ts`, run by CI in the api `test:repo-truth` step.

### L-256 · 2026-10-02 · tooling · a master merge commit goes through lint-staged and reformats master's own files

- **Symptom:** finishing a conflicted merge of master into a PR branch with a plain `git commit` ran `prettier --write` over the staged files that came from master, so about 30 files that are not the PR's (handoff notes, `LEAD-LOG.md`, a data file) landed in the PR; the author compared two file lists of 57 and never compared 57 to the PR's own 27.
- **Root cause:** lint-staged formats every staged file, and in a merge commit master's files are staged too.
- **Lesson:** **Finish a conflicted merge by `git add`-ing ONLY the conflicted files, and after any master merge compare `git diff --name-only <master-parent> HEAD | wc -l` with the PR's own count (own set = `git diff --name-only <old-base> <pre-merge-tip>`). Restoring from the master parent is the repair, and a plain commit re-runs prettier and undoes it. Hand-kept notes are listed in `.prettierignore` (#3055).**
- **Guard:** `.prettierignore` (#3055, hand-kept notes and generated files); the file-count comparison.
  (Archived 2026-10-05 whole and verbatim to make room at cap: L-253 is guarded by scripts/visibility-watchdog.mjs, L-255 by apps/api/src/common/size-ratchet.spec.ts, L-256 by .prettierignore; each had zero outside citations.)

### L-259 · 2026-10-04 · security · a guard and the write it protects share ONE normalized value; one allowlist drives every copy of a field set (#3191, #3190)

- **Symptom:** an admin-protection check compared the raw request value while the stored value was normalized (trim, case), so a padded or re-cased value slipped past the guard yet wrote the same account, or a harmless edit was refused. Separately, a customer-facing write body and its read filter each kept a hand-typed field list that drifted apart.
- **Root cause:** the guard, the changed-field test and the write each normalized (or did not) on their own. Two hand lists of the same fields are two sources of truth; patching one list left the other open.
- **Lesson:** **Normalize an identity input once, then feed that single value to the guard, the changed-field comparison, the write and every side effect. Derive a field-restricted DTO and its read filter from one allowlist const (PickType over it), never a second list.**
- **Guard:** `customers/customers.self-service-allowlist.spec.ts` (body type and filter both from `SELF_SERVICE_FIELDS`) and the users service specs for #3191; the normalization lives in one block in `users.service.ts`.
  (Archived 2026-10-05 whole and verbatim to make room at cap: L-259 is guarded by customers/customers.self-service-allowlist.spec.ts and the users service specs, with no citation outside the code-map bookkeeping.)

### L-261 · 2026-10-05 · deploy · the API never value-imports `@routeflow/types`: its runtime constants are API literals pinned by a parity spec (#3199)

- **Symptom:** #3199 needed the fleet module keys the web already shares; the obvious `import { FLEET_MODULE_KEYS } from "@routeflow/types"` type-checks and passes ts-jest, yet `node dist/main.js` cannot load the raw TypeScript entry and the whole API would fail to boot.
- **Root cause:** `@routeflow/types` ships `.ts` with no build step and `nest build` does not bundle workspace packages, so a value import emits a runtime `require` that only production boot exercises; the green tsc and ts-jest runs are what make the shortcut look safe.
- **Lesson:** **In `apps/api` use `import type` from `@routeflow/types` only. A constant the API needs at runtime is its own literal in `apps/api/src`, set-equal-pinned to the shared one by a parity spec (`FLEET_KEYS` against `FLEET_MODULE_KEYS`); a new shared constant ships with its parity spec or not at all.**
- **Guard:** `apps/api/src/common/no-runtime-workspace-imports.spec.ts` (fails on any value import, require or dynamic import of the package) and `apps/api/src/billing/fleet-keys-parity.spec.ts`.
  (Archived 2026-10-06 whole and verbatim to make room at cap: L-261 is guarded by apps/api/src/common/no-runtime-workspace-imports.spec.ts and apps/api/src/billing/fleet-keys-parity.spec.ts, with no citation outside the code-map bookkeeping.)

### L-260 · 2026-10-04 · domain · a missing stored money value is "not provable", never a fabricated 0 (B1030, #3135)

- **Symptom:** an invoice edit could store a discount above the subtotal (a negative total). The first guard exempted "legacy" rows by comparing against stored totals, and a row with missing totals read as 0 and was exempted too.
- **Root cause:** the not-worse legacy exemption coerced an absent subtotal or total to 0, so unknown old state looked like a provably insane one and the edit passed.
- **Lesson:** **When a rule is relaxed by comparing to the stored value, a missing or non-numeric stored value returns "unknown" (undefined) and the check runs strictly; coercing it to 0 turns the relaxation into a bypass. An absent optional amount (discount) may default to 0; an absent required one may not.**
- **Guard:** `storedInvoiceTotals` returns undefined for missing or non-finite totals; pinned by the money-invariants util spec and the invoices update specs (#3135).
  (Archived 2026-10-06 whole and verbatim to make room at cap: L-260 is guarded by apps/api/src/common/money-invariants.util.spec.ts (storedInvoiceTotals) and the invoices update specs, with no citation outside the code-map bookkeeping.)

### L-242 · 2026-09-28 · domain · never key a UI draft or map by a nullable id (B889, #2709)

- **Symptom:** mobile buyer edit-items keyed its draft by `productId`. The seller's custom lines
  (`productId` null) collapsed into one "Product" row, and Save sent `productId: null`, which the
  server silently ignored.
- **Root cause:** a draft keyed by a nullable id: every null collides on one key, and the null class
  is not a real member of the keyed set.
- **Lesson:** **Never key a UI draft or map by a nullable id. Key on the non-null identity and skip or
  segregate the null class explicitly, mirroring web's established filter and the server's own
  definition (`isUnlisted = !productId`).**
- **Guard:** #2709's pins in `apps/mobile/__tests__/buyer-edit-items-custom-lines.test.ts`
  (`isCustomLine` skips seller custom lines in `hydrateBuyerDraft`).
  (Archived 2026-10-06 whole and verbatim to make room at cap: L-242 is guarded by apps/mobile/__tests__/buyer-edit-items-custom-lines.test.ts (isCustomLine in hydrateBuyerDraft), with no citation outside the code-map and bug-history bookkeeping.)

### L-143 · 2026-09-15 · domain · B421 (credit-applied vs paid, full fix)

- **Symptom:** a CREDIT_NOTE-method payment (`status: PAID`) rendered/counted as cash everywhere
  a "Paid"/"received" figure was shown — invoice totals, PDF, buyer portal, mobile, every
  bookkeeping cash-flow figure.
- **Root cause:** the one shared confirmed-payment predicate answered "is this confirmed"
  (status), necessary but not sufficient for "is this cash" — nothing distinguished the two
  questions, so every consumer answered both with the same number.
- **Lesson:** **A "paid"/"received" DISPLAY figure is cash-only (excludes CREDIT_NOTE; ADVANCE
  stays in, since its application is the only place cash is ever recorded) — but
  balance/status/outstanding figures keep the FULL confirmed total, since a credit note or
  advance genuinely settles what's owed. Two questions, two filters, ONE shared predicate.**
- **Guard:** `@routeflow/pricing`'s `splitConfirmed`/`resolveConfirmedAmounts`/
  `RECEIVED_METHOD_FILTER`/`CASH_METHOD_FILTER` are the one implementation api/web/mobile import
  — never re-derive either filter at a second site.
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-143 is guarded by the shared `@routeflow/pricing` payment predicates that api, web and mobile import; least-cited and fully guarded.)

### L-263 · 2026-10-05 · tooling · a plain `npm ci` rewrites the SHARED `core.hooksPath`, silently switching off hooks in other worktrees (#3199)

- **Symptom:** after a worktree ran `npm ci`, a push from another worktree ran no pre-push verify at all and #3199 went out unverified; nothing printed, git treats a missing hooks directory as "no hooks".
- **Root cause:** `prepare` runs `husky`, which sets `core.hooksPath = .husky/_` (relative) in the one repo config every worktree shares; a worktree without its own `.husky/_` then has no hooks, instead of the absolute fleet shim. A one-time restore at session start does not hold: any later `npm ci` in any worktree resets it.
- **Lesson:** **Install a worktree with `npm ci --ignore-scripts` and build `packages/*` by hand; after ANY `npm ci` or `npx husky`, and before every push, run `git config core.hooksPath` and restore the absolute shim (`git config core.hooksPath <main checkout>/.git/husky-shim/_`) if it reads `.husky/_`. A push that printed no verify output did not verify.**
- **Guard:** `scripts/check-git-hooks.mjs` (the SessionStart `--warn` line and the first step of `npm run verify`); the fleet shim of [[L-254]].
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-263 is guarded by `scripts/check-git-hooks.mjs` (the SessionStart `--warn` line and the first step of `npm run verify`); least-cited and fully guarded.)

### L-180 · 2026-09-16/22 · tooling · npm/dir junctions across worktrees are unsafe near git worktree ops (recurred: 2026-09-22)

- **Symptom:** (a) after `git worktree move`, invalid-hook-call errors and mangled Jest paths;
  (b) a scratch worktree junctioned to a SIBLING's `node_modules` (to dodge `npm install` under
  disk pressure), then `git worktree remove --force` on the scratch tree cascaded a recursive
  delete through the junction, wiping the sibling's `node_modules` and ~2,388 tracked files.
  RECURRED 2026-09-22: a PC reviewer agent's own worktree-cleanup `git worktree remove --force`
  followed the SAME shape into the main checkout's `node_modules/@routeflow/*` links (which
  point back into `apps/` and `packages/`), deleting 2,814 tracked files there.
- **Root cause:** Windows npm junctions are absolute-path reparse points, invisible to git and
  not junction-aware to a naive recursive delete — `worktree move` leaves one pointing at the OLD
  path forever; `worktree remove --force`/`rm -rf` walks THROUGH one into its real target.
- **Lesson:** **Never let a junction outlive the git worktree op around it. After
  `git worktree move`, treat `node_modules` as stale — `npm ci` (+ `prisma generate` for
  apps/api) at the final path. Before removing/recursively deleting ANY worktree, prove no
  junction remains (`dir /AL` or check `LinkType`), then unlink each one individually with
  `cmd /c rmdir <link>` (no `/s`, which recurses through it) — never a bare `rm -rf`/
  `--force` on a tree that might still hold one. Best: never junction `node_modules` between two
  DIFFERENT live worktrees — the disk saved isn't worth the blast radius, and reviewer/audit
  agents (whose job is to read, not build) should run read-only against the target checkout with
  no worktree of their own at all.**
- **Recurred 2026-10-03:** a reviewer's `cmd /c rmdir` of its `node_modules` junction was blocked by the harness, and the following plain `git worktree remove` still deleted THROUGH the junction, emptying the builder's live install (restored with `npm ci`). If a junction cannot be removed, NEVER remove the worktree: leave it and report the path. Better, reviewers do not junction into a builder's live install at all.
- **Guard:** still none automated after two incidents — the proposed pre-remove check (refusing
  `git worktree remove` while a junction exists under the tree, or a post-move check comparing a
  junction's target to cwd) has not been built either time. Interim guard until it is: reviewer
  agent prompts/instructions carry the read-only, no-worktree rule explicitly. Recovery from a
  hit: `git ls-files --deleted -z -- <dirs> | xargs -0 git restore --`, then confirm
  `git ls-files --deleted` is empty and diff clean before resuming any work in that checkout.
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-180 is fully guarded (still none automated after two incidents — the proposed pre-remove check (refusing   `git worktree remove` while a junction exists under the...); least-cited.)

### L-206 · 2026-09-18 · tooling · a test that pins a literal from another workspace's prose is an invisible cross-workspace coupling

- **Symptom:** `docs-truth.spec.ts` (in `apps/api`) hardcoded the lessons-register byte cap as a
  second literal, mirroring `.claude/lessons/_meta.json`'s value. Editing that JSON file (a
  docs-only change in a different part of the repo) broke this API-workspace spec and took CI
  down repo-wide — nothing signalled that an unrelated API test would fail.
- **Root cause:** a test asserting "doc X says N" by hardcoding N itself creates a coupling
  invisible from either side — the doc's author has no reason to grep `apps/api` before editing
  a `.claude/` config file, and the test's author has no reason to expect the doc to ever
  change.
- **Lesson:** **A test that pins a literal sourced from a prose document or config file elsewhere
  in the repo must read that value at test time, never re-type it as a second hardcoded literal —
  and because of this, a "docs-only" change is NOT exempt from the full verify chain whenever it
  touches a value some other workspace's test might have pinned. Grep for the literal itself
  (not just the file) across every workspace before treating a docs edit as safe to skip CI on.**
- **Guard:** `docs-truth.spec.ts` now reads `_meta.json.maxBytes` dynamically (#889); no repo-wide
  grep-for-pinned-literals check exists — propose one in the docs-only-push exemption logic.
- Renumbered from L-199: an unrelated "dead CSS" lesson landed on master at that id via #909.
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-206 is fully guarded (`docs-truth.spec.ts` now reads `_meta.json.maxBytes` dynamically (#889); no repo-wide   grep-for-pinned-literals check exists — propose one...); least-cited.)

### L-124 · 2026-09-13 · domain · cron sweep silently dropped null-tenant orders

- **Symptom:** a cron grouped pending orders by `(customerId, tenantId)` and filtered on
  group-count > 1; a customer with one real-tenant order and one legacy null-tenant order
  produced two separate one-row groups, both filtered out before the null-tenant branch ever
  ran — nothing merged, nothing logged.
- **Root cause:** the null-tenant warn lived only inside the per-group loop, downstream of the
  count filter, so a lone null-tenant row beside a lone real-tenant row for the same customer
  was invisible to both the merge and the log.
- **Lesson:** **A cron or bootstrap entry point has NO ambient tenant: group the work by
  tenantId first and run each group inside `tenantCtx.run(tenantId)`; `forTenant()` silently
  returns the unscoped client otherwise. Rows without a tenant must be skipped AND counted,
  never dropped silently.**
- **Guard:** `REG-B323` — a dedicated unscoped groupBy on null tenantId runs alongside the main
  query and counts every null-tenant customer regardless of their real-tenant group's count;
  the sweep's return shape carries the count as `skipped`.
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-124 is fully guarded (`REG-B323` — a dedicated unscoped groupBy on null tenantId runs alongside the main   query and counts every null-tenant customer regardless...); least-cited.)

### L-195 · 2026-09-17 · deploy · landing a stale branch reverted #861's live fix (#862)

- **Symptom:** landing PR #862 silently reverted a live P1 fix from #861 that had merged after
  #862's branch was cut and never rebased — both PRs touched the same file in non-overlapping
  regions.
- **Root cause:** the landing computed a raw diff between #862's stale branch and current master
  to isolate "its own changes" — but since #861's hunk exists on master and NOT on #862's stale
  branch, that raw diff read #861's own fix as a REMOVAL belonging to #862 and applied it as one.
  A byte-identity check against the stale branch can't catch this either, since the stale
  content IS what's wrong.
- **Lesson:** **A landing diff meant to isolate "this PR's own changes" must be taken against
  the branch's OWN MERGE-BASE, never against current master directly. Whenever two in-flight
  PRs touch the same file, diff them against EACH OTHER for overlapping regions first. A
  post-deploy visual check is not a correctness check — verify the actual computed state, not a
  screenshot that can look right for the wrong reason.**
- **Guard:** the merge session's live post-deploy verification caught this one, plus the
  pre-existing e2e T13 opacity assertion. Propose: the landing tool diffs against
  `git merge-base <branch> master`, never `master` directly, and warns when two open PRs' diffs
  touch the same file.
  (Archived 2026-10-07 whole and verbatim to make room at cap: L-195 is fully guarded (the merge session's live post-deploy verification caught this one, plus the   pre-existing e2e T13 opacity assertion. Propose: the landing t...); least-cited.)

### L-212 · 2026-09-21 · testing · a Playwright selector keyed to a responsive utility class rots silently (B620)

- **Symptom:** the boxed-proration e2e spec's line-total reader matched nothing and reported
  nothing — a selector that matches zero elements raised no error.
- **Root cause:** the selector was keyed to a layout utility class (`span.w-16`); a later UI
  change (#946) replaced it with a breakpoint-prefixed variant (`sm:w-16`), so the literal class
  no longer existed and the query silently returned an empty set.
- **Lesson:** **Never select by a layout or responsive utility class — a breakpoint prefix added
  later makes the selector match nothing with no error. Select by `data-testid`, which no styling
  change can rename.**
- **Guard:** #1133 (b8765689) added `data-testid="line-total"`; spec 13's `readLineTotal` reads it
  via `getByTestId`.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-212 is fully guarded (#1133 (b8765689) added `data-testid="line-total"`; spec 13's `readLineTotal` reads it via `getByTestId`.) and is among the least-cited active entries.)

### L-209 · 2026-09-19 · process · read the shared review channel immediately before every merge

- **Symptom:** three PRs were squash-merged on green CI plus an in-session review while an
  independent reviewer had already posted a ship-after-fixes verdict with blockers on the shared
  coordination issue minutes earlier. The blockers (a prod E2E gate that goes red on unseeded
  fixtures, a script that sent live-tenant addresses to a third party before its test-tenant
  gate, a vendor verdict accepted without checking its inferred components) landed on master and
  needed fix-forward PRs plus a manual prod re-seed.
- **Root cause:** the merge gate checked CI plus one commissioned review, not the channel where
  independent reviews are posted — a green CI cannot see a blocker that lives in prose.
- **Lesson:** **A merge gate must include a fresh read of the shared review channel for that
  specific PR — re-fetch it and filter for REVIEW / BLOCKED / HOLD lines naming the PR,
  immediately before `gh pr merge`, not once at window open. Any unresolved blocker line, or a
  REVIEW line newer than the last commit reviewed, holds the merge.**
- **Guard:** landing-coordinator routine step "read the coordination issue for REVIEW lines on
  this PR" before each merge (no code guard).
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-209 is fully guarded (landing-coordinator routine step "read the coordination issue for REVIEW lines on this PR" before each merge (no code guard).) and is among the least-cited active entries.)

### L-170 · 2026-09-16 · domain · #743 fix round F3 (roundMoney before comparison)

- **Symptom:** a fully-settled invoice rendered a red "Balance Due $0.00" badge instead of the
  green paid state — the number was right but its color-coding read non-zero.
- **Root cause:** the balance summed three independently-derived floats before subtracting from
  total; the color-coding ran on that raw sum, where a sub-cent float remnant survives `Math.max`
  and still reads non-zero. `roundMoney` was applied only at display-formatting time.
- **Lesson:** **`roundMoney` must wrap a sum of independently-derived floats BEFORE the value
  drives any comparison or branch — color-coding, `>0` checks, conditional rendering — never
  only where it's formatted for display.**
- **Guard:** `invoices.service.ts`'s two `balanceDue` sites and the PDF template now wrap in
  `roundMoney()` before the comparison. Also fixed at `customers.service.ts`'s
  `applyAdvancePaymentToInvoiceLocked` (#814), same class.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-170 is fully guarded (`invoices.service.ts`'s two `balanceDue` sites and the PDF template now wrap in `roundMoney()` before the comparison. Also fixed at `customers.service.ts`'s `applyAdvancePaymentToInvoiceLocked` (#814)) and is among the least-cited active entries.)

### L-241 · 2026-09-28 · process · text with backticks goes through a quoted heredoc to a file, never an unquoted heredoc or --body "…" (#2707)

- **Symptom:** a lane wrote a PR body through an unquoted heredoc (`<<EOF`). The shell ran the
  backticked commands in the text, including an owner-only `railway run … audit-tenant-entitlements.mjs`,
  which was stopped only by a missing CLI on that machine (MacBook, #2707; no damage).
- **Root cause:** shell command substitution runs inside an unquoted heredoc and inside a
  double-quoted `--body "…"`, so any backticked command in prose is executed, not quoted.
- **Lesson:** **Any PR, board or brief text that contains backticks is written with a QUOTED heredoc
  (`<<'EOF'`) or the file-write tool to a file, then passed as `--body-file` / `gh … -F body=@file`.
  Never interpolate such text into a command line.**
- **Guard:** the lane brief rule (write bodies to a file first); production commands are owner-run on
  the Mac mini only, with no railway CLI or link on the MacBook.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-241 is fully guarded (the lane brief rule (write bodies to a file first); production commands are owner-run on the Mac mini only, with no railway CLI or link on the MacBook.) and is among the least-cited active entries.)

### L-222 · 2026-09-26 · domain · a line's unitPrice and unitsPerBox are ONE denomination (SA-330)

- **Symptom:** a rolled-over next-delivery line was split and priced at the LIVE product pack, so after a repack it was re-split and re-priced from the source line.
- **Root cause:** the copy carried the price without its pack, or the pack without its price; a live price converted to an old pack is a second pricing formula.
- **Lesson:** **When a line is copied, snapshot BOTH unitPrice and unitsPerBox or neither. Carrying the pack with a live price under-bills after a repack; converting a live price to an old pack is refused.**
- **Guard:** `next-delivery-pack.db.spec.ts` (a repack with a price change, plus an AT_STOP vs NEXT_DELIVERY parity pin).
- **Recurrence (2026-09-30, #2781):** the PO receive path read the LIVE product pack while the detail
  screen used `linePack`; web modal, mobile form and API now all resolve the stored pack through `linePack`.
- **Recurrence (2026-10-01, B965/B967/B969, #2988):** every quantity crossing a money door carries its unit axis (boxes, pieces, or the order line's own unit); mixed pack factors are converted ONCE at the boundary with one shared helper (`standardReturnPieces` / `poolPieces` / `toPiecesPool`) or refused (`RETURN_MIXED_UNIT_PRODUCT`), never summed raw (30 pieces on a 2-box x 12 plus a 12-piece line refunded $300 instead of $250; a box-unaware line under-refunds by the pack).
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-222 is fully guarded (`next-delivery-pack.db.spec.ts` (a repack with a price change, plus an AT_STOP vs NEXT_DELIVERY parity pin).) and is among the least-cited active entries.)

### L-228 · 2026-09-27 · process · a merge train must leave master's tree equal to the tree that was verified (train A)

- **Symptom:** a train of 14 PRs merged `--no-ff` and verified as one head (tree e98a41e8) was landed as a single squash; nothing but a deliberate check said the squash equalled what had been tested.
- **Root cause:** a squash-merge builds its own tree from the PR diff against the current base, so anything that moved on master after the train was built (or a hand-resolved conflict) changes what lands without changing what was verified.
- **Lesson:** **Land a train only after its head is verified and any hand hunk (import unions, ratchet rows) is confirmed against the merge-tree; after the squash, compare `git rev-parse origin/master^{tree}` with the verified tree and stop on any difference.**
- **Guard:** the train PR body states the expected tree; the landing coordinator runs the comparison (train A: master's tree equals e98a41e8, checked). Dropped PRs are named with their reason so they re-enter the next train. Cf. [[L-197]].
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-228: superseded by L-268 (the train is built off master and landed by rebase-merge, so master equals the verified tree) and guarded by the landing coordinator tree comparison.)

### L-246 · 2026-09-29 · process · a code-map stamp never goes inside a PR that gets squashed

- **Symptom:** a code-map `mappedSha` (or a sha in a landing bullet) written inside a PR that was then
  squash-merged named a commit that never reached master, so the map read as stale from the moment it
  landed and its cited sha resolved to nothing.
- **Root cause:** a squash merge replaces the branch's commits with one new commit; any sha a PR
  records about itself, or about its own branch, does not exist on master afterwards.
- **Lesson:** **Stamp `mappedSha` and cite shas only from the docs follow-up PR, and only shas that are
  already on master (the squash commit). Never write the PR's own head or a branch sha into the map.**
- **Guard:** Bookkeeping Option B (the code PR carries `Bookkeeping-Follow-Up: pending`; the follow-up
  cites the merged sha). No script yet: propose `git merge-base --is-ancestor <sha> origin/master`
  before any stamp.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-246: fully guarded by Bookkeeping Option B (the code PR carries `Bookkeeping-Follow-Up: pending` and the follow-up cites the merged sha), which is a standing rule in CLAUDE.md.)

### L-240 · 2026-09-27 · process · a board issue has a 2,500-comment cap; roll to a successor at ~2,300

- **Symptom:** the review board of record (#938) reached GitHub's 2,500-comment limit mid-window,
  and commenting on it was disabled. PASS verdicts and gate messages had nowhere to go until a
  successor (#2554) was opened, pinned and pointed at from every skill and script that named #938.
- **Root cause:** the board was a single ever-growing issue, and nothing tracked its comment count
  against GitHub's hard limit. The number was hardcoded in skills and in `fleet-status.mjs`.
- **Lesson:** **A long-lived coordination issue is a capped resource: GitHub stops accepting
  comments at 2,500. Watch the count and roll to a pinned successor at ~2,300, before the cap. Name
  the live board in one place (a constant or config) and have skills point at it; leave the old
  issue's comment links as history.**
- **Guard:** `fleet-lead/scripts/fleet-status.mjs` reads the board from one `BOARD_ISSUE` constant
  (env `FLEET_BOARD_ISSUE`), and `fleet-lead/SKILL.md` names #2554 as the live board. Proposed:
  `fleet-status.mjs` prints the board's comment count and warns at 2,300.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-240: guarded by `fleet-lead/scripts/fleet-status.mjs` (one `BOARD_ISSUE` constant) and `fleet-lead/SKILL.md`, which names the live board.)

### L-244 · 2026-09-29 · process · a merge reads every ruling posted after the last PASS, not only the PASS (#2678)

- **Symptom:** #2678 landed on a PASS that predated a binding fold ruling (SA-551a, #2554
  5867986094); the fold it required never shipped.
- **Root cause:** the merge decision read the PR's last PASS and stopped, so a later ruling on the
  same PR (a fold, HOLD or FAIL) was invisible to it.
- **Lesson:** **A PASS is only current until the next comment that names the PR. Before a merge, list
  every board comment that names the PR and was posted after its last PASS; an open fold, HOLD or
  FAIL blocks the merge.**
- **Guard:** the coordinator's pre-merge step (fleet-lead log entry 2026-09-29 #2678); no script yet.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-244: guarded by the coordinator's standing pre-merge step (list every board comment that names the PR after its last PASS), recorded in `.claude/skills/fleet-lead/references/LEAD-LOG.md`.)

### L-271 · 2026-10-07 · process · a train of several PRs runs check-types and every PR's specs on the combined tree before the push

- **Symptom:** squashing several PRs into one train, a later PR's guard spec failed because an earlier PR had added a new file the guard now covered; no single PR was red on its own.
- **Root cause:** each PR was verified alone against its own base, so a cross-PR interaction (a new file meeting another PR's guard or type) was invisible until the combined tree.
- **Lesson:** **Before pushing a train, run `check-types` and the specs of EVERY PR in the train on the combined tree, not only the last PR's; a later PR's guard can be violated by an earlier PR's new file.**
- **Guard:** the train's pre-push list names each PR's guard specs and `npm run check-types`; cf. [[L-228]], [[L-268]].
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-271: superseded by L-268 (the train is verified as ONE tree, with check-types and the specs run on the exact landing tree).)

### L-226 · 2026-09-27 · testing · a money fixture must be shaped by the production writer (#2274, #2245, #2305)

- **Symptom:** ledger and unit-line specs built rows by hand in shapes the writer never produces (credit overshoot legs the per-line and header caps would refuse; quantities not in base pieces), so they proved a state that cannot exist and could miss the one the writer can.
- **Root cause:** a hand-built fixture encodes the author's model of the writer, not the writer's output; the spec can only agree with the model (cf. [[L-220]]).
- **Lesson:** **Build every money or unit fixture with the production writer (or copy its exact shape: base-piece qty, `net + tax` amounts, the maps it stores). Before asserting an overshoot or edge state, confirm the writer can reach it; if only a downstream clamp stops it, test that clamp.**
- **Guard:** review checks each fixture against the writer's call site (train A: `credit-notes.service.ts` caps, `returns.service.ts` return maps); `regulated-ledger-price-correction.db.spec.ts` drives the real writers.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-226: guarded by `regulated-ledger-price-correction.db.spec.ts`, which drives the real writers, plus the writer-shaped fixtures in `line-composition.spec.ts`.)

### L-119 · 2026-09-13 · process · F38 round 4

- **Symptom:** an independent pre-merge review found a door quote collecting excise on cancelled
  and already-delivered lines — after three in-lane review rounds had passed that code.
- **Root cause:** the two halves of one money figure came from differently filtered line sets;
  each file read correctly alone, so the defect lived only in the seam between them.
- **Lesson:** **Both halves of one money figure must derive from ONE collection — pass the
  filtered array, never re-derive the filter at the second call site. A reviewer inside the lane
  is the wrong instrument for a seam; it takes an independent pre-merge pass to see across two
  files that are each individually right.**
- **Guard:** REG-B305 round 4 + the source pin `short-pick-category-tax.pins.test.ts`.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-119: guarded by REG-B305 round 4 and the source pin `short-pick-category-tax.pins.test.ts`, and the independent pre-merge pass is now the standing `pre-merge-review` gate.)

### L-159 · 2026-09-15 · domain · B421 (PDF + web-detail rounds, independent review)

- **Symptom:** a PDF template's fallback re-derived `totalPaid`/`creditApplied`/`advanceApplied`
  independently, each gated on its OWN `!= null` check — a caller passing an old,
  credit-inclusive `totalPaid` alone got the other two re-split from raw payments too,
  double-subtracting. A web page reinvented the identical bug independently right after.
- **Root cause:** three related figures each checked their own presence instead of sharing ONE
  gate, so a partially-precomputed payload silently mixed two inconsistent bases.
- **Lesson:** **When a fallback re-derives several related figures from raw data, gate ALL of
  them on ONE presence check, never per-field — a caller must get either the full precomputed
  set or the full re-derived set, never a mix.**
- **Guard:** `payment-predicates.ts`'s `resolveConfirmedAmounts(precomputed, payments)` and the
  web mirror both gate on one field's presence; each has a red-first regression test pinning
  the double-subtraction case.
  (Archived 2026-10-08 whole and verbatim to make room at cap: L-159: guarded by the red-first regression tests on `resolveConfirmedAmounts` in `packages/pricing/src/payment-confirmation.spec.ts` (the double-subtraction case) and its web mirror.)

### L-268 · 2026-10-06 · process · a merge train is built off master, verified as ONE tree, and rebase-merged so master equals the verified tree (W13 to W16)

- **Symptom:** landing N ready PRs one by one made each PR re-run CI against a moving master (the L-266 re-run for every PR), and a squash built its own tree, so what landed was never the tree that had been tested.
- **Root cause:** serial landing re-verifies every PR N times against a different base, and a squash-merge rebuilds the diff against the current base, so the verified tree and the landed tree can differ ([[L-228]]).
- **Lesson:** **Build `train/wNN` off master; per PR run `git merge --squash <exact sha>` and commit "<PR title> (#N)", asserting each commit's tree equals `git merge-tree --write-tree HEAD <sha>`. Run ONE CI on the exact landing tree (plus the DB lane on that tree when DB code is touched) and pass the bug-hunt gate (scan-signatures and the lead's cross-PR hunt) before merging. REBASE-merge the train PR, then `git diff train origin/master` must be empty; close the originals naming their master commits.**
- **Guard:** the train PR body states the expected tree and the empty diff is checked after the merge; a red run drops the culprit PR (its per-PR run names it), rebuilds and re-runs once. Cf. [[L-228]], [[L-266]].
  (Archived 2026-10-09 whole and verbatim to make room at cap: L-268: superseded by L-288 (trains merge with a merge commit, not rebase-merge); the empty-diff proof lives on in L-288's Guard.)

### L-279 · 2026-10-08 · testing · an undecorated DTO field is an own `undefined` key under ES2023 and the global pipe refuses it (B1224)

- **Symptom:** the New sale screen could not save: every `POST /orders/sell` returned 400 "property idempotencyKey should not exist", although the client never sends that field. Unit specs were green because they called the service and never ran the DTO through the pipe.
- **Root cause:** the api compiles to ES2023 (class-field define semantics), so an undecorated `idempotencyKey?: string;` is emitted as an own `undefined` property on every class-transformer instance, and the global `ValidationPipe` (`whitelist` plus `forbidNonWhitelisted`) rejects a key without a validator.
- **Lesson:** **A DTO property that carries no validator (an internal field the server sets in code) must be written `declare x?: T;` so no own key is emitted. Prove a new or changed DTO through the real global pipe options, not only through the service, and keep one guard that instantiates every exported DTO from `{}`.**
- **Guard:** `apps/api/src/common/dto-no-own-undefined-keys.guard.spec.ts` (every exported `*.dto.ts` class has no own undefined key without a validator) and `apps/api/src/orders/dto/create-sale.dto.pipe.spec.ts` (the exact `main.ts` pipe options accept a body without the key and still refuse a client-sent one).
  (Archived 2026-10-09 whole and verbatim to make room at cap: L-279: guarded by `apps/api/src/common/dto-no-own-undefined-keys.guard.spec.ts` (every exported `*Dto` field is covered); no outside citation.)

### L-285 · 2026-10-08 · security · a scoping argument is required, never optional (B1211, #3322)

- **Symptom:** a cross-tenant link was followed: the sellable-parent and buyer-visibility predicates took an optional tenant parameter, and every call site that forgot it silently lost the scope.
- **Root cause:** an optional scope parameter makes "no scope" a valid call, so the check disappears without an error at exactly the sites that omit it.
- **Lesson:** **Make a tenant (or other scope) parameter required in the type, throw (fail closed) at runtime when it is missing, and let the compiler list every site. Making the two predicates tenant-required surfaced 11 production sites plus the order-write gate, all fixed.**
- **Guard:** `apps/api/src/buyer/buyer-tenant-required.spec.ts`.
  (Archived 2026-10-09 whole and verbatim to make room at cap: L-285: guarded by `apps/api/src/buyer/buyer-tenant-required.spec.ts`; no outside citation.)

### L-266 · 2026-10-06 · process · a close/reopen CI re-run can replay a cached merge commit: read "Merge X into Y" in the run log before landing (#3223)

- **Symptom:** #3223's CI re-run after close/reopen went green, yet its checkout log read "Merge <head> into <an older master>": GitHub replayed its cached merge commit although `refs/pull/N/merge` already showed the new master as a parent.
- **Root cause:** a close/reopen re-runs against the cached merge commit; a fresh one is built only when master moves or a branch is pushed. The green run therefore proved the PR against the older master, not the one the landing rule allows. Related: [[L-198]] (`gh run rerun` replays the original merge ref).
- **Lesson:** **Before landing, read the run log's "HEAD is now at … Merge X into Y" line and require Y to be the master the landing rule allows. Close/reopen can replay a cached merge commit; a fresh one comes only from master moving or a push.**
- **Guard:** the landing script's merge-base check.
  (Archived 2026-10-10 whole and verbatim to make room at cap: L-266: guarded by the landing script's merge-base check; no outside citation.)

### L-277 · 2026-10-07 · domain · a scan resolves through the exact-code ladder, never `data[0]` of a fuzzy search

- **Symptom:** a scanned code added a different product, or a duplicate, because the first row of a contains-style search was taken as the match.
- **Root cause:** a fuzzy or prefix search returns several rows ordered by name; the first is not the product that owns the code.
- **Lesson:** **Resolve a scan through the exact-code ladder (SKU, barcode, exact code) and use a fuzzy hit only when it is the sole result and the user confirms it; an ambiguous hit opens a picker.**
- **Guard:** `products/scan-prefix-exact.db.spec.ts` and `CounterSaleScreen.scan.test.tsx`.
  (Archived 2026-10-10 whole and verbatim to make room at cap: L-277: guarded by `products/scan-prefix-exact.db.spec.ts` and `CounterSaleScreen.scan.test.tsx`; no outside citation.)

### L-278 · 2026-10-07 · domain · a queued lookup in front of a money action blocks the action until the queue drains

- **Symptom:** a counter sale was paid while a scan was still resolving, and the lookup's line landed after the total was taken.
- **Root cause:** scans resolve asynchronously one at a time, but Pay read the cart as it stood, not as it would be.
- **Lesson:** **Any async lookup that can add or change lines must disable the money action until its queue is empty, and the server must judge the tender against its own total, not the screen's.**
- **Guard:** `useCounterSaleScan` queue state gates Pay; `assertWalkInTenderCoversTotal` and its db spec.
  (Archived 2026-10-10 whole and verbatim to make room at cap: L-278: guarded by the `useCounterSaleScan` queue state gating Pay and `assertWalkInTenderCoversTotal` with its db spec; no outside citation.)

### L-274 · 2026-10-07 · tooling · a plain `npm ci` runs the root `prepare` (husky) and rewrites the SHARED hooksPath

- **Symptom:** after `npm ci` in a worktree, `core.hooksPath` (shared by every worktree) turned relative and later pushes ran without the fleet shim's checks.
- **Root cause:** the root `"prepare": "husky"` script runs on a plain `npm ci`, doing exactly what `npx husky` does: it rewrites the one repo-wide `core.hooksPath`.
- **Lesson:** **In a worktree install with `npm ci --ignore-scripts`, never a plain `npm ci`. After any install, reset the absolute shim path, print `git config core.hooksPath`, and run `check-git-hooks` before committing or pushing.**
- **Guard:** none automatic beyond `scripts/check-git-hooks.mjs`; the install order in [[L-254]].
- **Recurrence (2026-10-08):** a second recurrence on the shared Mac mini of a plain `npm ci` rewriting `core.hooksPath`. `npm ci --ignore-scripts` plus a manual `prisma generate` avoids it.
  (Archived 2026-10-11 whole and verbatim to make room at cap: L-274: superseded by L-254 (the same install order and the same guard, `scripts/check-git-hooks.mjs`); no outside citation.)

### L-286 · 2026-10-08 · deploy · add a foreign key to a populated table inline on the new column, and state lock durations honestly

- **Symptom:** recorded by the 2026-10-08 operating review from the sitting-3 migrations; the incident detail is in the lead's notes.
- **Root cause:** Postgres skips the validation scan for a new column with no default only when the foreign key is declared inline. Inside one transaction an `ALTER TABLE` holds ACCESS EXCLUSIVE until COMMIT, so an index built later in the same file blocks reads as well as writes.
- **Lesson:** **Declare the FK inline: `ADD COLUMN "x" TEXT CONSTRAINT "T_x_fkey" REFERENCES ...`, not a separate `ADD CONSTRAINT` (probe on 1M rows: 0.7 ms inline vs 33 ms separate; the constraint name is unchanged, so Prisma shows no drift). Write the real lock duration in the migration header.**
- **Guard:** the sitting-3 migration headers; replay plus `apps/api/scripts/schema-drift.mjs`.
  (Archived 2026-10-11 whole and verbatim to make room at cap: L-286: guarded by the sitting-3 migration headers and `apps/api/scripts/schema-drift.mjs`; no outside citation.)

## Archived 2026-10-12 — headroom for L-295..L-298 (MacBook lane bookkeeping)

### L-191 · 2026-09-17 · tooling · MailboxCard.tsx JSX apostrophes only caught by a full web lint

- **Symptom:** `MailboxCard.tsx` shipped with five raw `'` characters in JSX text nodes
  (`react/no-unescaped-entities`). `tsc`, Jest, and a targeted `eslint` pass on just the changed
  file were all clean; the errors only surfaced under `npm run lint -w apps/web` (`next lint`)
  against the whole workspace.
- **Root cause:** `next lint` fails the ENTIRE web workspace on a single error, and amid
  pre-existing warnings elsewhere in the repo, a real new error in the diff reads as just more
  backlog.
- **Lesson:** **A JSX text change needs web lint run locally before push, not inferred from
  `tsc`/Jest passing — scan the full lint output for NEW errors in the touched file(s) rather
  than assuming a clean `tsc` means the JSX is clean too.**
- **Guard:** none yet — propose a scoped `npm run lint -w apps/web -- --file <changed-file>`
  invocation, or a pre-push step that diffs lint output against a baseline.

### L-202 · 2026-09-18 · testing · 390px sweep script matched zero targets, reported clean

- **Symptom:** the 390px mobile-overflow sweep located screens via `a[href^='/x/']`, but this
  codebase navigates list tables by row-level `onClick` + `router.push`, never anchors — true
  across every screen checked. The locator matched nothing, every run recorded "skipped: no
  data," and looked clean while testing nothing. Fleet decisions were made on those results.
- **Root cause:** the harness treated "found zero candidate targets" and "checked every
  candidate and found nothing wrong" as the same outcome — a green run gives no signal for which
  one happened.
- **Lesson:** **Any verification step that yields zero candidate targets must raise an error,
  never a skip or a pass.**
- **Guard:** none yet — propose the sweep script assert a non-zero target count before
  evaluating, failing loudly when a locator matches nothing.

### L-050 · 2026-09-02 · testing · #598

- **Symptom:** two new e2e specs went red post-deploy AND dragged an unrelated, previously-green
  test down with them.
- **Root cause:** neither new project declared `dependencies`, so the runner placed both in the
  first phase, while the victim ran in phase 2 on a stored session for the same shared operator;
  the mutating spec revoked that session mid-flow, 401ing the sibling's token refresh.
- **Lesson:** **A spec that mutates shared auth state needs its own user, not a scheduling
  tweak.** Ask which fixtures a new suite MUTATES, and who else in its phase reads them.
- **Guard:** none yet — the two project entries are commented out with the diagnosis inline, so
  re-enabling is a seed change plus uncommenting. A skip is not a discharge ([[L-041]]).

### L-025 · 2026-09-01 · testing

- **Symptom:** native Google Sign-In had been dead the whole time — the callback destructured a
  `default` export `expo-secure-store` does not have, so token storage threw on every device.
- **Root cause:** the throw sits inside a `!isWeb` branch. Every automated surface runs the web
  build, which takes the `localStorage` branch, so nothing ever executed the failing line.
- **Lesson:** **A `Platform`/`isWeb` branch is untested code unless something runs that
  platform. When you touch one side of such a branch, either exercise the other side or state
  plainly that it is unverified.**
- **Guard:** none — judgment. Grep `isWeb`/`Platform.OS` in any file a fix touches.
## Archived 2026-10-11 — least-cited, guarded; headroom for L-295..L-297 (Release 5 bookkeeping)

### L-254 · 2026-10-02 · tooling · a fresh worktree runs the fleet hook shim, never `npx husky`, and hooks fail fast when the worktree has no install

- **Symptom:** a worktree made with `npm ci --ignore-scripts` has no `.husky/_`, so before the shared shim a push silently skipped pre-push verify; with the shim, a worktree with no `node_modules` fails pre-commit (`prettier` ENOENT through lint-staged) and pre-push (`semver is not resolvable`). `npx husky` resets the shared `core.hooksPath`.
- **Root cause:** hooks resolve per checkout, while the fleet shares one shim (`.git/husky-shim/_`) that runs each worktree's own `.husky` scripts; the tools the hooks call come from that worktree's own `node_modules`.
- **Lesson:** **In a fresh worktree never run `npx husky`, `HUSKY=0` or `--no-verify`; read the first lines of a hook failure that appears within seconds (it names the missing tool). For code, install first (`npm ci --ignore-scripts`, `prisma generate`, build `packages/*`). For a docs-only commit, link a full install's `node_modules` (any worktree with a working install; the main checkout's can be broken) for the commit and remove the link after; for a docs-only push use the audited `SKIP_VERIFY=1 SKIP_VERIFY_REASON="..."`.**
- **Guard:** `scripts/check-git-hooks.mjs` (first step of `npm run verify`); the audit line `SKIP_VERIFY_REASON` writes to `.git/skip-verify.log`.
  (Archived 2026-10-11 whole and verbatim to make room at cap: L-254: guarded by `scripts/check-git-hooks.mjs` (first step of `npm run verify`) and the audited `SKIP_VERIFY_REASON` line; three outside citations, all in bookkeeping files.)

### L-293 · 2026-10-11 · tooling · a builder's local tsc that excludes specs misses spec type errors: hand back only after the repo's own check-types ratchet

- **Symptom:** a spec type error passed the builder's local type-check and only failed later, in the ratchet and CI, after the work had been handed back.
- **Root cause:** the builder's bare `tsc` used a config that excludes spec files, so spec errors never showed; the repo's check-types ratchet compiles specs. The abandoned approach was trusting the local tsc as the type gate.
- **Lesson:** **Before handing work back, run the repo's own check-types ratchet (the one verify runs), never a bare local `tsc`; a green local tsc that skips specs proves nothing about the spec files you just wrote.**
- **Guard:** the check-types ratchet in `npm run verify` and CI; none for the local habit beyond the hand-back checklist.
  (Archived 2026-10-11 whole and verbatim to make room at cap: L-293: guarded by the check-types ratchet in `npm run verify` and CI; one outside citation (the code map changelog).)

### L-270 · 2026-10-07 · testing · a probe asserts the branch it entered before reading the effect it measures

- **Symptom:** a replace-all stock probe looked like a double-decrement of stock.
- **Root cause:** the probe sent no `replaceAll: true`, so the edit took MERGE mode, a different branch from the one under test; the effect was read without ever checking which path ran.
- **Lesson:** **A probe asserts the mode or path it actually entered (the edit mode, the line count after) before it reads the effect it measures; otherwise a fixture that took a different branch reads as a bug.**
- **Guard:** probes print and assert the branch marker (mode, resulting line count) before any effect assertion; a probe with no such line is not evidence.
  (Archived 2026-10-11 whole and verbatim to make room at cap: L-270: guarded by the probes' own branch-marker assertion; no outside citation.)

### L-295 · 2026-10-11 · tooling · Git Bash rewrites `cmd /c` into an interactive `cmd`: a batch job run that way waits on stdin forever and holds the shared slot

- **Symptom:** a batch script launched from Git Bash as `cmd /c <script>` never returned; run inside the heavy slot it held the single shared slot for about three hours while every other lane queued behind it.
- **Root cause:** MSYS path conversion rewrites the `/c` switch into a drive path (`cmd C:/ <script>`), so `cmd` starts as an INTERACTIVE shell that blocks on stdin; the script was never the problem. The abandoned approach was waiting for it.
- **Lesson:** **In Git Bash write `cmd //c` (or set `MSYS_NO_PATHCONV=1`, or launch with PowerShell `Start-Process`), give every batch job `< nul` so a stray prompt reads EOF instead of waiting, and give every slot job a hold cap and a closed stdin. Treat a silent hang right after launching a `.cmd` from Git Bash as this trap first. Cf. [[L-291]].**
- **Guard:** the heavy-slot status line prints `OVER HOLD CAP (> 180 min)` for an over-long holder (`scripts/lib/heavy-slot.mjs`, pinned by `scripts/heavy-slot.self-test.mjs`); it only warns, so the quoting and `< nul` habits are convention only.

### L-292 · 2026-10-10 · testing · a fixture that leaks an environment variable (RF_VERIFY_MODE) makes the pre-push hook and CI disagree

- **Symptom:** the same checks gave different results in the local pre-push hook and in CI.
- **Root cause:** fixtures ran the real `main()` of a script and inherited `RF_VERIFY_MODE=fast` from the hook environment, so the hook (fast mode) and CI (full mode) exercised different code; the abandoned approach was re-running until the two agreed.
- **Lesson:** **A fixture that runs a script's real `main()` scrubs the environment first, through one shared helper, so a mode variable inherited from the hook (`RF_VERIFY_MODE=fast`) cannot change what the spec exercises; any test that sets a process variable restores it afterwards. When the hook and CI disagree, diff the environment first.**
- **Guard:** the shared environment scrub in the fixtures; a review check on any fixture that runs a real `main()` or writes `process.env`.
- **Recurrence (2026-10-11, Release 4):** the same class with database state: a spec that seeds tenant settings (a tax rate, a preference) restores them in an after hook, or later specs in the same file inherit them and pass or fail by order.
  (Archived 2026-10-12 whole and verbatim to make room at cap: L-292: guarded by the shared environment scrub in the fixtures; no citation outside the register.)

### L-297 · 2026-10-11 · process · a helper made stricter breaks every caller written on the other side of a merge: audit callers, run the full verify on the merged tip

- **Symptom:** after `isPayingTenant` was made to throw unless `couponFull` is a boolean, a master-origin backfill script that never selected that column would have thrown in apply mode; only the full verify, including the serial script lane, caught it.
- **Root cause:** the stricter contract was proven against the callers on the author's branch; callers added on master (scripts, which no touched spec covers) were invisible until the merge. A branch's own green and a run of only the touched specs cannot see them.
- **Lesson:** **When a helper starts throwing on a missing input, grep every caller in the same PR and update each; then run the FULL verify (script lane included) on the merged tip of a stack and on master, never just the touched specs. Cf. [[L-247]], [[L-264]].**
- **Guard:** `scripts-live-target-guard.spec.ts` and the script-lane spec `backfill-refund-tender-script.spec.ts`, which execute the real callers against the strict helper.
  (Archived 2026-10-12 whole and verbatim to make room at cap: L-297: guarded by scripts-live-target-guard.spec.ts and backfill-refund-tender-script.spec.ts; no citation outside the register.)

### L-298 · 2026-10-12 · domain · a screen that shows what is owed never falls back to the gross total while the server balance is loading or errored

- **Symptom:** a hand-over sheet showed the order's gross total as the amount due while the invoice balance read was still loading (or had failed), so a cashier could collect, or skip, the wrong amount for an already part-paid order.
- **Root cause:** the amount owed was `balance ?? total`; the fallback made "unknown" look like "nothing paid yet", and submit stayed enabled.
- **Lesson:** **A figure derived from a server balance has three states: known, loading, errored. Unknown renders as loading or an error with retry and disables the submit; it never degrades to a gross or cached total.**
- **Guard:** the pure helper returns an explicit unknown variant (`posHandOverBalance`) and its spec pins loading and error to it. Cf. [[L-260]].
  (Archived 2026-10-12 whole and verbatim to make room at cap: L-298: guarded by the pure helper's explicit unknown variant and its spec; no citation outside the register.)

### L-299 · 2026-10-12 · domain · a client-assumed state transition is checked against the API transition table, and a retry comment is only true if the refused edge is handled

- **Symptom:** a POS finish after a merge into an open DRAFT order sent DRAFT to CONFIRMED and was refused; the first fix re-sent PENDING on retry, which the API also refuses (PENDING to PENDING is a 400/409), and the code comment called the sequence idempotent.
- **Root cause:** the client assumed an edge the server's table lacks, and "idempotent" was asserted, never read from the table.
- **Lesson:** **Before a client chains status PATCHes, read the server transition table for each edge. A step the server refuses on repeat is not idempotent: on a 400/409, re-read the resource and continue only if it already sits at the target (or beyond), and skip any patch the re-read makes a no-op.**
- **Guard:** web `usePosFinish` re-reads through `promotedAlready` and its spec covers refused PENDING and already-CONFIRMED. Cf. [[L-267]].
  (Archived 2026-10-12 whole and verbatim to make room at cap: L-299: guarded by web `usePosFinish`'s `promotedAlready` re-read and its spec; no citation outside the register.)

## Archived 2026-10-16 — least-cited, spec-guarded; headroom for L-307..L-309 (bookkeeping for #3471 #3474 and the worktree lesson)

### L-303 · 2026-10-12 · tooling · a rule the API, web and mobile must all run belongs in @routeflow/pricing, never @routeflow/types

- **Symptom:** a shared display rule (the paid-at-sale predicate) was first written into `packages/types`; the api-runtime-imports guard went red because the compiled API cannot value-import that package.
- **Root cause:** `@routeflow/types` is source-only (TS the API never builds), and web and mobile import it freely, so a rule written there looks shared until the API's runtime import audit runs. The same trap archived as L-261 earlier.
- **Lesson:** **Before placing shared runtime logic, ask who executes it. If the API does, it goes in `@routeflow/pricing` (the one compiled workspace package the API may value-import, with scanning); types keeps only constants and types.** Web/mobile re-export a thin wrapper to keep their import paths.
- **Guard:** `api-runtime-imports` spec ("never value-imports @routeflow/types from a compiled source file") and the exact-package list spec; the pricing package's own spec pins the rule (row 401).

### L-296 · 2026-10-11 · testing · a pin that hard-codes a ruling's literal text or list goes stale, and fails only on the merge with a moved master

- **Symptom:** a spec asserting "only these 2 routes", "the report re-send is blocked" or "exactly these N files write tenant status" was green on its own branch and red after the merge with a master that held a later ruling or a new legitimate writer.
- **Root cause:** the pin copied the wording of the ruling it was written under instead of encoding the invariant, so every later ruling or writer made it lie. A branch's own green cannot see master's changes.
- **Lesson:** **Pin the invariant structurally: one named constant, assertions derived from it, and an allow-list that carries a reason per entry plus a stale-entry guard (an entry that no longer matches fails). When a ruling changes, change the constant and its pin in the same diff, and replay the merged tip before landing. Cf. [[L-264]].**
- **Guard:** `SNAPSHOT_READERS` in `coupon-state.spec.ts` and `PACKAGE_ALLOWLIST` in `api-error-codes-parity.spec.ts` (reason per entry, stale-entry check, total pinned); the replay of the merged tip.
- **Recurrence (2026-10-12, R5.2 train):** the read-only copy rewrite (SA-776) on one train member staled the returns, counter-sale, park and save-error specs and a 390 px counter selector that sibling members had written against the old per-name line; each member was green on its own branch and the collisions only appeared when the MERGED tree's web and api suites ran (a train-only collision). Run the merged tree's full unit suites before the train PR, never each member's own green (cf. [[L-271]], [[L-297]]).

### L-302 · 2026-10-12 · domain · a negative Prisma filter on a nullable column never matches NULL: write the NULL arm and prove it with a NULL row

- **Symptom:** "everything except category X" (the tracked-category bulk assign, and the product list's `product-list-where.ts` where-builder) silently dropped every product with no category; a second instance of the class after the first fix.
- **Root cause:** `{ col: { not: X } }`, `{ notIn: [...] }` and `NOT: {...}` compile to `col <> X` / `NOT IN`, which SQL's three-valued logic evaluates to UNKNOWN for a NULL column, so NULL rows are excluded. The author's mental model of "all but X" includes the rows that have no value at all.
- **Lesson:** **A negative filter (`not`, `notIn`, `NOT`) on a nullable column never matches NULL. Spell the NULL arm (`OR: [{ col: null }, { col: { not: X } }]`) and prove the filter with a fixture row whose column is NULL, in a real-database spec when the where-builder is shared.** Cf. [[L-238]].
- **Guard:** each fix carries a spec with a NULL-column row (the product list where-builder, the bulk assign). No repo-wide scan yet: propose an AST scan that flags `not` / `notIn` / `NOT` on a nullable Prisma column without an adjacent `null` arm.

## Archived 2026-10-16 — least-cited, spec-guarded; headroom for L-310..L-312 (bookkeeping for #3497, units-v2-2 and fixes-2)

### L-308 · 2026-10-16 · testing · a bounded input buffer reports what it drops, and a repeat rule is proved with the real inter-scan timing of each source

- **Symptom:** 20 repeat scans of one item added only 14 or 15 on the New order screen, on both the phone camera and a desktop wedge scanner (row 536).
- **Root cause:** repeat suppression waited for a steady hold tuned for camera jitter, a two-deep pending buffer discarded overflow silently, and wedge reads interleaved with async lookups; tests used instant, evenly spaced scans that never showed the loss.
- **Lesson:** **A bounded queue returns a `dropped` signal the screen must show, never a silent discard. Tune repeat rules per screen (opt-in, absence-based for a deliberate-repeat screen), run per-item async work through one serial FIFO, and take-and-clear the input atomically. Prove it with a deferred-resolve test: scan 1 in flight, half of scan 2, resolve, finish.**
- **Guard:** `scan-pending-buffer.spec.ts`, `scan-engine.continuous.spec.ts`, the `useScanCodeHandler` and `CreateOrderModal` deferred-resolve tests.

### L-307 · 2026-10-16 · domain · two fields that describe one quantity are stored as one and derived; the customer-facing server path refuses a contradictory pair

- **Symptom:** the buyer cart's quantity and its case/piece split drifted apart, so the cart showed one price while the server billed another (row 531).
- **Root cause:** quantity and split were both client state, each edited by its own control, and the server accepted whatever pair arrived; saved carts and pack-size changes re-created the drift.
- **Lesson:** **Keep ONE source (quantity in pieces), derive the split through the shared pricing helper on every change, rebuild saved state quantity-first and flag what was rebuilt, and have the server refuse a contradictory pair on the customer-facing path with a coded 400 before any key, lock or write. Staff paths only warn until a census of existing rows says enforcing is safe.** Cf. [[L-222]].
- **Guard:** `qty-split-consistency.spec.ts` and its DB spec, `buyer-cart-line.test.ts`, the read-only `report-buyer-split-mismatch.mjs` census.

### L-283 · 2026-10-08 · process · cap work in flight per machine, and run the 2-minute fail-fast guards before the 7-minute verify push

- **Symptom:** recorded by the 2026-10-08 operating review as an operating-model rule; the incident detail is in the lead's notes.
- **Root cause:** work in flight beyond what one machine can finish competes with new work, and one deterministic failure found only inside the ~7 minute verify push costs a full verify.
- **Lesson:** **Cap work in flight per machine: at most 2 PRs in review and at most 1 local-only branch; finish and push in-flight work before starting new feature work. Before a verify push run the ~2 minute fail-fast guards: size ratchets, pins, campaign-check freshness after any master merge, bare-cron, and check-types on the changed workspaces.**
- **Guard:** the lane rules; the pre-push gates themselves.

## Archived 2026-10-20 — least-cited, spec-guarded; headroom for L-321..L-325 (bookkeeping for #3551 and the PC-lane lessons)

### L-311 · 2026-10-16 · domain · an explicit "keep this separate" choice travels to every automatic step that follows the create

- **Symptom:** a buyer who chose "create a new order" instead of adding to the pending one had the new order folded straight back into the pending one: the new order was deleted, its number burned, and the idempotency key left on the survivor, so a duplicate submit either 409ed or re-applied the cart.
- **Root cause:** the create honoured the choice, but the consolidation sweep that ran right after it did not know about it. The staff path already had a separate-order marker; the buyer path never got one.
- **Lesson:** **When a user choice opposes an automatic behaviour (auto-merge, consolidation, dedupe), carry the choice as an explicit flag to the create AND to every automatic step after it, and let the sweep read the same flag. Test with the automatic step live (create, then assert the order still exists), never with it mocked, and replay a duplicate submit by key.** Cf. [[L-267]].
- **Guard:** `buyer-create-new-order-choice.db.spec.ts`, `buyer.merge-lock.spec.ts`.

### L-313 · 2026-10-17 · domain · a write that changes a row's type breaks every spec and reader that finds rows of the old type

- **Symptom:** a bill revert and a purchase-order edit began appending a negative PURCHASE row instead of an ADJUSTMENT or a delete; specs that found "the receipt" by type alone picked the reversal, and a PO-edit case asserted against the wrong row (B846 and its PO-edit siblings).
- **Root cause:** the stock ledger is read by type, and the new write put a row of an old, widely-read type on the table with the opposite sign. Every finder that said "the PURCHASE row" now has two candidates.
- **Lesson:** **When a write starts producing a row of a type that already exists (ADJUSTMENT to a negative PURCHASE), search every spec and reader that selects that type and give each an explicit order and a sign filter (qty > 0 for receipts, < 0 for reversals), or find the row by id. Prove it with a fixture that holds both the receipt and its reversal.**
- **Guard:** `vendor-bills.revert-appends.db.spec.ts`, `inventory.po-edit-reversal.db.spec.ts`, `inventory.po-edit.db.spec.ts` (case 8 pinned to the original receipt row).

### L-306 · 2026-10-12 · domain · a switch that must stop a family of automatic writers is enforced by a writer census and a fail-closed read, never by the callers you remember

- **Symptom:** the automatic-lock pause (row 381) landed as a switch plus a gate, and a follow-up had to be added to hold EVERY automatic tenant lock while it is on; a later one made an unknown tenant class fail closed and pinned the class inside the write.
- **Root cause:** each cron, webhook and cancel path decided on its own whether to lock, so the switch was a convention in each caller; the judged class was read before, not inside, the compare-and-swap, so a reclassification between scan and write could still lock.
- **Lesson:** **Put the gate in ONE function that fails closed (switch on, key missing, read error, or an unclassified/unknown class all mean "held"), call it before each writer's first write, carry the judged class inside the write's own compare-and-swap, and pin the census: a spec classes every writer of the guarded column and fails the build for an unclassed writer or one gated after its first write.** Cf. [[L-223]], [[L-301]].
- **Guard:** `auto-lock-writers.pin.spec.ts` (writer census), the `auto-locks-paused` and `auto-lock-admin` DB specs, and the billing module-wiring spec.

### L-312 · 2026-10-16 · domain · a write that names ids resolves each against the catalog before it acts

- **Symptom:** bill lines carried product ids no catalog entry matched; a purchase-order receive skipped an item that was not on the order and answered 200; a reorder-point write on an unresolved id surfaced a raw database error (B1236 to B1238).
- **Root cause:** DTO validation checked the shape of the payload, not whether each id resolves. The services trusted the ids and then wrote, silently skipped or crashed further down.
- **Lesson:** **Resolve every id in a line array with one catalog read (an in-list) before any row is written. An unknown id is a coded 4xx that names it, never a silent skip, a 200 or a raw database error. Put the unknown-id case in the spec of every writer that takes a line array.**
- **Guard:** `vendor-bill-line-validation.db.spec.ts`, `inventory-line-validation.db.spec.ts`, `vendor-bills.service.spec.ts`, `inventory.service.spec.ts`.

### L-315 · 2026-10-17 · domain · a signature over checkout terms signs the exact params the builder sends, and an absent signature is a mismatch, not unknown

- **Symptom:** a reused Stripe checkout session stayed open after the plan's terms changed, and a session created before signing existed was trusted as current (542d).
- **Root cause:** the session carried no digest of the terms it was built from, so staleness was inferred from fields that did not cover every term, and a missing signature was read as "nothing to compare".
- **Lesson:** **Sign (sha256) the exact params the session builder sends, store the signature in the session metadata, and on reuse recompute it from a fresh plan. A missing or different signature means expire-then-release and replan, never reuse. Gate the rule by a dated SIGNING_SINCE so older sessions are replaced, not grandfathered silently.**
- **Guard:** `catchup-session-terms.spec.ts`, `payment-due.terms.spec.ts`, `payment-due.stale-session.spec.ts` (`catchupTermsSignature`, `assertSignedSession`).

### L-314 · 2026-10-17 · testing · back-to-back creates can tie on createdAt, so a test that asserts "oldest" pins the timestamps

- **Symptom:** two label-sync specs picked the wrong category about half the time on a fast runner ("Dup" and "dup" created one statement apart); the b846 twin hit the same tie.
- **Root cause:** the writer orders by `createdAt asc, id asc`; two rows created in the same millisecond tie on createdAt and the id tie-break is a random uuid, so "the oldest" is a coin flip the test never controlled.
- **Lesson:** **A test that asserts an oldest, newest or first-created pick sets `createdAt` explicitly on every row it ranks (a second apart), or forces the tie on purpose and asserts the documented tie-break. Never rely on insertion order or the wall clock to separate two rows.**
- **Guard:** the pinned `createdAt` in `label-sync.db.spec.ts` (branch fix/label-sync-oldest-tie) and the forced tie in the b846 twin (`vendor-bills.revert-appends.db.spec.ts`); none automatic.

### L-319 · 2026-10-18 · domain · a per-line check against a shared pool sums per product first

- **Symptom:** B920: a buyer could oversell one product by splitting it across two order lines; each line passed the stock check alone and the decrement then went negative.
- **Root cause:** the oversell check judged each line against the on-hand figure, while the decrement and the SALE row used a different grouping.
- **Lesson:** **When lines share a pool (stock, a credit limit, a restriction), compute ONE per-product total (in the pool's unit, boxed and piece lines together) before anything is judged, and have the check, the decrement and the ledger row all read that total. Pin it with a test that splits one product across two lines and fails on the old per-line value.**
- **Guard:** `order-stock.b920.spec.ts` (two lines of one product, and a mixed box and piece sum) and `order-stock-b920.db.spec.ts`.

## Archived 2026-10-21 — least-cited, spec-guarded; headroom for L-328, L-329 (bookkeeping for window 1, #3555)

### L-316 · 2026-10-18 · tooling · a script whose stdout can be piped ends by setting process.exitCode, never process.exit()

- **Symptom:** `db-lane-script.spec.ts` case 16 failed only on Linux CI (the fixes-4 train): the FULL listing was cut off after 173 of about 307 spec lines with no final `DB-LANE FULL (ratio ...)` line. It passed on Windows.
- **Root cause:** `scripts/db-lane.mjs` ended with `process.exit(main())`. A Windows pipe writes synchronously; a Linux pipe is asynchronous, so exiting right after `console.log` killed the child with output still buffered. The test's own ratio logic was fine.
- **Lesson:** **A script whose stdout may be piped (a CLI a spec or another script spawns) sets `process.exitCode = main()` and lets the event loop drain; `process.exit()` right after printing truncates large output on Linux. Prove such a script with an output larger than a 64 KB pipe buffer; a Windows run cannot show the failure.**
- **Guard:** `db-lane-script.spec.ts` case 12b (a 1,700-spec FULL listing must end with its summary line); it can only fail on Linux CI.

### L-318 · 2026-10-18 · domain · one editor for a value shown in several places; the other displays are read-only figures that open it

- **Symptom:** a stale Details save restored the old case price after the price grid had saved a new one: two editors wrote the same price from two drafts.
- **Root cause:** the product page offered the price in the grid, in Details and on the legacy units card, each with its own editable draft, so any of them could write a value it loaded before another saved.
- **Lesson:** **A value that appears in several places has exactly ONE editor and one draft. Every other appearance is a read-only figure from the served data that opens that editor (a button, plain text when it cannot be edited). Then a stale write cannot happen by construction, and "which place saved last" is not a question.**
- **Guard:** `units-v2-details-stale-price.spec.ts` (e2e), `k11-l3-floating-editor.spec.ts` (e2e). Cf. [[L-300]].

## Archived 2026-10-21 — headroom for L-330 and L-331 (bookkeeping, #3558)

### L-310 · 2026-10-16 · domain · every path that destroys a row holding booked stock settles that stock through the cancel's own unwind

- **Symptom:** deleting a live order (pending, confirmed, out for delivery, part delivered), or deleting or purging a customer that owned such orders, left the shelf count down for good; a cancel credited it back, a delete did not.
- **Root cause:** stock is booked when the order is created and was credited back only by the cancel path. Delete, bulk delete and the customer delete and purge cascade removed the rows without that unwind, and each earlier fix looked only at the one path in front of it.
- **Lesson:** **Enumerate every destroyer of a stock-holding row (delete, bulk delete, purge, a cascade from a parent) by search and route each through the cancel's own settle path in its own transaction: lock the Order row first, read the status under the lock, settle only the states a cancel would credit (not DRAFT, CANCELLED or DELIVERED), then lock the products once in ranked order. Prove it with a ledger invariant (shelf = opening + movements) after each destroyer, not a per-path count.** Cf. [[L-223]], [[L-301]] (a racing reopen is the same class: claim the row under its lock, then compare-and-set the status before re-booking).
- **Guard:** `inventory/testing/ledger-consistency.ts` and `order-stock-world.ts`, the `order-stock-o6-delete-live`, `order-stock-o5-reopen-race` and `customer-delete-returns-stock` DB specs, `order-reopen-claim.spec.ts`, `customer-delete-stock.spec.ts`.

### L-165 · 2026-09-16 · testing · #779 (B225/B244/B411)

- **Symptom:** two unrelated integration tests intermittently failed under load — one asserted
  elapsed wall-clock time, the other an ambient tmpdir file count shared across parallel workers.
- **Root cause:** both asserted a proxy for correctness instead of the run's own declared
  outcome. Neither proxy is stable under load; the process's own exit signal/result was
  available and ignored.
- **Lesson:** **Assert a process's own reported result/exit signal, never wall-clock timing or a
  shared/global count, as a stand-in for it.** A shared ambient count in particular races every
  other parallel worker touching the same path.
- **Guard:** code review should flag any `Date.now()`-delta or directory-listing-count assertion
  in a spec touching a spawned process or shared tmp path — no automated lint yet.

## Archived 2026-10-21 — headroom for L-332, L-333 and L-334 (bookkeeping, window 3)

### L-320 · 2026-10-18 · testing · pin the mouse path of a button inside a clipped scroll wrapper, not only the keyboard path

- **Symptom:** K11-16: saving with a real mouse click at desktop width left the saved-line 64 px short of its place, while Ctrl+S and Enter, which never move the pointer, looked correct.
- **Root cause:** a real click focuses and scrolls its button into view; inside an `overflow: hidden` wrapper the browser can still scroll that wrapper, which the keyboard path never triggers. An unit test with `fireEvent.click` does neither.
- **Lesson:** **For a control inside an overflow-hidden or sticky region, the e2e drives the REAL mouse click and asserts the scroll offset and the position of what the action reveals, in addition to the keyboard path. A synthetic click proves the handler, not the layout.**
- **Guard:** `k11-l2-saved-line.spec.ts` (mouse Save at 1440; currently marked `test.fail` until the fix lands).

### L-321 · 2026-10-20 · tooling · `npm ci` rewrites the shared hooks path for every worktree: install with HUSKY=0 and set the hooks path per worktree

- **Symptom:** after an `npm ci` in one worktree, commits and pushes in OTHER worktrees ran the wrong hooks (or none), because `core.hooksPath` pointed at the installing tree.
- **Root cause:** the `prepare` script (husky) writes `core.hooksPath` into the repository-wide git config, which every linked worktree shares.
- **Lesson:** **Install in a worktree with `HUSKY=0 npm ci`, and set the hooks path for that tree with `git config --worktree core.hooksPath <dir>` (needs `extensions.worktreeConfig`). Never run a bare `npm ci` or `npx husky` in a linked worktree; read `git config core.hooksPath` back in each tree before the first commit.** `HUSKY=0` is acceptable only as a one-command prefix on the install, never exported (an exported HUSKY=0 disables every hook); `npm ci --ignore-scripts` is equivalent and preferred, and the shared path must read back as the absolute shim.
- **Guard:** `scripts/check-git-hooks.mjs`; the install line in the lane runbook. Refines archived L-274 and L-254 (their `--ignore-scripts` advice stays valid; this adds the per-worktree fix). Cf. [[L-262]].

### L-325 · 2026-10-20 · process · every jest, type-check or DB run on a shared machine goes through the FIFO heavy slot with capped workers

- **Symptom:** subagents each ran their own jest and check-types (unit specs included), and together they pushed the PC past the 95% CPU and RAM cap.
- **Root cause:** the slot was treated as a rule for the big gates only; a "small" unit run still starts one worker per core, and several at once overload the machine.
- **Lesson:** **Every jest, check-types or DB run, unit ones too, goes through `scripts/heavy-slot.mjs` with a capped worker count. Put this in every subagent brief; a subagent that runs a test outside the slot is a defect in the brief.**
- **Guard:** `scripts/heavy-slot.mjs` (FIFO); none automatic for a bare `npx jest`.

### L-330 · 2026-10-21 · domain · an origin or state is derived from structured fields, never from a free-text note prefix

- **Symptom:** office-recorded partial deliveries were recognised by a marker at the start of the evidence note. Rows written before the marker existed were stranded, and anyone could type the marker into a note to be treated as the office.
- **Root cause:** semantics were encoded in free text. A prefix test misses every historical row that lacks it and trusts whatever a user can type.
- **Lesson:** **Derive origin and state from structured fields (route stop id, driver id, type) that only the intended writers set. When no structured field can tell, add a column; never parse a note.**
- **Guard:** `orders/office-evidence-completion.ts` tests a null route stop and no driver; its spec includes a clerk-typed note that must still complete. Cf. [[L-294]].

### L-331 · 2026-10-21 · domain · rate inference prefers the configured rate when it reproduces the stored figure, then the shortest precision

- **Symptom:** an edit or a duplicate of an invoice re-billed lines at a non-round rate (8.88% for a tenant that charges 8.875%), and a half-way rate (8.625%) was stored one unit off.
- **Root cause:** the inference took the nearest higher-precision rate that fit the stored tax instead of the tenant's configured rate, and rounded a float product (8.625 / 100 * 1e4 is 862.4999999999999) without snapping it first.
- **Lesson:** **Infer a rate in this order: the configured rate when the single totals builder reproduces the stored figure to the cent, then the shortest precision that does. Snap a float product to the stored precision before `Math.round`.**
- **Guard:** `packages/pricing/src/inferred-flat-rate.ts` (`preferredRate`) and `tax-precision.ts` (`sameRateAtLegacyPrecision`), pinned in `packages/pricing/src/pricing.spec.ts` and `invoices.duplicate-tax-rate.spec.ts`.

### L-333 · 2026-10-21 · domain · state that depends on other state is derived during render, not cleared by an effect afterwards

- **Symptom:** the capabilities card showed the fresh plan and the stale-plan notice together for one frame, and its 409 test failed under parallel load (7 of 16 runs).
- **Root cause:** the notice was cleared by an effect that ran one commit after the fresh preview rendered, so the render in between had both. A test that reads the DOM between commits catches it only when the machine is slow.
- **Lesson:** **When a value is a function of props or other state, compute it in the render (`fresh ? null : notice`); do not mirror it into state and clear it in an effect. An effect-driven reset is a visible intermediate frame and a flaky test.**
- **Guard:** the CapabilitiesCard 409 test, plus a test that a second plan change shows the notice again. `DetailsMore.tsx` follows the same shape (open set during render on edit).

### L-334 · 2026-10-21 · domain · a page that loads late holds its final height and mounts one layout, so nothing shifts when the data lands

- **Symptom:** the product page's price grid showed one "Loading prices…" line and then grew about 870 px at 390 wide (CLS 0.11); the page also mounted its flag-off layout and swapped to the v2 one when the subscription answered (CLS 0.10).
- **Root cause:** the loading state was shorter than the loaded content, and the layout choice waited on an async flag the page did not wait for.
- **Lesson:** **Give a loading state the height of what replaces it (one placeholder per expected row, counted from what the page already knows), and let the page wait for the flag that picks its layout before it mounts one. Read media queries in the initializer, not after paint.**
- **Guard:** `ProductPricesGrid.k14-fe1.test.tsx` (placeholder per unit); `usePricesV2Pending` in `lib/api/units-v2.ts`; `PriceEditBar`/`ProductJumpLinks` reserve their space the same way.

## Archived 2026-10-25 — least-cited, uncited outside the register; headroom for L-345..L-349 (bookkeeping for window 6)

### L-257 · 2026-10-02 · process · a stacked branch's master merge is a per-file three-way merge, never "take master's side"

- **Symptom:** #3017's base was a stack branch (the WS9 settings-inventory PR), not master. Its master merge resolved all 10 conflicted files to master's side (the policy controller, the api and types error-code registries and `packages/types/index.ts`, the mobile types mock, `package.json` and the lock, four policy files). The parent owned lines in five of them, including `INVENTORY_SETTING_INVALID` and the policy-controller change; landing in stack order would have dropped them silently.
- **Root cause:** the author reasoned "the child has no own lines in these files" and took master's side wholesale, but the conflicts came from the stack BASE, and master's side does not contain the parent's not-yet-landed lines.
- **Lesson:** **Where a branch sits on a stack parent, never resolve conflicts by taking either side wholesale. Re-merge bottom-up, each child onto its parent's new head, with a true three-way merge per file, and have the review compute the child's own-line set against the parent's head before the push. Cf. [[L-190]].**
- **Guard:** none automatic; caught at lead review before the push (the lane's flag plus the docs session's own-set computation), never pushed.

### L-267 · 2026-10-06 · process · a "retry with the same key" path excludes every state an office action ended, and "final" is derived only from terminal facts (#3211 counter-sale review)

- **Symptom:** review of the counter-sale change found that a repeated submit with the same idempotency key could replay or re-open a sale that an office action had already ended (cancelled, returned or voided), and that a sale read as "final" from facts that are not terminal.
- **Root cause:** the replay lookup matched on the key alone, so it did not ask which states a staff action can end; and the "final" flag was inferred from a non-terminal signal instead of a terminal fact.
- **Lesson:** **A "retry with the same key" code path must exclude every state an office action can end, and a "final" state may be derived only from terminal facts, never from a signal that a later action can undo.**
- **Guard:** none automatic yet; caught at pre-merge review. Propose a spec that enumerates every terminal and office-ended status and asserts the replay path refuses each. Cf. [[L-228]] and [[L-264]].

### L-269 · 2026-10-07 · process · re-arm the visibility watchdog on a timer at least 5 minutes before its deadline, and read visibility before every merge (W15)

- **Symptom:** a PR in a public CI window merged after the watchdog had already flipped the repo private, so the merge-triggered work ran against a private repo.
- **Root cause:** the window outlived the watchdog's deadline and nothing re-armed it or re-read visibility; the lane assumed the window was still open because nobody had said otherwise.
- **Lesson:** **Re-arm the visibility watchdog on a timer at least 5 minutes before its deadline (an app restart also kills it), and read the repo's visibility immediately before every merge; a merge never proceeds on the belief that the window is open.**
- **Guard:** none automatic yet; propose a pre-merge step in the landing script that fails on `PRIVATE` or on under 5 minutes of watchdog time left. Cf. [[L-253]] (archived).

### L-272 · 2026-10-07 · tooling · each local image build leaves GBs of dangling layers in a fixed-size VM disk

- **Symptom:** a local proof run failed mid-build with the container VM's disk full, though the host had space.
- **Root cause:** every full image rebuild leaves dangling layers inside a fixed-size VM disk, and nothing pruned them between proof runs.
- **Lesson:** **After each local proof run, prune dangling images and trim the VM disk; never let the VM fill mid-build. Check VM free space before a rebuild, not host free space.**
- **Guard:** none automated; a pre-build free-space check in the local runbook is the proposal.
- **Recurrence (2026-10-08):** a deps-only `db:up` left for a one-off DB diagnostic kept the fixed-name postgres and redis containers, which blocked the next `local:up` and cost an 8.5 minute failed build. Run `db:down` in the same step that ran `db:up`.

### L-276 · 2026-10-07 · testing · a scoped jest run leaves a partial campaign report, and a jest path argument is a regex

- **Symptom:** a push carried a campaign report listing only a handful of specs, and turbo's cached test replay did not rewrite it; a scoped run of `app/(dashboard)/...` matched nothing and looked green.
- **Root cause:** `npx jest <spec>` in a workspace overwrites that workspace's report with the partial run, a cached replay writes nothing, and a path pattern is a REGEX, so unescaped parentheses match no file.
- **Lesson:** **After any scoped jest run, regenerate the full workspace report before pushing. Escape or avoid regex characters in a path pattern and check the `Tests:` count is plausible before trusting a pass.**
- **Guard:** none automatic; read `Tests: N` from the run and compare the report's spec count to the workspace's.
- **Recurrence (2026-10-08):** a master merge, or a merge of another branch, makes the api and mobile `.campaign/runs` reports STALE even when no test file changed on your branch, because turbo serves cached test results and never regenerates them. Regenerate with the full suite (`cd apps/api && npx jest --maxWorkers=2`, the same in mobile) before the push.

## Archived 2026-10-29 — zero outside citations; headroom for L-351..L-354 (bookkeeping for b1a2fc3d1..75f433f56)

### L-280 · 2026-10-08 · process · a delete-by-filter ran with an erroring age filter and removed recent files

- **Symptom:** a disk-cleanup helper meant to delete only folders older than three days deleted every unreferenced proof and handoff folder regardless of age; the files were gitignored and not recoverable.
- **Root cause:** the age filter (`find -newermt '-3 days'`) is invalid on this machine's `find`, printed an error and an empty list, and the helper read "nothing is recent" as "everything is old".
- **Lesson:** **Test any delete-by-filter on a known-recent file first and require it to be KEPT, and make an erroring or empty filter abort the whole run, never default to "old". Run the listing as a dry run and read its count before the delete.**
- **Guard:** none automated; the cleanup helper's filter check is the proposal (assert the known-recent canary survives, abort on a non-zero filter exit).
- **Recurrence (2026-10-08):** the age-filter rule also covers cleanup scripts: a cleanup script must age-filter (keep anything recent) before it deletes.
- (Archived 2026-10-29 whole and verbatim to make room at cap: L-280: guarded by scripts/janitor.mjs (unknown activity reads as recent, any failure aborts); no citation outside the register.)

### L-287 · 2026-10-09 · process · never put a full local test gate on a train push that GitHub CI tests again; pre-flight takes seconds

- **Symptom:** train and branch pushes sat for many minutes behind a full local verify plus the database lane, on a shared box already at its load cap, and then GitHub CI ran the same suites a second time.
- **Root cause:** the local pre-push gate was designed when CI minutes were scarce, so it re-proves everything; on a train that CI tests anyway it is duplicate work, and it also queues every other lane behind the one push ([[L-283]]).
- **Lesson:** **For a train push whose members were each verified and whose tip CI will test, do the seconds-long pre-flight only (`npm run lint:migrations`, `split-prisma-schema.mjs --check`, the fail-fast guards) and let CI in the window be the gate. Do not add FULL_VERIFY or the database lane to such a push. Bypassing the pre-push hook is still an owner decision (an audited SKIP_VERIFY), never a lane's.**
- **Guard:** none automatic; the lead's lane rules and the audited `SKIP_VERIFY_REASON` line in `.git/skip-verify.log`.
- (Archived 2026-10-29 whole and verbatim to make room at cap: L-287: superseded by L-323 (the train gate runs FULL_VERIFY=1 on the landing tree); no citation outside the register.)

### L-289 · 2026-10-09 · process · a lead decides within its own authority when the owner is away; it never parks a train on an absent owner's reply

- **Symptom:** work idled behind a question that only the owner could answer, while the owner was not reachable and everything else was ready.
- **Root cause:** the decision was treated as the owner's by default, so a reversible, in-scope call waited on a reply that was not coming; the abandoned approach was "ask, then hold everything until answered".
- **Lesson:** **Before holding work for the owner, ask whether the call is reversible and inside the authority already delegated. If so, decide, write the reason on the board, and keep moving. Only an irreversible or outward-facing action (prod writes, repo visibility, spend, a bypass of a standing gate) waits, and it waits as ONE queued ask with a default, while every unrelated item keeps flowing.**
- **Guard:** none automatic; the lead's operating notes and the lane rules. Cf. [[L-253]] (a public window closes on state, never on a reply).
- (Archived 2026-10-29 whole and verbatim to make room at cap: L-289: carried by the lead's operating rules and the fleet-lead skill; no citation outside the register.)

### L-291 · 2026-10-10 · tooling · never feed python a heredoc on Windows (`python3 -`): it hangs; write the script to a file or use node

- **Symptom:** a lane's shell hung indefinitely on a `python3 - <<EOF` edit on a Windows machine.
- **Root cause:** stdin-fed python (`python3 -` with a heredoc) does not return there; the exact mechanism was not chased, and waiting or retrying never helps.
- **Lesson:** **On Windows, never pipe a script into `python3 -`. Make the edit with the editor tool, or write the script to a file and run it (node is always present in this repo); treat a silent hang on a heredoc as this trap before anything else.**
- **Guard:** none automatic; the lane rules.
- (Archived 2026-10-29 whole and verbatim to make room at cap: L-291: no recurrence since 2026-10-10; edits go through the Edit and Write tools; no citation outside the register.)

## Archived 2026-10-30 — zero outside citations; headroom for L-355..L-358 (bookkeeping for W26r..W28b)

### L-258 · 2026-10-02 · testing · a harness locator is chosen by test id or role, never by position (a `.last()` produced a false repro)

- **Symptom:** the Expo 390 Playwright repro of "three same-code scans through the scan sheet's manual-entry field give one bottle" used `input.last()` for the manual field. After the first scan the cart row's quantity input became the last input, so scans two and three typed into the quantity field and the capture claimed the fix was missing. A runtime probe targeting the field by test id or role showed three submits giving three bottles ($6.00 in the DB) at both 1500 ms and 350 ms.
- **Root cause:** a positional locator is correct only while the page keeps the same element order; the first interaction reordered it.
- **Lesson:** **Target a field by `data-testid` or accessible role, never by `.first()`, `.last()` or `nth()`, and before filing a bug from a capture re-run the failing step with the stable locator and read the persisted value. Cf. [[L-202]], [[L-212]].**
- **Guard:** none automated; the cost was one wrong-diagnosis cycle and a static re-trace by the lane.

### L-304 · 2026-10-12 · process · a suspected display gap is judged against the payload the surface receives, not the JSX that reads the field

- **Symptom:** a review reported that the staff order page's invoice card still printed a due date on a paid till sale; the follow-up spent a lane checking it. The card's `inv.dueDate` was never populated: the order read's invoice stubs are a narrow `select` with no `dueDate`.
- **Root cause:** a reviewer inferred the defect from the component's JSX; the serializer that feeds it was not read. The real gap sat on the list read, which was found only by tracing `findAll`.
- **Lesson:** **Before fixing or reporting a display gap, name the select, serializer or allowlist that feeds the field and confirm the field is in it; JSX that reads an absent field is dead code, not a defect. Then trace every OTHER read of the same document.**
- **Guard:** none automatic; the review checklist for invoice/order display changes (named select first). Cf. [[L-167]].

### L-309 · 2026-10-16 · tooling · a worktree git calls clean can still hold gitignored valuables; check `git status --ignored` before removing it

- **Symptom:** a worktree reported clean by `git status` was about to be removed while it held ignored files that exist nowhere else: database backups, `*.sql` dumps, `.env*` files and `graphify-out/`.
- **Root cause:** `git status` hides ignored files by design, so "clean" says nothing about untracked-and-ignored data; removal tooling that trusts it deletes them with the tree.
- **Lesson:** **Before removing a worktree, run `git status --ignored --short` and list what is ignored; copy out anything not regenerable (backups, dumps, env files, built graphs) or stop and report. "Clean" is a statement about tracked files only.** Cf. [[L-180]].
- **Guard:** none automatic; the worktree-removal step of the cleanup routine lists ignored files first.

### L-317 · 2026-10-18 · domain · removing a whole-catalog fetch (limit=0) from a picker is a behavior change; prove what each consumer needs first

- **Symptom:** the product-k11 train swapped `limit: 0` reads for per-line or server-searched reads on several pickers. Two swaps (the promotions picker, the purchase-order detail) broke a consumer that needed the full set and were reverted; the products-list categories and inventory pickers, which only needed distinct values, kept the swap.
- **Root cause:** a `limit: 0` read feeds more than the dropdown: a guard scanning every product, a lookup of lines the page did not request, a picker that must show items before any search. The cost was visible, the other readers were not.
- **Lesson:** **Before replacing a fetch-all with a narrower read, list every consumer of that data on the page and name what each needs (distinct values, a few rows, the full set). Swap only where the narrow read serves all of them; keep a deliberate fetch-all with a comment naming the consumer, and give each swap its own revert-able commit.**
- **Guard:** none automatic; the remaining fetch-alls carry a DELIBERATE comment naming their consumer (products, promotions, purchase-orders, suppliers pages). Cf. [[L-167]].

## Archived 2026-10-30 — zero outside citations; headroom for L-359, L-360 (bookkeeping for W29c)

### L-336 · 2026-10-22 · testing · a layout change to a cell or control is proven in a browser hit-test at every width; jsdom cannot see an overlap

- **Symptom:** row 688's invoice-edit Boxes + Pieces inputs passed every unit test, but in the browser Pieces sat UNDER Unit Price at 1440, 768 and 390 (`elementFromPoint` at its centre returned Unit Price), so loose pieces could not be reached by mouse. #3564 merged without UI captures; the proof of #3570 found it.
- **Root cause:** jsdom computes no layout, so a control squeezed out of a 70 px grid column renders "fine" there; the unit tests checked values and labels, never geometry.
- **Lesson:** **Any change that adds or resizes controls in a fixed-width cell, row or bar ships with a browser proof at 1440/768/390: a hit-test that the centre of each control resolves to that control, 44 px targets, and no horizontal overflow, kept as a permanent e2e spec on the local lane. Capture before merge, not after.**
- **Guard:** `apps/web/e2e/78-invoice-edit-boxed-qty-hit.spec.ts` (project `invoice-edit-boxed-qty-hit`, on the `local:e2e` allow-list). Cf. [[L-334]].

### L-341 · 2026-10-24 · domain · a price read gates on error and paused states, not only loading, through one shared gate (#3658, #3665, #3670)

- **Symptom:** when the customer-prices read failed, or paused offline, scan and search stayed open and every pick was priced at LIST, or at the tier with per-product overrides dropped.
- **Root cause:** the gates checked `isLoading` only (in TanStack Query v5 a paused or failed query is not loading), and each web and mobile screen hand-rolled its own `?? tier ?? 1` fallback chain.
- **Lesson:** **A money read fails closed on error, paused and missing data, not just loading: the pick and the save are blocked until the read confirms. One shared gate decides it; no screen keeps its own tier fallback.**
- **Guard:** `packages/pricing/src/customer-pricing-gate.spec.ts`, `apps/mobile/__tests__/customer-tier-fallback-pin.test.ts`, web `page.pricing-gate-w725.test.tsx`.

### L-190 · 2026-09-17 · tooling · FG-B (#819) had to be rebuilt, not rebased, after FG-A squash-merged

- **Symptom:** #819 conflicted after a sibling PR squash-merged the schema/contract commit both
  had stacked on locally — a normal rebase/merge treated the squashed content as new, corrupting
  the schema state instead of cleanly resolving.
- **Root cause:** two PRs stacked on a shared, not-yet-landed commit — once the owner squashes
  the first one, that commit no longer exists on master under its original identity, so any
  history-diffing operation sees a phantom conflict between "the same change, twice."
- **Lesson:** **A PR stacked on another PR's not-yet-landed schema/contract commit must be
  REBUILT from a fresh branch off the post-squash master — cherry-picking only its OWN commits,
  never the shared ancestor or a merge commit — once the base PR lands. Never rebase or
  ordinary-merge a stacked branch through someone else's squash.**
- **Guard:** none automatic yet — a landing coordinator diffs `origin/master...HEAD` on the
  rebuilt branch and confirms zero changes under the schema-owning PR's files before pushing.
- **Recurred 2026-10-02 (landing windows D to I):** squashing a stacked parent made each child conflict add/add on the parent's own files (#3025 to #3046 to #3050; #3044 to #3045), and a merge-tree against the then-current master missed it. Before opening a window simulate the whole order: for each PR in order run `git merge-tree --write-tree <cur> <head>`, then `git commit-tree <tree> -p <cur>` as the next base; a conflict at step N means that PR is carried (master merged in, new pin) after its parent lands, never in the same window.

### L-184 · 2026-09-17 · deploy · #777 merged/deployed without its migration or a drift check

- **Symptom:** #777 merged and deployed with a new `migrations/` folder, but the migration was
  never applied to prod and the post-deploy drift run never happened — undetected for ~26 hours.
- **Root cause:** the standing deploy flow assumes a migration ships and gets applied together,
  but nothing gates the LANDING of a migration-carrying PR on the owner having applied it, and
  `post-deploy-check` (the thing that runs automatically) has no drift check in it.
- **Lesson:** **A PR that adds a `migrations/` folder is not LANDED until the owner has applied
  it to prod AND the drift run shows exit 0 — a migration is authorized before merge, never
  assumed to happen after. The merge coordinator checks
  `git diff --name-only <base>..<merge> -- apps/api/prisma/migrations` on every landing.**
- **Guard:** none yet — propose the merge coordinator's landing checklist running that diff as a
  hard gate, and/or folding a drift check into `post-deploy-check` itself.

### L-205 · 2026-09-18 · testing · regression tests pinned literal source text, not behavior

- **Symptom:** `touch-reveal-b511.test.ts` and `edit-line-item-row-b513.test.ts` both asserted a
  full literal-source-text match on a JSX className. A purely additive `cn(TAP_TARGET, "...")`
  wrapper (same classes, behavior still correct) broke both, because the source text was no
  longer that exact string.
- **Root cause:** the assertion pinned SOURCE TEXT, not the behavior the tests were meant to
  guard (a control staying reachable/correctly sized) — coincidence-based in both directions: it
  breaks on harmless changes and can just as easily PASS a real regression that preserves the
  substring.
- **Lesson:** **A regression test must assert the underlying behavior (DOM state, computed
  style, an element's actual reachable size), never a scrape of the source file's literal
  text.**
- **Guard:** the fix (rewriting both to DOM-behavior assertions) is being built into #910.

### L-176 · 2026-09-16/22/23 · tooling · worktree without its own node_modules resolves to the main checkout (recurred three times: 2026-09-22, 2026-09-23)

- **Symptom:** a worktree with no `node_modules` of its own resolved workspace deps up to the
  MAIN checkout's — a stale compiled `@routeflow/pricing` dist threw a missing-function error.
  RECURRED 2026-09-22, twice: after a `@routeflow/pricing` change landed on master, other
  worktrees' `packages/pricing/dist` stayed stale, so api/web tests there imported the OLD money
  math and silently produced wrong zeros or drift instead of an error — same root cause, a
  quieter failure shape (wrong numbers, not a thrown missing-function error). RECURRED a third
  time, 2026-09-23 (B660 PR B lane, `apps/web` + `@routeflow/returns`, same worktree/session, no
  master-sync involved): editing `packages/returns/src/*.ts` had zero effect on a web dialog test
  (still failing on the PRE-fix value) though the package's own source-direct suite passed —
  `apps/web`'s jest config has no `moduleNameMapper` for `@routeflow/returns` (unlike
  `apps/mobile`'s), so it resolves via `node_modules` → `package.json`'s `main`/`types` → the
  STALE PREBUILT `dist/index.js`. Fixed by `npm run build -w packages/returns`; not a pipeline
  risk since turbo's task graph rebuilds it correctly during `npm run verify`.
- **Root cause:** npm workspace symlinks/junctions in a worktree missing its own `npm ci` fall
  back to whatever the main checkout last had installed/built — never a guarantee of freshness.
  The third recurrence adds a distinct wrinkle: even within one freshly-`npm ci`'d worktree, a
  consumer's jest config may resolve a package via prebuilt `dist` instead of live `src` absent a
  `moduleNameMapper` override — inconsistent per app, so one app going green proves nothing about
  another.
- **Lesson:** **A worktree needs its OWN `npm ci` before running web/api tests. After any
  `packages/*` change lands on master, rebuild the shared dist in EVERY worktree that will test
  against it (`npx turbo run build --filter=@routeflow/pricing --force` after fetching master),
  not just the main checkout — a stale `packages/pricing/dist` can fail quietly (wrong money
  values) as easily as it fails loudly (a missing-function throw). Same rule applies mid-session,
  same worktree: after editing a
  workspace package's own `src`, before trusting a DIFFERENT app's test result against it, check
  that app's jest config for a `moduleNameMapper` override — absent one, `npm run build -w <pkg>`
  first.**
- **Guard:** still none automated after two recurrences — propose a pre-test check comparing
  `packages/*/dist` mtimes against `src`, or a verify-chain step that refuses to run tests when
  `dist` is older than `src` for any workspace package; the third recurrence's specific gap (which
  consumers lack a `moduleNameMapper` for which package) would need the same kind of check.

### L-193 · 2026-09-17 · tooling · bugs.mjs index carries catalogue-only fields forward BY ID POSITION

- **Symptom:** renumbering 17 filed bug records (to dodge an id collision) then running
  `bugs.mjs index` scrambled every shifted row's `symptom`/`filedAt` onto the WRONG finding — the
  new id briefly carried one finding's title with a different finding's symptom text.
- **Root cause:** catalogue-only fields (`symptom`, `filedAt`) have no home in a record's own
  front matter, so `index` cannot re-derive them — it carries forward whatever the PRIOR
  catalogue row held at that SAME id, which after a rename is a stale, orphaned row.
- **Lesson:** **`bugs.mjs index`/`expand` carry a catalogue-only field forward by id lookup, not
  by identity — renaming a record's file to change its id does NOT bring these fields with it.
  To renumber, pull each row's ORIGINAL entry from git history, remap only `id`, and splice it
  back directly; never trust `index`'s carry-forward across an id change. Diff for net-zero
  before committing any bulk-id rewrite.**
- **Recurred 2026-10-02:** marking bugs fixed with `move` + `already-fixed` writes the ledger but leaves each record's `closed:` flag to the refresh. Run `node scripts/campaign/bugs.mjs sync`, then the read-only `sync --check` ("N record(s) mirror the ledger") and the full `self-test`, before the commit; `campaign-check` does not cover the record-to-ledger mirror. #3062 skipped it and master's self-test (T13b/R9) stayed red until #3067.
- **Guard:** none yet — propose a `bugs.mjs renumber <old> <new>` command doing the safe remap
  atomically, or a self-test asserting `index` refuses/warns on a renamed fixture.
  The record-to-ledger mirror is pinned by `bugs.mjs self-test` T13b/R9 (run by `common/bugs-self-test-script.spec.ts`).

### L-167 · 2026-09-16 · domain · #781 (B156/B158/B170)

- **Symptom:** three separately-reported bugs all traced to the same root cause — a
  customer-list filter predicate living in more than one place.
- **Root cause:** `findAll`'s `where` clause and `exportCustomers`'s hand-rolled one had drifted
  apart, and neither was consulted by the removed-customer guard.
- **Lesson:** **When an entity has more than one read/export/guard path, its filter predicate
  belongs in exactly ONE shared builder consumed by all of them — call-site-specific copies will
  silently drift, and each drift surfaces as its own "unrelated" bug report.**
- **Guard:** shared `buildListWhere()` backs `findAll`, `exportCustomers`, and the status-change
  guards; a test asserting every consumer calls the _same_ function reference (not just a
  matching result) is flagged, not yet added.

## Archived 2026-11-12 — zero outside citations, no repo guard; headroom for L-374, L-375 (bookkeeping for windows 32 and 34)

### L-355 · 2026-10-30 · process · a train built on an older master proves carry-over by the old-to-new delta being only master files, byte-identical, not by a patch-id against a moved master

- **Symptom:** a re-pinned train showed a "different" patch-id from the gated sha; the comparison had been run against the wrong master, so a safe update looked like drift.
- **Root cause:** a patch-id depends on the base; once master moves, the same member diff hashes differently, so the check says nothing about carry-over.
- **Lesson:** **For a train rebuilt on a newer master, show that every file that changed between the gated and the new head is a master-only file with identical bytes on master, and that the update merge's `git show --remerge-diff` is empty. Use patch-id only against the same base.**
- **Guard:** none automatic; the train PR body lists the old and new head and the delta file list. Cf. [[L-350]]. Extended 2026-10-31: a PASS read carries over a merge only when the remerge-diff is empty. An empty merge-up of master into a stacked train keeps every gate; any non-empty remerge needs a delta read of its own.

### L-347 · 2026-10-25 · process · a wording or format sweep changes strings only; a behaviour or number-format edit in it goes back out (W-785)

- **Symptom:** the sentence-case text sweep needed five revert commits in review: behaviour changes, money and quantity formatting, and files other lanes were editing.
- **Root cause:** an author rewriting a screen's text also tidied labels the code branches on, number formats and handlers nearby, and the diff was too wide to show it.
- **Lesson:** **A text sweep PR edits string literals and CSS casing only. Anything a branch, a test oracle or a formatter reads, and every file another open lane owns, stays out. Review diffs the sweep for non-string hunks first, and splits the sweep by area so each PR is small enough to read.**
- **Guard:** none yet; propose a check that lists non-literal hunks in a PR titled as a text sweep.

## Archived 2026-11-12 — zero outside citations, no repo guard; headroom for L-376..L-378 (bookkeeping for windows 35 and 36)

### L-350 · 2026-10-25 · process · a train merge checks the SA merge preconditions of every PR it carries, not only the green checks

- **Symptom:** a money PR in the B297 chain went live in a train on 10-12 without the owner sizing run its SA ruling required before merge, and a later member's same-window condition was skipped too. The after-the-fact sizing run was clean, so no data was wrong, but the gate had not been checked by anyone.
- **Root cause:** the train checklist covered CI, review passes and the migration order. The conditions an SA ruling attaches to a PR (an owner count first, a same-window partner, a deploy order) lived in the ruling, and nobody read the ruling at assembly time.
- **Lesson:** **When a train is assembled, read each carried PR's SA ruling for merge preconditions (owner-run counts, same-window partners, deploy order, owner sittings) and write them next to the PR in the train list. A condition not met at the merge sha ejects the PR, however green its checks are.**
- **Guard:** none automatic; the train list names each PR's SA preconditions and the Lead checks them at the cut (row 428). Cf. [[L-337]].

### L-362 · 2026-10-31 · tooling · a heavy-slot job runs the scripts of the tree it was started from; start it from the tree whose scripts you want

- **Symptom:** a slot waiter started from the main checkout used its stale `scripts/lib/heavy-slot.mjs`, which lacked the capped-label rule, and blocked the queue for jobs that the newer script would have let through.
- **Root cause:** the slot's queue rules live in the script file of whichever tree launches the waiter; the main checkout was behind master, so an old policy ran beside newer waiters.
- **Lesson:** **Start a slot job from the tree whose copy of the slot scripts you mean to rely on (a fresh master worktree), and check that copy carries the rule you depend on before queueing. A stale checkout is not a neutral launcher.**
- **Guard:** none automatic; the dispatch note names the tree the slot job starts from. Cf. [[L-354]].

### L-365 · 2026-10-31 · tooling · a scoped jest run in a tree whose verify is still running overwrites the campaign report with a partial one; run pre-checks first or elsewhere

- **Symptom:** a verify finished with every Turbo task passed (10 of 10, no `Failed:` line at the start of a line) and still exited 1: its trailing `campaign-check` failed.
- **Root cause:** a scoped jest run in the same tree, started while verify was running, overwrote the gitignored `.campaign/runs/<workspace>.json` with a report of only the specs it ran; `campaign-check` then read that partial report. Grepping the log for the word "Failed" also matches test names.
- **Lesson:** **Never run jest in a tree while its verify runs: order pre-check items before the verify, or run them in another worktree. If it happened, regenerate the report with that workspace's full suite and re-run `node scripts/campaign-check.mjs` alone; the Lead may accept the verify on that evidence without a full rerun. Judge a verify by Turbo's `Failed:` line at line start, never by grep for the word.**
- **Guard:** the by-hand train pre-check orders its scoped jest items before the verify and runs none beside it. Cf. [[L-359]].

## Archived 2026-11-12 — zero outside citations, no repo guard; headroom for L-379 (bookkeeping for window 37)

### L-356 · 2026-10-30 · tooling · a failed merge in a tree whose hooks cannot run looks exactly like a conflict; classify by unmerged files first

- **Symptom:** a 14-member train pass reported CONFLICT for every member, though no member overlapped another.
- **Root cause:** the commit-msg hook (commitlint) needs `node_modules` in the tree; a fresh worktree had none, so every merge commit was refused and the script read the non-zero exit as a conflict.
- **Lesson:** **Call a merge conflicted only when `git diff --name-only --diff-filter=U` lists files. Any other non-zero exit is a tooling failure: fix the tree (`npm ci --ignore-scripts`) and rerun before telling anyone a member needs work.**
- **Guard:** the train assembly script splits the two cases. Cf. [[L-354]].

## Archived 2026-11-13 — zero outside citations, real spec guard; headroom for L-380..L-382 (bookkeeping for the ux-eval-batch1, site-print-and-headings and counter-date-scan-clock fixes)

### L-339 · 2026-10-24 · domain · a lock-wait bound must be the first statement of the transaction (#3628)

- **Symptom:** a product create waited 8.1 s on an advisory lock, then failed with P2028 and held a pooled connection the whole time.
- **Root cause:** Prisma's interactive-transaction timeout cannot interrupt a statement already waiting on a lock, so the wait was unbounded until the lock freed.
- **Lesson:** **Bound lock waits inside Postgres: make `SET LOCAL lock_timeout` the FIRST statement of the transaction. A client-side transaction timeout does not stop a statement blocked on a lock.**
- **Guard:** `apps/api/src/common/stock-tx.spec.ts`, `products.create-under-load.db.spec.ts`.

### L-343 · 2026-10-24 · domain · an optional money input becomes required, and a merge that cannot carry it refuses (#3700)

- **Symptom:** editing items or applying a change request re-totalled an order and dropped its discount, and merges lost it silently.
- **Root cause:** `discount` was an optional parameter of the totals helper, so callers that never passed it compiled cleanly and totalled without it.
- **Lesson:** **Make a money input of a totals helper REQUIRED, so the compiler lists every caller that must decide it. Where an operation cannot carry the value (a merge of two discounted orders), refuse with a code rather than drop it.**
- **Guard:** `orders/order-totals-one-formula.spec.ts`, `ORDER_MERGE_DISCOUNTED`. Cf. the required pack inputs of `mergeIntoStoredLine` (#3594).

### L-348 · 2026-10-25 · tooling · pass test patterns to a child process as an argv array with no shell; on Windows a shell re-splits and re-escapes them (726)

- **Symptom:** a DB-lane test pattern with a space, a bracket or a regex escape reached jest changed on Windows, so the wrong specs ran or none did. Two regexes also lost their escaped backslashes in a review edit.
- **Root cause:** the runner built one command string and let a shell parse it.
- **Lesson:** **Spawn with an args array and `shell: false`, and treat a jest path argument as a regex. A script that forwards user patterns has a spec that feeds it a pattern with a space and a bracket and reads back the argv it produced.**
- **Guard:** `run-db-tests.mjs` `serialDbArgs` and the forwarding specs in `apps/api/src/common/`.

## Archived 2026-11-15 — zero outside citations, real spec guard; headroom for L-383..L-385 (bookkeeping for windows 40 to 42)

### L-342 · 2026-10-24 · domain · send `null` to clear a field and omit it to leave it alone; `x || undefined` cannot clear (#3695, #3622)

- **Symptom:** emptying a payment reference, notes, phone or delivery-window field on an edit form kept the old value, and the stale reference still counted in the duplicate-reference check.
- **Root cause:** clients sent `x.trim() || undefined`. JSON drops `undefined`, and the server reads an absent key as "no change", so a clear looked exactly like leaving the field alone.
- **Lesson:** **An update contract needs three states: a value sets, `null` clears, an absent key leaves alone. Type update DTOs as `string | null` and convert an emptied input to `null`. A cleared identifier carries no dedupe identity.**
- **Guard:** `apps/mobile/lib/clearable-field.ts`, `UpdateInvoicePaymentDto` `reference`/`notes: string | null`, `payment-edit-ref.db.spec.ts`.

### L-345 · 2026-10-25 · domain · every recurring Stripe price names a product we own, with a deterministic id; inline `product_data` is for one-time lines only (W-810)

- **Symptom:** a later price push on a subscription born in Checkout failed, and the redelivery that followed never cleared.
- **Root cause:** Checkout's inline `product_data` creates the product inactive, and an inactive product cannot take a new recurring price.
- **Lesson:** **Create one product per plan code and per add-on SKU (`rf_plan_<code>`, `rf_addon_<sku>`), retrieve it first and reactivate it if inactive, and point every recurring `price_data` at it. Read and preview paths make no Stripe write. Test fakes need `products.retrieve`, not just `create`.**
- **Guard:** `stripe-product.ts` with the stateful `fakeStripeProducts` used by the billing specs.

### L-346 · 2026-10-25 · domain · a payment capacity check judges real money on the confirmed basis; an unconfirmed row it displaces is flagged, never allowed to refuse it (W-769)

- **Symptom:** a staff member could not record a real payment because a draft or pending row on the same invoice already used up the balance.
- **Root cause:** the capacity check counted unconfirmed rows as if they were money received, and each writer applied its own version of the check.
- **Lesson:** **Capacity for a PAID write is the confirmed total; DRAFT and PENDING rows count only for writes that are themselves unconfirmed. A paid write that displaces an unconfirmed row flags it for review instead of refusing. The policy and predicate live in `@routeflow/pricing`, and one api file (`confirmed-basis.ts`) applies them for every writer.**
- **Guard:** `payment-confirmation` specs in `packages/pricing` and the writer specs that reach `confirmed-basis.ts`.

### L-352 · 2026-10-29 · domain · a button disabled while pending does not stop a second click in the same frame; a create holds a synchronous per-attempt latch

- **Symptom:** a double-click on a create action sent two POSTs; the second came back 409 "already exists".
- **Root cause:** the loading state disables the button only after a re-render, so a second click in the same frame still submits. Disabling on the pending flag was the approach that did not hold.
- **Lesson:** **Guard every create or money-writing submit with a ref latch set synchronously at the top of the handler and released in `onSettled`, so a failed attempt can retry; the disabled state is cosmetic. Its red-first spec fires two clicks in one tick and asserts one request, then asserts a retry after a failure is sent.**
- **Guard:** red-first specs on the inline product create and the variant create (I-79, d0cd10bd3). Server idempotency stays the second line (cf. L-344).

### L-354 · 2026-10-29 · tooling · a worktree whose hooks directory is missing runs no hooks and says nothing; every tree-making path installs them and a push checks they exist

- **Symptom:** a train branch was pushed from a fresh worktree and its pre-push never ran; earlier the same silence came from a relative shared `core.hooksPath` that a plain `npm ci` rewrote.
- **Root cause:** `npm ci --ignore-scripts`, the rule that stopped husky rewriting the shared hooksPath, also skips creating `.husky/_`, and git treats a hooksPath to a missing directory as no hooks, with no warning. Fixing the install line one way reopened the other way.
- **Lesson:** **Every path that creates a tree (worktree, heavy-slot, dispatch, swarm scripts) installs or copies the hooks itself and refuses a hookless tree. Before the first commit or push from a new tree, assert `.husky/_/pre-push` exists and `check-git-hooks` passes; a push that ran no hook is unverified, whatever it printed.**
- **Guard:** `worktree.mjs` refuses a hookless tree (B642, #3880); heavy-slot, dispatch and bug-swarm trees ensure hooks (#3951); new trees copy hooks (#3956); `scripts/check-git-hooks.mjs`. Cf. archived L-263, L-274.

### L-371 · 2026-11-06 · domain · a default and a backfill reach rows that exist and rows created; a row moved into a role gets the role's defaults from the code that moves it (SA-1050 A-5)

- **Symptom:** a migration appended `BAD_DEBT` to every existing OPERATOR's deny list and set a column default for new rows, yet an admin moving a DRIVER or CUSTOMER to OPERATOR left that row at `{}`: an operator with write-offs on by default.
- **Root cause:** a column default and a one-time backfill are keyed on a row existing or being created, not on a row changing into the audience; `updateUser` changed the role and nothing else.
- **Lesson:** **When a default belongs to a role, apply it in the one service method that moves a row into the role, in the same update that changes the role, decided by the server and never the DTO. Write a red case for each source role and guards for a move out, a same-role save and a self edit; pin the API literal to the shared source of the default set.**
- **Guard:** `OPERATOR_DEFAULT_DENIED_GROUPS` (`auth/permissions/operator-default-denied.ts`) pinned to the OFF set of `GROUP_INTRODUCED` in `permission-groups-contract.spec.ts`; `users-operator-entry.db.spec.ts` A5-1 to A5-7 (the two source-role rows were red on the unfixed service; two guard rows were added after a mutant survived). Cf. [[L-301]].

### L-372 · 2026-11-06 · security · a rotation resets every stored copy of the secret, a derived hash included, and an output scan covers every exit that holds the secret in scope (#4232)

- **Symptom:** (review notes on #4232; nothing leaked) the invite rotation cleared the code and its expiry but not `inviteTokenHash`; and the "no digest in the output" scan ran on the dry run, the no-backup refusal, the stale refusal and the committed apply, not on the compare-and-swap refusal, the one path with a planned digest beside the message.
- **Root cause:** the rotation was written against today's columns: the hash column is empty and unread, and in this codebase a NULL expiry counts as live, so a later backfill would bring a rotated link back. The scan list was the paths the author thought of.
- **Lesson:** **The SET of a rotation names every column that can resolve the secret (code, hash, expiry) and a row asserts each; sequence a hash backfill after any pending rotation. An output scan lists every exit that has the secret in scope, refusals first. A plan file that holds digests is mode 0600, expires in 24 h and is rewritten as spent after the commit.**
- **Guard:** `ef87ea532f` (plan file 0600, 24 h limit, spent plan holds no digest); P-1 to P-4 in `common/portal-invite-census.db.spec.ts`. Open: B1291 (the CAS refusal scan), B1292 (the hash). Cf. [[L-188]].

### L-373 · 2026-11-06 · web · a percentage padding resolves against the parent's width; size a centred box with min(max, 100% - gutter) and fixed padding, and make the source scan read every spelling (#4234)

- **Symptom:** on a wide screen the home founder card grew to 1,640 px and its text sat in a narrow strip, with about 360 px of padding per side; the no-JS hero had the same shape.
- **Root cause:** the side padding was a percentage half-gap, `(100% - 1200px)/2`, and a percentage padding resolves against the parent's width, not the box's own width.
- **Lesson:** **A centred box on a page grid is `width: min(<grid>, 100% - <gutter>)` with a centring margin and a fixed clamp padding, never a percentage half-gap. A static scan for the bad shape normalises whitespace, covers the equivalent spellings (`calc(50% - N)`, a custom property holding the half-gap) and walks the whole stylesheet tree.**
- **Guard:** `site-founder-card-width.static.test.ts` (card width; a scan of `css/` and `graphics/` for one spelling). Open: B1294 (the other spellings). Cf. [[L-364]].

## Archived 2026-11-19 — zero outside citations, no repo guard; headroom for L-394 (bookkeeping for #4367)

### L-361 · 2026-10-31 · deploy · a window script reads the watchdog deadline from the log line of the pid it started, and reads that log with `grep -a`

- **Symptom:** a window script took its "time left" from the last deadline line in the watchdog log. The log is appended by every run, so the tail could hold the previous run's deadline, already in the past; acting on it flips the repo private while a deploy is still building. A plain `grep` on the same log also printed "Binary file matches" and no deadline at all.
- **Root cause:** the log is shared by every watchdog run and holds bytes that grep treats as binary; "the newest line" was assumed to mean "my watchdog's line".
- **Lesson:** **Start the watchdog, keep its pid, and read the deadline only from the log line that names that pid; read the log with `grep -a`; if no line for the pid appears, stop and ask instead of falling back to the tail.**
- **Guard:** none automatic; the window script is owed this change. Cf. [[L-357]].

## Archived 2026-11-19 — zero outside citations, no repo guard; headroom for L-395, L-396 (bookkeeping drafts for #4363)

### L-359 · 2026-10-30 · process · a train is pushed only after the CI-equivalent verify; type-checks plus one test file is not a gate, and CI is read by its closing Failed line

- **Symptom:** a 13-member train pushed after clean merges, api and web type-checks and one test file went red in CI in three members (a web suite pinning an older unit rule, an api spec expecting another warning code, a writer-inventory spec). The first read of the log took one lane's "passed" counts for the whole api.
- **Root cause:** each member's PASS was read at its own head; master-wide pins only fail on the merged tree, and the pre-push verify was skipped. A workspace's log holds several test lanes, so one lane's counts are not its result.
- **Lesson:** **Run the CI Verify equivalent in the train tree (`FULL_VERIFY=1 npm run verify`) through the heavy slot and read it to the end before pushing a train; with a T1 member add the full DB lanes. Read CI by the closing `Failed:` line, never by one lane's counts.**
- **Guard:** the train PR body states the command and the counts. Cf. [[L-353]]. A DB spec that needs a built artifact (the api dist) ships with the CI step that builds it, and a job that shows 0 steps after a few seconds has failed, not queued. The pre-check also runs `api-error-codes-parity` and `permission-coverage`: a member's bare error-code string in a web file passed every member read and went red only on the merged tree, because that spec scans web and api alike.

### L-329 · 2026-10-21 · tooling · an Expo web export can reuse a shared Metro cache and bake another build's EXPO_PUBLIC_* values; export with --clear and assert the bundle

- **Symptom:** a phone proof build for #3553 from a fresh worktree, with `EXPO_PUBLIC_API_URL` and `EXPO_PUBLIC_BUILD_SHA` exported, came out pointing at another lane's API (`localhost:3000`) with an empty build sha.
- **Root cause:** Metro's transform cache is shared across worktrees on one machine, and a cached transform with an earlier inlined env was reused. The export itself succeeded with no warning.
- **Lesson:** **Every Expo web export used for a proof or a deploy runs `npx expo export --platform web --clear`, then greps `dist/_expo/static/js/web/*.js` for the exact API base URL and the full build sha before any capture. A substring check like "3310" is not proof: grep the whole value.**
- **Guard:** none automatic; the sign-in screen's `build <sha7>` (`lib/build-info.ts`) is the on-screen check. Cf. [[L-265]] (stale build output in a proof).

## Archived 2026-11-21 — superseded by L-386 or L-391, promoted to CLAUDE.md, or hard-guarded by a spec; headroom for L-397 to L-401 (bookkeeping for window 38)

### L-358 · 2026-10-30 · tooling · api check-types in a tree that did not build the workspace packages drowns in TS2307; build `packages/*` first

- **Symptom:** the api type-check on a freshly installed train tree reported 913 diagnostics (baseline 551), nearly all "Cannot find module '@routeflow/pricing'".
- **Root cause:** `@routeflow/pricing`, `returns` and `scanning` resolve their types from `dist/`; `npm ci --ignore-scripts` builds nothing, so every importer fails.
- **Lesson:** **Before reading a type-check count in a new tree, build the workspace packages that publish `dist/`. A count far above baseline with TS2307 on a package name is a missing build, not a member defect. After a `packages/*` change lands or is edited, rebuild `dist/` in every tree that tests against it: web specs import the built `dist`, so a stale one fails silently with wrong money figures, not an error (archived L-176).**
- **Guard:** the train check script runs the package builds first, then api and web check-types.

### L-322 · 2026-10-20 · testing · a move-only extraction re-runs the static source-pin specs, and the pin reads the moved files too

- **Symptom:** a refactor that only moved code into new files passed a move-only review and its unit tests, then failed the pre-push run: specs that read a source file's text and assert on it no longer found the code.
- **Root cause:** a source-pin spec asserts on one named file; moving the code out makes the assertion fail (or, worse, pass vacuously when it pins an absence). A diff review of a pure move cannot see that.
- **Lesson:** **After a move-only extraction run every static source-pin and scan spec that names the touched files, and repoint each pin to read the original AND the new files (a shared source reader), so it keeps guarding the code wherever it lives. A move-only review does not replace the run.**
- **Guard:** none automatic; pins that walk the tree through `apps/api/src/testing/source-scan.ts` survive a move, single-file pins do not. Cf. [[L-205]].

### L-323 · 2026-10-20 · testing · a changed-since pre-push skips repo-wide static scans, so a train gate runs them in full

- **Symptom:** a branch passed the fast pre-push (`--changedSince`) and a repo-wide static scan (such as the accessible-labels scan) then failed on the train tip.
- **Root cause:** an affected-only run selects specs by the files a branch touches; a scan that walks the whole repo has no dependency edge to the changed file, so it is never selected.
- **Lesson:** **Treat the fast or affected run as a convenience, not a gate. A train or merge gate runs the repo-wide scans in full (`FULL_VERIFY=1`) on the landing tree, whatever the members ran alone.**
- **Guard:** `FULL_VERIFY=1` in the train gate; none automatic for a single branch. Cf. [[L-290]]. Extended 2026-10-21: a builder's targeted gate (touched specs only) missed three whole-source structural pins in one night (an "only N callers" billing pin, an "every DB-writing script is guarded or exempt" guard, a mobile source-regex pin), because pins live outside the touched files. Before reporting, a builder runs the WHOLE jest of every touched workspace (through the heavy slot, [[L-325]]).

### L-282 · 2026-10-08 · deploy · a feature PR never adds or changes tenants or rows in the shared e2e seed that runs against production

- **Symptom:** recorded by the 2026-10-08 operating review; the incident detail is in the lead's notes.
- **Root cause:** the e2e seed runs against production after every deploy, so a tenant a feature PR adds to it is created for real by the next post-deploy E2E.
- **Lesson:** **The production e2e seed gains a tenant or row only through its own reviewed PR, never inside a feature PR. Test data follows the approved test-tenant policy (CLAUDE.md "Test tenants & real-client data").**
- **Guard:** standing rule plus the e2e-seed review checklist; no script yet.

### L-247 · 2026-09-29 · testing · swapping a constructor dependency has construction sites tsc does not check (#2241)

- **Symptom:** #2241 replaced `EntitlementsService` with `EntitlementAuthority` in two services; 12 specs
  built those services with a `useValue` stub of the dead dependency, and only a boot or a spec run
  shows a wrong provider (the L-113 class).
- **Root cause:** a Nest constructor change is type-checked at the class, but every spec provider
  array and every importing module is a construction site that `useValue` stubs and mocks hide from
  tsc.
- **Lesson:** **When a constructor dependency is added, removed or swapped, grep every construction
  site of the class (spec provider arrays, other modules' providers, test builders) and change them in
  the same PR; then boot the real container.**
- **Guard:** the compose boot gate (`local:up`) proves the real DI graph; no automated
  construction-site scan yet.

## Archived 2026-11-23 — zero outside citations, no repo guard; headroom for L-402 (bookkeeping for window 39)

### L-327 · 2026-10-20 · testing · a more specific refusal added ahead of an existing guard is grepped against every spec that pins the old generic code

- **Symptom:** a new coded refusal (a bill with cash payments, BILL_HAS_PAYMENTS) was added ahead of the generic state guard; race and concurrency specs that pinned the old generic code then failed on the combined tree.
- **Root cause:** those specs asserted the old error code as a stand-in for "the second writer lost"; the new guard fires first on the same input, so the invariant still held but the expected code was stale.
- **Lesson:** **When a new guard or error code is inserted ahead of an existing one, grep the specs for the old code and update each; keep the invariant the spec proves (one writer wins, nothing written) and change only the expected code, never loosen the assertion to accept any error.**
- **Guard:** none automatic; the train gate runs the full suite (cf. [[L-264]]).

## Archived 2026-11-23 — guard owed and never built, no outside citations; headroom for L-403 (bookkeeping for window 41)

### L-379 · 2026-11-12 · process · a hold or fix order is issued only after the reviewer's verdict and browser evidence are posted; the order carries their board comment ids (#4302)

- **Symptom:** a hold and a one-case fix order for #4302 went out from an interim reading, before the reader's FAIL (board 6819958479) and the browser evidence (6819958939, which found more than the reader's MUST) were posted. It cost a round.
- **Root cause:** the order was written from a partial read; nothing required it to name the evidence it rested on.
- **Lesson:** **An order that holds a PR or tells a lane what to fix names the board comment ids of the verdict and of the browser evidence it rests on, and is not sent until both are posted. A fix scoped from an interim read is re-scoped when the evidence lands.**
- **Guard:** owed, NOT BUILT YET: a required field in the lead's order template holding the board comment ids of the verdict and of its evidence. No file in the repo carries it today.

## Archived 2026-11-24 — zero outside citations, no live entry cites them; headroom for L-404..L-408 (bookkeeping for window 46)

### L-326 · 2026-10-20 · testing · a migration that retires a known edge updates, in the same train, every spec that pins the edge's old behavior

- **Symptom:** after a column widen retired a rounding edge (B296, a 4-dp rate), a spec that asserted the old 4-dp clamp stayed in the tree; it was green on its own branch and red only on the combined R5 tree.
- **Root cause:** the pin lived in a different branch from the migration, so neither branch's run held both the new column and the old assertion, and a diff review cannot see a spec that asserts a behavior the migration removed.
- **Lesson:** **When a migration retires a known edge (a widen, a dropped clamp, a new constraint), grep the specs for the edge's bug id and its old literal values in the same train and update each pin to the new rule; the pin goes red only on the combined tree, so run it there before the push.**
- **Guard:** none automatic; the train gate runs the full suite on the combined tree (cf. [[L-264]], [[L-323]]).

### L-328 · 2026-10-21 · security · a same-origin form POST under `Referrer-Policy: no-referrer` sends `Origin: null`; an Origin-equals-Host check then refuses every login

- **Symptom:** after the control dashboard set `Referrer-Policy: no-referrer`, every login was refused with 403, although the page and the form were on the same host.
- **Root cause:** browsers send `Origin: null` on a form POST when the referrer policy is `no-referrer`. The CSRF check compared the `Origin` header with the served host, so the literal "null" never matched (`apps/control/src/http/headers.ts:13`, `originOk` before `POST /login` in `apps/control/src/http/server.ts`).
- **Lesson:** **A strict Referrer-Policy changes what `Origin` a form POST carries. An Origin-equals-Host check must either accept `Origin: null` only when `Sec-Fetch-Site: same-origin` is also present, or the page must not use `no-referrer` for its own forms. Test the real form submit in a browser, never a hand-built request with a correct Origin.**
- **Guard:** none automatic yet; prove any CSRF or header change with a browser form submit. Fixed in `apps/control` (`Referrer-Policy: same-origin`; `originOk` accepts `Origin: null` only with `Sec-Fetch-Site: same-origin`), pinned by `apps/control/test/login-origin.spec.ts`.

### L-366 · 2026-10-31 · testing · a wrapper must accept only values its inner guard accepts; a safety guard is never widened to fit the wrapper

- **Symptom:** a full DB lane run with `RF_DBSPEC_HOST=127.0.0.2` failed 441 of 444 suites after a long wait, each with "Refusing to run DB-backed specs against a target that is not provably local".
- **Root cause:** `scripts/local-db-specs.mjs` accepts `localhost` or any 127.x.x.x address, but `requireLocalDatabaseUrl` (`apps/api/src/common/testing/db-spec.ts`) allows only localhost, 127.0.0.1, ::1 and postgres. The wrapper passed its own check and the inner guard then refused every suite. The host was chosen to route around a relay holding a port, which is an environment fault.
- **Lesson:** **Every value a wrapper accepts must also pass the guard behind it: share one allow-list, or pin the wrapper's accepted set against the guard. A safety guard is never edited inside a train; an environment fault (a relay holding a port) is fixed, or routed around on another host, not by widening the guard.**
- **Guard:** none yet; a spec pinning the wrapper's accepted hosts against the guard is a named follow-up. Cf. [[L-363]].

### L-374 · 2026-11-12 · testing · a spec that counts log lines across a loop owns its clock when the code under test rate-gates by wall time (B5-5, #4274)

- **Symptom:** CI Verify failed `prisma/prisma-call-place.spec.ts` B5-5 with "Expected length: 2, Received length: 3": one call site logged twice. Local runs and the earlier CI runs passed.
- **Root cause:** `tenant-context-guard.ts` lets one capture key log again after `CAPTURE_GAP_MS` (1000 ms, gate at `:139-140`) and reads time as `opts.now ?? Date.now`, bound once at module load. The spec's 1000-read loop was one line only while it stayed inside that second; a slow runner crossed it. The same unpinned loop sat on master since `8f73cf3880` (the guard itself landed in `9c743285ed`, B1285).
- **Lesson:** **A test that counts what a time-gated component emits across a loop installs its own clock for the module under test (a `jest.mock` factory that holds `Date.now` while the module loads and restores it in `finally`), and keeps one case that advances the clock past the gap and expects the next emit. Prove the cause by jumping the clock, not by throttling the machine.**
- **Guard:** `prisma/prisma-call-place.spec.ts` B5-5 (frozen clock) and B5-5b (advance 1001 ms, the same site logs again). Cf. [[L-353]], [[L-370]].

### L-378 · 2026-11-12 · testing · a hand-over test runs the real scan detector with a full-length code; a mocked detector and a short code cannot see a dropped first key (#4302 review)

- **Symptom:** in PR #4302 (merged as 1c22822497, head 15137041c9, with the fix) the order builder's line handle handed focus to product search, but the first key of a scan had already gone to the handle, so the lookup lost its first character (board 6819958479, confirmed in a browser run on 6819958939: 5/5 runs, no line added). The PR's test passed.
- **Root cause:** the test mocked `BarcodeScannerButton` and scanned "300", which is under the detector's 6-character gate (`sequence.length >= 6`, `BarcodeScannerButton.tsx:110`), so neither the detector nor the dropped key was exercised.
- **Lesson:** **A test of a focus hand-over during a scan runs the real detector and types a full-length code (13 digits) with the scanner's key gaps, then asserts the lookup got the whole code once. A mock of the component that reads the keys removes the thing under test.**
- **Guard:** `apps/web/app/(dashboard)/orders/_components/CreateOrderModal.scan-from-handle.test.tsx`: the real detector, a 13-digit code from handles 1 and 2 and from the search box; removing the dispatch in `SortableLines.tsx` turns two cells red. Open: only Enter is sent, a CR+LF ending from a handle is not covered. Cf. [[L-376]].

## Archived 2026-11-25 — zero outside citations, real spec guard; headroom for L-409 (bookkeeping for window 47)

### L-370 · 2026-11-06 · domain · a capture gate on a diagnostic is keyed by every field the reader groups by, under one global budget and a bounded map; a coarser key hides the second site (B1285)

- **Symptom:** the dark tenant-context guard captured one stack per second per `kind|model|op`; one hot call site (1,000 reads) took the second's capture and a second site under the same key never reached the log, though the counter stayed true. Scheduled jobs logged no job name at all.
- **Root cause:** the gate key named what the counter answers (what kind of access), not what the log answers (where from); a cron job has no request route to name itself.
- **Lesson:** **Key a rate gate by every field the log line is read by (kind, model, op, call place), put one global per-second budget over it (20) and a backstop on the map size (5,000 entries), and check the shape of the place string before it enters a key. Name each scheduled job's place where the job starts (`@LeaderCron` runs the body at `<area>.<method>`), so the log says which job.**
- **Guard:** `prisma/tenant-context-guard.spec.ts` rows B5-1 (key without `where`), B5-2 (no budget) and B5-4 (no shape check), each red by mutation; `common/call-place.ts`. Open: B1295 (the two queue processors have no row). Cf. [[L-369]].

## Archived 2026-11-25 (bookkeeping for the 2026-11-25 merges) — real test or spec guards; zero outside citations except L-381, which active L-394 cites in its Guard line (Cf. [[L-381]], now an archived id); headroom for L-410 to L-413

### L-381 · 2026-11-13 · web · after print, restore the scroll place on the first ScrollTrigger refresh, not at `afterprint` and not on a timer (B1324)

- **Symptom:** leaving print (preview closed, or the print media query ending) put the page back at the wrong place: the reading position was lost.
- **Root cause:** leaving print rebuilds every trigger. Each refresh records the place, scrolls to the top to measure, puts the place back, then reports. The first refresh after the rebuild recorded the place of the print layout (no pins, a shorter page), so a single restore at `afterprint` was overwritten by the refreshes that run after it.
- **Lesson:** **Save the place when print starts; for the one frame after print ends, put the saved place back on every `refresh` report, with no timer, then stop. Turn off `overflow-anchor` in print so entering it does not shift the page before the place is read.**
- **Guard:** spec 85 T1 reads `scrollY` and the trigger count before print and after returning, on 12 pages at 1440x900 and 390x844. The mechanism is commented in `public/site/js/home-up.js` and `js/site.js` (the same toggle in both; `site-motion-always.static.test.ts` pins that).

### L-398 · 2026-11-21 · web · a file input fires no change when the same file is picked again; clear its value after every pick (#4397)

- **Symptom:** an edited CSV re-picked from the same place kept the old File, and the next Preview ran on stale content.
- **Root cause:** the browser raises `change` only when the selected path differs, and the panel kept the first File in state; the first fix pass tested picking a different file.
- **Lesson:** **Set `input.value = ""` after reading the file on every pick, and test the second pick of the same file (a test that picks two different files proves nothing here).**
- **Guard:** `apps/web/components/import/ImportCsvPanel.repick.test.tsx` (#4397).

### L-397 · 2026-11-21 · web · a Next page file exports only page fields; helpers and components used elsewhere live in their own module (#4370)

- **Symptom:** `tsc` failed TS2344 on two pages (estimates and a platform-admin tenant page), and only in a tree that had a local `.next`; a clean checkout passed.
- **Root cause:** with `.next` present, tsc reads the per-page type guards Next emits, and a guard rejects any export that is not a page field. Two pages exported a date helper and a section component for other files to import.
- **Lesson:** **Move any non-page export out of a `page.tsx` (or layout, route) file into a sibling module before another file imports it, and read a type-check in a tree that has run `next build` or `next dev`, not only a clean one.**
- **Guard:** `apps/web/app/page-file-exports.static.test.ts` (fails on a page file with a non-page export; #4370).

### L-380 · 2026-11-13 · web · a `gsap.matchMedia` condition whose KEY is `all` always matches, whatever its value says (B1324)

- **Symptom:** a print toggle meant to take page motion off for print never reverted: motion stayed on and pages printed blank bands. Changing the condition's value string to screen-only changed nothing.
- **Root cause:** GSAP's `matchMedia` treats a condition named `all` as match-everything and never reads its value. `site.js` declared `{ all: "all", desk: "(min-width: 900px)" }`, so the context was live in print.
- **Lesson:** **Never name a `matchMedia` condition key `all`; name it for what it means (`screen`) and give it the media query. Prove a print branch by emulating print media and reading that the context reverted, not by reading the condition text.**
- **Guard:** `site-motion-always.static.test.ts` computes the condition from the source and requires it screen-only (ledger row B1324/T1 in `site-pin-ledger.json`); spec 85 T1 asserts no `js-motion` in print.

## Archived 2026-11-26 (bookkeeping for the 2026-11-26 merges) — no automatic guard, but no code or test cites it (three finished pipeline packs only); oldest uncited entry; headroom for L-414

### L-300 · 2026-10-12 · domain · an edit screen freezes its diff baseline at edit-open and re-bases only on an explicit reload

- **Symptom:** an edit screen sent every line on save after a background refetch, re-writing untouched lines and reverting another writer's change made in between.
- **Root cause:** the diff of "what changed" was computed against the live query data, so a refetch silently moved the baseline under the user's edits.
- **Lesson:** **Snapshot the server state when editing starts and diff only against that snapshot; send just the fields the user touched. A refetch while editing never re-bases the draft: offer an explicit reload, and let the server reject a stale revision.**
- **Guard:** none automatic; review checks that a save payload is built from the frozen baseline. Cf. archived L-167.

## Archived 2026-11-27 (bookkeeping for the 2026-11-26 merges) — real test or lint guards, no code or entry cites them; headroom for L-415, L-416

### L-387 · 2026-11-15 · testing · a test helper is not named `use*`: the web lint reads it as a hook and fails the PR (#4340)

- **Symptom:** a web PR went red in CI on `react-hooks/rules-of-hooks`: a plain helper in a test file was called from a callback and its name began with `use`.
- **Root cause:** the lint rule keys on the name, not on what the function does; the lane's gate had not run web lint.
- **Lesson:** **Name test helpers for what they return (`makeX`, `renderX`, `withX`), never `useX`, unless the function really is a hook called at a component's top level. Web lint is part of every web PR gate.**
- **Guard:** the web ESLint `react-hooks/rules-of-hooks` rule in `npm run lint`. Cf. [[L-386]].


### L-389 · 2026-11-15 · testing · a source scan's file-walk predicate is pinned by a row that names edge files, and a label type error shows only under the spec ratchet (#4344)

- **Symptom:** a return-address scan walked the API sources with `/.(spec|test).tsx?$/` as its skip filter; the unescaped dot also dropped `common/testing/db-spec.ts` and `smtp-spec.ts`, so the scan read green while skipping both. A reader found it, not the scan.
- **Root cause:** the predicate was never itself tested, and a scan that finds nothing in a skipped file looks identical to a clean file. Separately, a row label written with two quoted pieces was a type error that plain `tsc` never reports, because it skips specs.
- **Lesson:** **Give every scan's walk a row that asserts the named edge files ARE scanned (a helper called `*-spec.ts`, a `.tsx` file) and the excluded kinds are not; escape the dots in a file-name predicate. A spec type error is judged only by `npm run check-types -w apps/api` (the ratchet), and prettier rewrites quoted keys, so a row meant to test a quoted-key spelling tests nothing: label it as a label.**
- **Guard:** the walk row in `apps/api/src/billing/billing-return-paths.spec.ts` (db-spec.ts and smtp-spec.ts scanned, no `*.spec.ts(x)`, at least seven `.tsx` files).


## Archived 2026-11-27 (bookkeeping for the 2026-11-27 merges) — real test or spec guards, no live entry cites them; headroom for L-417 to L-419

### L-376 · 2026-11-12 · web · a text field inside a closing dialog is not a typing target; one predicate decides it for every guard that asks "is a person typing" (#4303)

- **Symptom:** at the till, a scan that started 100-150 ms after Escape in a dialog's text box lost its leading digits and looked up a suffix. A 1-3 digit suffix is a quantity: the next correct scan could ring up x31.
- **Root cause:** a Radix dialog stays mounted with `data-state="closed"` for its 150 ms exit animation and keeps focus in its text box. The refocus and the key redirect both read a focused text box as "a person is typing" and stood down, so the keys died with the unmount.
- **Lesson:** **A guard that asks whether a person is typing asks one shared predicate, and that predicate excludes a field inside a closing dialog. Add no timer, no key timing and no new focus owner for it. Test it with a harness that emulates the exit animation (jsdom has none), at start delays on both sides of the animation, and with both line endings.**
- **Guard:** `insideClosingDialog` in `lib/refocus-scanner.ts` (read by `isTextEntryElement`); `refocus-scanner.test.ts` and `CounterSaleScreen.escape-scan.test.tsx` (removing the predicate turns 18 tests red). Open: Change the price with a code that starts in lowercase (`CounterLinePriceEdit.tsx:252`). Cf. [[L-353]].


### L-399 · 2026-11-21 · security · when a storage key is renamed, the reader drops the old key and logout clears it once; a fallback read keeps a signed-out person signed in (#4371)

- **Symptom:** a buyer who signed in with Google and then signed out was read as signed in again, and revisiting the portal showed it.
- **Root cause:** the Google callback still wrote the pre-namespacing `buyerAccessToken` key, the token reader fell back to it, and logout cleared only the namespaced keys. A second page read yet another key (`buyerToken`) that nothing writes, so its request went out with no Authorization header.
- **Lesson:** **After a storage-key migration the writer stops writing the old key, the reader stops falling back to it, and logout removes it once for browsers that still hold it. Every page reads the token through the one accessor, never by a key literal.**
- **Guard:** `apps/web/lib/buyer-auth.legacy-token.test.ts`, `page.code-only.test.tsx` (callback) and `page.merge-request.test.tsx` (settings), #4371.


### L-402 · 2026-11-22 · tooling · a gate that kills a long child on a time cap reports the timeout as a timeout, never as a genuine failure; the cap is overridable and sized for a loaded host (#4427)

- **Symptom:** the forced `turbo run test --force` in `campaign-check` had a fixed 15-minute cap. On a loaded host the api suite ran longer, `spawnSync` returned `ETIMEDOUT`, and the gate printed "genuine failure"; two pushes were refused on 2026-11-22, each after a 40 to 60 minute verify.
- **Root cause:** the gate read any non-success child result as a test failure. A killed child has no exit status of its own, so a slow run and a red suite looked the same.
- **Lesson:** **When a gate runs a child under a time cap, branch on the timeout first and say so (`TIMED OUT after N min`, still a refusal); keep "genuine failure" for a real non-zero exit. Size the default to the loaded host and let one env var override it (a positive integer; anything else is ignored).**
- **Guard:** `campaign-check-force-timeout.spec.ts` and `campaign-check-freshness.spec.ts` (#4427); `scripts/lib/campaign-force-run.cjs` holds the one parser.

## Archived 2026-11-28 (bookkeeping for window 52) — real spec guards, zero outside citations, oldest of the tie; headroom for L-420 and L-421

### L-405 · 2026-11-24 · domain · a cap on a credit reads the newest sale and prices it through the pool helper, never qty times unit price; a cap only lowers (#4462, W-1316)

- **Symptom:** a return of an item sold before credited today's higher price, more than the customer last paid.
- **Root cause:** the sold-before read only asked whether any invoice line existed ("ever sold?") and priced from the catalog; no read said what was paid last, and a boxed line cannot be priced as qty times unit price.
- **Lesson:** **A read added to answer "ever?" is not an answer to "what, last?": give the new rule its own read, newest invoice first, and price it through the shared helper (`lastPaidCapSubtotal`), where paid and $0 lines pool and boxed lines scale once. A cap returns null when it cannot price (no cap) and only ever lowers; the edit path refuses an override above it with the same figure the quote used.**
- **Guard:** `returns/inline-returns-quote.last-paid-cap.w1316.spec.ts` (red values taken on master), `returns/inline-returns-last-paid-cap.w1316.db.spec.ts`.

### L-407 · 2026-11-24 · security · a redaction is applied where each transport stores its error, with one test per transport branch (#4473, W-1289)

- **Symptom:** staff saw a business's own mail server reply in "Email invoice", "Email reminder" and "Email statement", carrying a recipient's full address and a server IP.
- **Root cause:** every other transport stored `redactAddresses(message)`; the tenant SMTP branch had its own catch and stored the raw string, and no test read the text the staff user sees.
- **Lesson:** **Redact at the place the error is stored for the screen, not only in the log line, and give each transport branch its own test that asserts the staff-visible text. A transport added later with its own catch is a new unredacted exit unless a test names it.**
- **Guard:** `email/email.tenant-smtp-error-redact.w1289.spec.ts` (tenant fail with and without a platform transport, the statement 400, the log line).

## Archived 2026-11-28 (bookkeeping for window 53) — real spec guards, zero outside citations, oldest of the tie; headroom for L-422 and L-423

### L-369 · 2026-11-05 · domain · a tenant-scoped accessor never degrades to the unscoped client; with no business in context a secret read and every write throw

- **Symptom:** a business's own API key sat as plaintext in a shared config row (written before the encryption existed), so it was also in every database backup; and the config service, asked for a value with no business in context, handed back the unscoped client, so a read or a write could land on another business's row.
- **Root cause:** `forTenant()` returned the unscoped client when no tenant id was set instead of refusing, and each AI call site resolved its own key, so there was no single place that asked "which business, whose key, how much spent".
- **Lesson:** **An accessor that is tenant-scoped by contract throws a coded error when the tenant is missing; it never falls back to the unscoped client. Secret reads and every write refuse; other reads may continue with one warning per key. Put every call that spends on a shared key behind one entry (business, key, budget, model, in that order), call its tenant check as the first statement of each caller, and pin the caller list with a census that fails a new site.**
- **Guard:** `system-config-callers.census.spec.ts` (NONE = 0), `system-config.tenant-required.db.spec.ts`, `secret-keys.pin.spec.ts`, `ai-call-sites.census.spec.ts`, `ai-sites.tenant-first.spec.ts`; `report-plaintext-secrets.mjs` counts legacy rows. Cf. [[L-349]] (prove every id is in the tenant), [[L-368]] (one shared predicate).

### L-384 · 2026-11-15 · domain · a rule that is about to become a per-document mode is a REQUIRED parameter that throws when omitted, and every legacy caller states the old mode by name (#4323, W-989)

- **Symptom:** an invoice-level discount must start lowering the sales-tax base for new documents only, while every stored document keeps today's formula. An optional mode would let any caller that forgot it silently total on one formula and re-derive a stored tax rate on the other.
- **Root cause:** the totals and rate-inference helpers had no notion of a mode, and a default would hide the callers that still need a decision (the cutover constant stays null until the owner flips it).
- **Lesson:** **Add the mode as a REQUIRED union on every totals and rate-inference helper, assert it at runtime (a JS caller or a mock gets an error, never a default), have each existing caller pass an exported legacy constant by name so a grep lists the sites still to thread, and derive a document's mode from its immutable creation time so a stored document keeps its formula for life.**
- **Guard:** `packages/pricing/src/discount-tax-base.spec.ts` (an omitted mode throws in `computeInvoiceTotals`, `saleTotals`, `sumInvoiceTotals` and the rate inference; PRE_TAX 8 / 88 against LEGACY 10 / 90); the compiler for every typed caller. Cf. archived L-347.

## Archived 2026-11-29 (bookkeeping for window 54) — real spec or self-test guards, zero outside citations, oldest of the tie; headroom for L-424 to L-426

### L-375 · 2026-11-12 · domain · a flag the middleware reads to route a browser is set by every path that starts a session, impersonation included (B1304)

- **Symptom:** "Sign in as admin" from a browser that also held a buyer session bounced `/dashboard` to `/login`: the guard read the browser as buyer-only.
- **Root cause:** `resolveOperatorPathGuard` trusts the `rf-op-auth` presence cookie, which a normal operator sign-in sets; `setImpersonation` stored the tokens but never set the cookie.
- **Lesson:** **Every code path that makes a browser an operator (sign-in, impersonation, any future switch) calls the one helper that sets the presence cookie, and every exit path clears it unless the browser holds operator tokens of its own. Test it through the real guard with no mocks of the helpers.**
- **Guard:** `lib/impersonation.presence.test.ts` (5 tests, real guard and helpers). Open: the automatic exits in `lib/api-client.ts` clear the tokens but not the cookie (see the register). Cf. [[L-369]].

### L-382 · 2026-11-13 · web · a reveal reached at rest is recorded as played at once; one played-list serves every reveal path (B1324)

- **Symptom:** on the marketing pages a section already on screen at load, an anchor arrival, or the return from print blanked its text and faded it back in, or replayed a timeline on the next scroll.
- **Root cause:** each reveal path (per-element reveal, settle, timelines) kept its own memory of what had played, and a trigger reached inside a ScrollTrigger refresh recorded nothing. `once: true` was tried as the record and abandoned: it removes the trigger, which shifts the trigger list under later refreshes and changes the trigger count against a fresh load.
- **Lesson:** **Keep ONE played-list for every reveal path. A trigger reached at rest (inside a refresh, from an anchor, on the print return) is pushed to it at once and leaves its content as it is; only a callback from a scroll update plays. Never use `once` as the record.**
- **Guard:** `apps/web/e2e/85-site-proof-pages.spec.ts` T1 (same trigger count as a fresh load after print) and T2 (no heading waits for a scroll), and its replay cell, which asserts the at-rest precondition before it measures. Cf. [[L-377]].

### L-395 · 2026-11-19 · tooling · a guard that matches file names read from `+++ b/` diff headers decodes git's C-quoting (or takes names from `-z` output), and withholds any name git quoted (#4363)

- **Symptom:** the push guard printed, or failed to match, a path whose name held unusual bytes: git writes such a name in double quotes with octal escapes, and the `b/` prefix then sits inside the quotes.
- **Root cause:** the header parser took the bytes after `+++ ` as the name, so a quoted name was matched, and echoed, in its escaped form.
- **Lesson:** **Take names from NUL-separated output (`-z`) where git offers it; where only a header line exists, decode the quoting (octal bytes, backslash escapes, the prefix inside the quotes) before matching, and never print a name git quoted. A guard's output names shas and counts, not the text it matched.**
- **Guard:** `scripts/leak-check.self-test.mjs` cases for quoted and variant file names in hook and range mode (red before the round-1 fix); `parseHeaderPath` in `scripts/leak-check.mjs`.

### L-367 · 2026-10-31 · deploy · a hosted job's timeout is sized from its measured stages with headroom; a cancelled run is read by its annotation, and a local verify red mid-chain hides every later step

- **Symptom:** train Y's hosted CI run was `cancelled` after 30 minutes. Turbo's 32 tasks had finished in 25m23s and the script self-tests that run after them were cut off at the job's limit. No test was red. The two trains before it had taken about 24 and 28 minutes in the same job. A cancelled run is not green, so the first public window was spent and a second one was needed. In the same train the local verify exited 1 on one self-test in the middle of the `&&` chain, so every step after it, including the final campaign-check, had never run.
- **Root cause:** the Verify job's `timeout-minutes: 30` was set when the suite was smaller; each landing grew it, the earlier trains sat a few minutes under the limit, and the next, larger train crossed it. `cancelled` looks like a manual or concurrency cancel; only the check-run annotation ("exceeded the maximum execution time") says it was the limit. For the local chain, `&&` stops at the first non-zero exit, so a load flake in the middle silently skips the tail.
- **Lesson:** **Size a hosted job's `timeout-minutes` from the measured duration of its slowest stage chain plus about 50% headroom, and re-measure when a train grows the suite. Read a `cancelled` job by its annotations before calling it red: a timeout is a one-line CI config fix, not a code defect. Read a failed local verify by which step stopped the chain, and run every step after it by hand before accepting the verify.**
- **Guard:** Verify timeout raised 30 to 45 in `ci.yml` (train Y); no automatic check yet. Cf. [[L-357]], [[L-363]].

### L-383 · 2026-11-15 · testing · a probe's entry condition names the branch it passes through; "nothing changed" from a skipped branch proves nothing about the branch you meant to test (W-946r)

- **Symptom:** a probe of a delivered line's quantity floor sent `qty: 0`, saw the save succeed with stock, delivered count and invoice unchanged, and read it as "the floor holds, close with a pin". A re-probe at `qty: 3` showed the opposite: the stored qty dropped below the delivered count, the line flipped to Pending, stock got no return, and the invoice billed the lower quantity (B1330).
- **Root cause:** the per-line update branch of `updateOrderItems` skips any non-positive quantity for every existing line (`if (qty <= 0) continue`), so `qty: 0` never reached a quantity write. The brief named the input, not the branch it takes.
- **Lesson:** **Before a probe's result is read as a verdict, read the code path the entry condition takes at the base and name the branch; a "no change" outcome is evidence only if that branch contains the write under test. Probe a value the generic skip lets through (a positive one), and say which branch each value reaches.**
- **Guard:** none automatic. SA-E111 records the miss; the red pin for the floor (B1330) lands with F-1, and B1336 tracks the silent `qty: 0` skip itself.

### L-394 · 2026-11-19 · web · a scroll snap with inertia on reads its speed from the scrub's catch-up, not the hand, and throws a stopped scroll to a far beat; keep inertia off and drive the snap with real wheel input (#4367)

- **Symptom:** on the home wheel a flick that stopped inside the come-apart was thrown to the far end of the wheel about 1.5 s later (T9: 600 to 1118, then 1698).
- **Root cause:** with `inertia` on, ScrollTrigger's snap takes its velocity from the scrubbed timeline catching up to the page, which keeps moving after the hand has stopped, so it snapped to a beat in the direction of that stale speed.
- **Lesson:** **A snap on a scrubbed timeline sets `inertia: false` and lets `snapTo` settle on the nearest beat; a snap is proved with real wheel input and the snap switched on, because a test that sets `scrollTo` never feels the speed. A script writes the scroll position only after the person has stopped (a scroll-end wait), or it cancels their scroll.**
- **Guard:** `apps/web/e2e/84-site-proof-wheel.spec.ts` T9 (real wheel input, snap on; seen red at the middle commit with inertia on); the comment beside `snap` in `public/site/graphics/rf-wheel-up.js`. Cf. [[L-381]], [[L-392]] (the same PR repaired another raw-control-byte pin).

### L-335 · 2026-10-22 · process · a PR's green CI can be for a stale merge ref; after master moves, the check must run on a merge ref whose base is current master

- **Symptom:** #3586 needed update-branch twice before it could merge: its CI was green, but GitHub's merge ref had been built against an older master, so the green said nothing about the merge that would actually land.
- **Root cause:** GitHub recomputes the PR merge ref lazily; a check that ran before master moved (or after a close/reopen) tested the old base. "All green" was true of a different commit than the one the merge would create.
- **Lesson:** **Before merging, confirm the checks ran on a merge ref whose base is the CURRENT master: `pulls/N`'s `merge_commit_sha` must have current master among its parents (the run log's "Merge X into Y" names it). If not, update the branch (a merge commit, never a force push), check the PR's own patch-id is unchanged, get the reviewer's re-pin at the new head, and wait for fresh checks; a green from an older base is not a gate. Exception: a master delta disjoint from the PR in files AND package needs no rerun (the base only moved somewhere the PR cannot reach); any shared module reruns.**
- **Guard:** the lead's merge procedure (update-branch, then fresh CI) and the memory note on close/reopen testing a stale merge ref; none automatic. Cf. [[L-323]].


## web

### L-385 · 2026-11-15 · web · one exported predicate says whether a key starts a scan run; each screen decides only where the scan goes (#4320, B1310, B1314)

- **Symptom:** a scan whose code began with a lowercase letter or punctuation, typed while a button, a drag handle or the page held focus, lost its leading keys; on the order builder its ending Enter reopened the date picker; on the till a leading `g` was taken by the g-then-x shortcut.
- **Root cause:** the date picker, the line drag handle and the till each spelled "this key starts a scan" for themselves, with different case, focus and modifier rules.
- **Lesson:** **Keep the run-start rule in one module (printable character, not Space, no Ctrl, Meta or Alt, focus not in a text field or a typeahead owner) and let each surface own only its destination field; the capture hands the key over and never stops a scan key, so a keyboard line move can still cancel. A rule about key order reads no clock.**
- **Guard:** `apps/web/lib/scan-run.test.ts`, `scan-run.structure.test.ts` (the module reads no clock, no second spelling of the rule), `CreateOrderModal.scan-destination.test.tsx`, `CounterSaleScreen.sa1067.test.tsx`.

### L-125 · 2026-09-14 · domain · W1 billing anchor

- **Symptom:** a fix for billing-period drift was about to derive each tenant's cycle anchor from
  `TenantSubscription.createdAt`, the only date on the row — moving real charge dates for anyone
  whose row predates their subscription.
- **Root cause:** several paths create that row without subscribing, so its creation date is not
  the anchor; no column stores one.
- **Lesson:** **Never infer a money-bearing date from a column that merely happens to hold a
  date. Check every writer of the row before treating a field as the thing you need — if none of
  them means it, the honest fix is a column and a migration. Shipping half a fix beats shipping
  a wrong charge date.**
- **Guard:** the time-of-day half shipped alone; the drift half is filed, blocked on an
  `anchorDay` column. Sibling [[L-118]].

### L-357 · 2026-10-30 · deploy · size a public window as merges plus deploys; start every CI run when the window opens

- **Symptom:** two windows closed with CI still running and landed one PR between them; waits for CI burned the 45-minute watchdog.
- **Root cause:** windows were sized to CI wait plus merges. A run that starts while the repo is public keeps running after the flip, but a run that starts on a private repo fails on billing.
- **Lesson:** **Start every CI run at window open, close on the watchdog, and spend the window on merge, deploy SUCCESS and the private read-back. Never flip on BUILDING.**
- **Guard:** none automatic; the window sheet lists CI start times next to the merge order. Cf. [[L-003]]. A watchdog left running from a window that never opened blocks a fresh start and costs the wait: read visibility first, and if it reads PRIVATE replace the idle watchdog (no public time is added); if it reads PUBLIC, never replace, stop and ask. Extended 2026-10-31: never flip private while a train's hosted CI run is in progress unless the watchdog forces it. A hosted job was cancelled about 3 minutes after the flip with every real step already passed and only the post-run step cancelled; a cancelled run is not green, so read the run's conclusion (as [[L-337]] refuses CANCELLED), and a second short window may re-run the failed job. Extended 2026-11-01 (train n): push the train branch while the repo is still private, before the watchdog starts (the pre-push fast verify takes minutes, none of them public), then open the window with the branch already on origin. A docs-only PR (only `.claude/**`, `docs/**` or `**.md`) gets no CI run in any window, because `ci.yml` `paths-ignore` skips it and a close/reopen fires nothing; its gate is the read PASS plus MERGEABLE/CLEAN, so do not promise it CI. Extended 2026-11-01 (train o): a Verify attempt that started in window 1 and was still running at the private flip hit the 45-minute limit (annotation: exceeded the maximum execution time) with nothing red; the failed-job re-run in window 2 passed in 23m44s on the same sha, while Migration replay and Control, which had finished inside window 1, stayed green. Re-run only the failed job in the next window and report the check-run annotation, not just `cancelled`. Extended 2026-11-01 (train q): flip public with `node tools/ci-runner/check-no-runner.mjs && gh repo edit ...`; the check refuses when GitHub cannot be read (a TLS timeout did once), so retry the check rather than bypass it, and open the train PR only after the repo reads PUBLIC, because a run that starts seconds before the flip dies as 2-second billing reds and needs a re-run.

## tooling

### L-428 · 2026-11-30 · tooling · a path-filtered test's inputs are in its workflow's paths, and two PRs green alone can break master together (#4638, #4625)

- **Symptom:** master went red at b3677c7bb7 although #4635 and the path-filter check were each green on their own PR; #4625 had already hit the same shape when a hooks test read `.claude/settings.json`.
- **Root cause:** a new test read `scripts/verify-chain.txt`, which was outside `tool-tests.yml`'s `paths`, so a change to that file never started the job; the two PRs never ran together before both merged.
- **Lesson:** **Every file a path-filtered test reads is listed in that workflow's `paths`, in the same PR that adds the read. Treat two PRs that are each green as untested together until a run on the combined master says otherwise.**
- **Guard:** `scripts/ci/path-filters.test.mjs` and the `scripts/verify-chain.txt` entry in `.github/workflows/tool-tests.yml`. Cf. [[L-264]] (verify the combined master).

### L-431 · 2026-12-03 · tooling · a test lane that collected zero tests is a failure, not a pass; the runner checks the count it actually ran (#4929, B1614)

- **Symptom:** `scripts/local-db-specs.mjs` and `apps/api/scripts/run-db-tests.mjs` reported green on runs that collected 0 tests: "No tests found", a run from the repo root, and a config that ignores `*.db.spec`. A DB lane could pass without running one DB spec.
- **Root cause:** both runners judged the run by jest's exit code alone. Jest exits 0 when nothing matches under `--passWithNoTests` and in several cwd and config mistakes, so the exit code could not tell an empty run from a green one.
- **Lesson:** **A gate that exists to run tests reads how many it ran. Zero collected (0 tests or 0 suites) on a lane that should hold specs fails loud and names the script and the cwd. A wrapper that a caller can bypass leaves a report the outer runner checks, so a run that never went through the wrapper fails too.**
- **Guard:** `run-db-tests.mjs` reads jest's `--json` summary and exits 1 on 0 tests or 0 suites; `local-db-specs.mjs` requires the `RF_DB_LANE_REPORT` file. Pinned by `apps/api/src/common/local-db-specs.spec.ts` (fake spawn). The unit runner's twin is B1619 (#4941). Cf. archived lessons on Jest matching zero tests.
- **Recurrence (2026-12-03, #4935):** the plane golden guard printed `PASS golden: SKIP` when its base commit was not in a shallow CI clone, so it went green without comparing. Its expected output now lives in `scripts/campaign/plane-golden.fixture.json` and a run reads no git history. Same rule: a check that could not compare is not a pass.

### L-433 · 2026-12-03 · tooling · a lock whose hold time differs by holder records its own cap; a reader judges "wedged" by the holder's cap, never its own default (#4924)

- **Symptom:** a full graph build legitimately holds the heavy slot for hours, but other callers of the slot judged it wedged after their own shorter default and reported or cleared it. The refresh's outer budget was also a hand-typed number that drifted from the step and MCP timeouts it wrapped.
- **Root cause:** the lock entry did not say how long its holder was allowed to hold it, so every reader applied its own default cap. The outer budget was a literal rather than derived from the constants it covered.
- **Lesson:** **A lease with per-holder hold times writes the holder's cap into the lease, and every reader (wedged check, status, clear) uses that cap, falling back to its own only when the entry has none. A watchdog budget that wraps other timeouts is computed from those timeouts in one shared module, never typed beside them.**
- **Guard:** `scripts/lib/heavy-slot.mjs` writes `maxHoldMs` into the lock and reads it through `holderCapMs(holder, maxHoldMs)` (self-test I5f to I5i); `scripts/lib/graph-limits.mjs` derives `aroundBuildMs` from `STEP_TIMEOUT_MS` and `MCP_CALL_MS` (`scripts/fleet/graph-job.test.mjs`).

## domain

### L-432 · 2026-12-03 · domain · a file the app exports must import back as-is; pin every export header as an import alias or a named read-only column (#4865, B1567)

- **Symptom:** a products export, re-imported unchanged, listed its own columns as unrecognized (Stock, Active, Avg cost, sales figures), ignored `Price per unit` and `Units per case`, and could create a second product where the SKU differed only in case.
- **Root cause:** the export header list and the import alias list were kept by hand in different files with no test tying them together, and the import matched rows by its own rules instead of the shared resolver.
- **Lesson:** **Every column an export writes is either an import alias or a declared read-only column with a named home, and a spec pins the two sets equal. A value whose meaning depends on another column (a per-unit price on a pack) applies only when that column still matches the stored record; otherwise skip that value with a warning, never the row. A new record with no price is refused, never created at 0.**
- **Guard:** `products-export-import-symmetry.spec.ts` (export headers set-equal to aliases plus `PRODUCT_EXPORT_READ_ONLY_HEADERS`); `import/product-export-round-trip.ts` (`isPackAnchoredPrice`, read-only warning); `import/products-import-match.ts` on the one resolver; Migration Hub stages a priceless new product SKIPPED (`missing-price`).
