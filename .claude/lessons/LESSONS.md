# Lessons Learned — RouteFlow

> Generalizable rules this project has paid for. **Read this at the start of every major task,
> implementation, or bug fix** (alongside the code map) and cite entry ids when one changes your
> approach. **After every bug fix, append an entry** — Symptom / Root cause / **Lesson** / Guard —
> and bump [`_meta.json`](_meta.json); Gate 3 of [`../hooks/stop.mjs`](../hooks/stop.mjs) blocks
> fix-shaped turns that don't (a lesson-free fix bumps `_meta.json.updatedAt` to acknowledge).
> Caps: ≤ 52 active entries / 80 KB (set in [`_meta.json`](_meta.json), enforced by
> `scripts/validate-lessons.mjs`) — compact to [`ARCHIVE.md`](ARCHIVE.md). Maintained by the
> `lessons-learned` skill. Blameless; **never client names/slugs/document numbers** — the repo
> goes public briefly for CI.

## process

### L-421 · 2026-11-28 · process · a writer keyed by a per-machine id checks the id against the host; two machines writing one append file conflict on every sync (ops monitor, 7234397238)

- **Symptom:** the laptop's ops clone diverged again and again, each time with a rebase conflict in `events/laptop/<day>.jsonl`, and ops event ids written from the PC started with `laptop-`.
- **Root cause:** at about 01:30Z a PC session changed the PC's `~/.routeflow/ops/machine` from `windows` to `laptop`. `machineId()` read the file as truth, so the PC lead's events (about 30) went into the laptop's day file, and two machines appended to one file that each synced by rebase. The two laptop sessions sharing that file made it worse but were not the cause.
- **Lesson:** **A per-machine identity is set once at setup and is not a session's to change. A writer keyed by it checks it against something the host cannot share (its hostname) and refuses on a mismatch, so a wrong id fails loudly instead of interleaving two machines' history. When a shared append file conflicts repeatedly, check who else writes it before blaming the sessions on the box.**
- **Guard:** none automatic. The lead set the PC file back to `windows` and union-resolved both clones (jsonl appends only); the ops-tool fix is logged as its own item. Cf. [[L-417]].

### L-417 · 2026-11-27 · process · a count pin that two branches both raised by the same amount merges with no conflict and the wrong value; recount from the merged tree (#4544, #4555)

- **Symptom:** two PRs each added DB specs and raised the ND3 count pin in `scripts/ci-lanes.self-test.mjs` (553 to 556, and 553 to 559). Master moved the same pin to 554 between them. A text merge keeps one side's number, and the pin then fails on the merged tree or, worse, matches a count that is no longer true.
- **Root cause:** the pin is a number about the whole tree, written as an edit of one line. Two branches that edit that line by a delta do not conflict when the deltas hide behind an equal base, and git cannot add them. Each branch's own green is true only for its own tree.
- **Lesson:** **A count pin is never merged by choosing a side. After a merge that touches it, count the spec files in the merged tree (the lane's own listing), write that number, and say how it was counted in the PR body. A squash that lands behind another count raise needs the sum, not either value.**
- **Guard:** the pin itself fails Verify on the merged tree (`ci-lanes.self-test.mjs`, "ND3 count pin"); the merge desk reads it on the merge with current master, as [[L-390]] does for the size ratchet.

### L-412 · 2026-11-25 · process · a post to a shared board runs only inside `if leak-check | grep -q clean`; chaining the two commands with `;` posts anyway

- **Symptom:** a board post went out although the leak check had refused it. The check printed its refusal and exited non-zero, and the post ran next.
- **Root cause:** the check and the post were one line joined by `;`, which runs the second command whatever the first returned. A refusal that only prints text stops nothing; it was tried as a habit (read the output, then post) and the habit failed once.
- **Lesson:** **Put the post inside the condition: `if node leak-check.mjs --text-file F | grep -q clean; then post; fi`. Never join a check and its action with `;`, and never rely on reading the output before the action runs.**
- **Guard:** none automatic, the guard is the `if ... grep -q clean` form in the lead's posting commands; builder rules name the leak check before `gh pr create`.

### L-411 · 2026-11-25 · process · a build that links a host tree resolves `@routeflow/*` to the HOST's packages, so the host sits at current master and is refreshed after every merge that touches `packages/*`

- **Symptom:** a build linked to the host `node_modules` stopped on a missing export that #4509 had just added to `@routeflow/pricing`. Its own source had the export; the resolved package did not.
- **Root cause:** a junctioned `node_modules` carries the host's workspace links, so `@routeflow/pricing` and `@routeflow/types` point at the host's `packages/*`, not the building tree's. A host behind master hides every new export. Cf. [[L-262]].
- **Lesson:** **Keep one dedicated host tree at current master and refresh it (`merge --ff-only`, rebuild packages, rewrite the ready line) after each merge that touches `packages/*`. A build that changes `packages/*` runs its own install; read the ready line's sha before linking.**
- **Guard:** `wt/host-ready.txt` names the host sha and its refresh command (builder rules, link step); no repo check.

### L-410 · 2026-11-25 · process · five parallel `npm ci` runs with no free-space check filled C: to 0 bytes; installs go one at a time behind a lock, with more than 10 GB free, and a build that changes no `packages/*` links to a host tree instead

- **Symptom:** C: reached 0 bytes. Builds failed in unrelated ways, a git write was cut short, and disk cleanup waited on the owner.
- **Root cause:** each builder ran its own `npm ci` for its own tree at the same time. Each install is several GB and nothing counted free space before it started. One builder also ran `npm ci` in the main checkout instead of its own tree. The first answer, "run installs through the heavy slot", capped memory, not disk.
- **Lesson:** **One install at a time: take the install lock, check more than 10 GB free and no `-ci` job in the slot, install, release the lock in a `finally`. A build that changes no `packages/*` links to the host tree. Print `pwd` before any install so it runs in the tree you mean.**
- **Guard:** the install lock directory and log in `wt/install-queue/` and the free-space step in the builder rules; no repo check.

### L-386 · 2026-11-15 · process · a gate names every touched src directory plus repo-truth, auth/permissions and common, runs the FULL web jest for any PR touching apps/web, and rebuilds the workspace dist first; the verdict states the totals (#4327, #4334)

- **Symptom:** two PRs reached review on a narrower api run (15 suites; one without its touched `src/buyer`). A third reached PASS x2 with web files changed and no full web jest, and CI then caught a source pin in a static test. A review tree with a stale gitignored `packages/pricing/dist` ran web and api jest against the old pricing: tsc red, jest green.
- **Root cause:** the gate was whatever the lane or reader chose to run, and nothing required the verdict to show its totals; a stale build output makes tests pass against code that is not in the tree.
- **Lesson:** **The api gate is every touched `src/<dir>` plus `test:repo-truth`, `src/auth/permissions` and `src/common`; any PR that touches `apps/web` runs the FULL web jest and web lint; rebuild `packages/pricing` (and any touched package) at every gate checkout, and read a green jest beside a red tsc in one tree as a stale build output. The verdict states the suite and test totals.**
- **Guard:** owed, NOT BUILT YET: the reviewer's verdict template carries the totals line; no repo file enforces it.

### L-390 · 2026-11-15 · process · a size-ratchet count is read on a merge of the branch with current master plus the queued members, not on the branch's own base

- **Symptom:** two PRs passed their local gates and both reads, yet each broke `size-ratchet.spec.ts` once merged with master (the orders service at 5,178 and 5,204 lines against a ratchet of 5,177).
- **Root cause:** the count was taken on the branch's own base; master had grown through other merges, and the queued window added more.
- **Lesson:** **A ratchet file's line count is meaningful only on the merge result. The lane gate reports that count from a merge-tree of the branch with current master (no worktree needed), and it is read again when the reads are ordered, with the window's other members added.**
- **Guard:** the lead's combined check measures it for window members; `size-ratchet.spec.ts` fails the merged tree.
- **Recurrence (2026-12-10, #5374 x #5383 -> #5388):** `invoices/invoices.service.ts` was 4281 lines; #5374 (+5) and #5383 (+14) were each green on their own base, and their merge left master at 4300 against a 4295 cap, so every master-based push hit the pre-push ratchet. #5388 (W-1898) moved `findOne` out (4190). Same rule: read the ratchet count on the merge result, and re-read it when a second PR touching the same tracked file lands first.

### L-391 · 2026-11-16 · process · a verbatim move or rename runs the full api jest and a grep of the specs for the old path before the reads (#4321)

- **Symptom:** a verbatim lift of one service method into its own file passed a gate sized to the touched folders and both reads, then went red in CI: a census spec in another folder names the files allowed to write a field by path, and the moved code was no longer at the listed path.
- **Root cause:** "size the gate to the delta" counts the folders a diff edits, and a move edits two files while a pin elsewhere names the old one; nothing in the move's own tests reads that path.
- **Lesson:** **A move or a rename is never sized to the delta: run the whole api jest, and grep every spec and script for the old path and the old symbol before the reads are ordered. A census or allow-list that names files by path is edited in the same PR as the move.**
- **Guard:** `apps/api/src/products/variant-name-writers-census.spec.ts` (its allowed list now names the new file); the grep step is a lane habit with no script yet.
- **Recurrence (2026-12-10, #5374):** a new file that reads invoice totals (`orders/order-edit-invoice-sync.ts`, the W-1763 restate notice) landed without its `invoice-reader-census.declarations.ts` row; the targeted gate ran only the touched specs, and CI api-unit went red on the census. Same rule: a new reader of a censused model adds its census row in the same PR, and the gate runs `src/common`.

### L-393 · 2026-11-19 · deploy · the health commit equals the last merge that changed apps/api or packages, not the last merge (windows 51 to 56)

- **Symptom:** after a web-only merge, a close check compared the API health commit to the merge commit and read a stall: both API hosts still reported the earlier merge.
- **Root cause:** a web-only or docs-only merge does not rebuild the API; its status goes green in the same second it is created, so the health commit never moves.
- **Lesson:** **A close check compares the health commit to the last merge that touched `apps/api` or `packages/`, and reads the other merges by their own service statuses.**
- **Guard:** none in the repo (lead tooling); the window close script carries the rule.

### L-403 · 2026-11-23 · process · two failed fold rounds on one criterion mean the criterion gets a new spec before a third patch (#4441)

- **Symptom:** the purchase-order lot-line edit rule (a labelled line stays in whole packs on edit) took five fold rounds on #4441: whole-lot check, relabel on re-pack, exact remainder, stored pack carried on edit, product change refused. Each round fixed the case the reviewer named and the next read found a sibling path.
- **Root cause:** the criterion was patched one case at a time. No one wrote the whole table of edit paths (create, echo, re-pack, qty change, product change, receive) with the expected result of each, so every round tested only its own row.
- **Lesson:** **When a reviewer reports a second failed round on the same criterion, stop patching: write the full case table for the criterion (every writer and every path to the row, with the expected result) as a new spec, red on the current code, and fix to it in one round.**
- **Guard:** none automatic; the case table lives in `inventory.po-edit-whole-lot.spec.ts` (R-rows) and `inventory.po-receive-whole-lot.spec.ts`. Cf. [[L-377]].

## tooling

### L-433 · 2026-12-03 · tooling · a lock whose hold time differs by holder records its own cap; a reader judges "wedged" by the holder's cap, never its own default (#4924)

- **Symptom:** a full graph build legitimately holds the heavy slot for hours, but other callers of the slot judged it wedged after their own shorter default and reported or cleared it. The refresh's outer budget was also a hand-typed number that drifted from the step and MCP timeouts it wrapped.
- **Root cause:** the lock entry did not say how long its holder was allowed to hold it, so every reader applied its own default cap. The outer budget was a literal rather than derived from the constants it covered.
- **Lesson:** **A lease with per-holder hold times writes the holder's cap into the lease, and every reader (wedged check, status, clear) uses that cap, falling back to its own only when the entry has none. A watchdog budget that wraps other timeouts is computed from those timeouts in one shared module, never typed beside them.**
- **Guard:** `scripts/lib/heavy-slot.mjs` writes `maxHoldMs` into the lock and reads it through `holderCapMs(holder, maxHoldMs)` (self-test I5f to I5i); `scripts/lib/graph-limits.mjs` derives `aroundBuildMs` from `STEP_TIMEOUT_MS` and `MCP_CALL_MS` (`scripts/fleet/graph-job.test.mjs`).

### L-431 · 2026-12-03 · tooling · a test lane that collected zero tests is a failure, not a pass; the runner checks the count it actually ran (#4929, B1614)

- **Symptom:** `scripts/local-db-specs.mjs` and `apps/api/scripts/run-db-tests.mjs` reported green on runs that collected 0 tests: "No tests found", a run from the repo root, and a config that ignores `*.db.spec`. A DB lane could pass without running one DB spec.
- **Root cause:** both runners judged the run by jest's exit code alone. Jest exits 0 when nothing matches under `--passWithNoTests` and in several cwd and config mistakes, so the exit code could not tell an empty run from a green one.
- **Lesson:** **A gate that exists to run tests reads how many it ran. Zero collected (0 tests or 0 suites) on a lane that should hold specs fails loud and names the script and the cwd. A wrapper that a caller can bypass leaves a report the outer runner checks, so a run that never went through the wrapper fails too.**
- **Guard:** `run-db-tests.mjs` reads jest's `--json` summary and exits 1 on 0 tests or 0 suites; `local-db-specs.mjs` requires the `RF_DB_LANE_REPORT` file. Pinned by `apps/api/src/common/local-db-specs.spec.ts` (fake spawn). The unit runner's twin is B1619 (#4941). Cf. archived lessons on Jest matching zero tests.
- **Recurrence (2026-12-03, #4935):** the plane golden guard printed `PASS golden: SKIP` when its base commit was not in a shallow CI clone, so it went green without comparing. Its expected output now lives in `scripts/campaign/plane-golden.fixture.json` and a run reads no git history. Same rule: a check that could not compare is not a pass.

### L-430 · 2026-12-02 · tooling · a CI job resolves the tree it tests from the PR state when the run starts, never from github.sha on a reopened event and never by fetching a merge ref by name (#4796)

- **Symptom:** a reopened PR ran its checks on the merge GitHub had built before the close, without a commit that had landed on master since (a run tested a merge missing #4779), and a lane that fetched `refs/pull/N/merge` by name died with exit 128 because closing deletes that ref until GitHub rebuilds it.
- **Root cause:** on a `pull_request` event `github.sha` is the merge GitHub had when the event fired, which a reopen can carry from before the close, and GitHub rebuilds an idle PR's merge only when asked, so it can lag master. A by-name merge ref exists only while GitHub keeps it.
- **Lesson:** **A job that tests a PR resolves the exact merge commit once, when the run starts, and every lane checks out that sha: the merge's parents must be a base that contains master's tip as of the run's `created_at` and the run's own head (not the current tip, which fails healthy queued runs). On a conflict, a moved head or a timeout it fails loud naming the shas; it never falls back to `github.sha`, and no step fetches a merge ref by name. Push and dispatch pass `github.sha` through. Cf. [[L-335]].**
- **Guard:** `scripts/ci/resolve-merge.mjs` and `scripts/ci/resolve-merge.test.mjs` (the parent rule, the event-time base, the fail-loud paths, the step env wiring); the `resolve` job in `.github/workflows/ci.yml`, which lanes, Parity and Verify check out.

### L-428 · 2026-11-30 · tooling · a path-filtered test's inputs are in its workflow's paths, and two PRs green alone can break master together (#4638, #4625)

- **Symptom:** master went red at b3677c7bb7 although #4635 and the path-filter check were each green on their own PR; #4625 had already hit the same shape when a hooks test read `.claude/settings.json`.
- **Root cause:** a new test read `scripts/verify-chain.txt`, which was outside `tool-tests.yml`'s `paths`, so a change to that file never started the job; the two PRs never ran together before both merged.
- **Lesson:** **Every file a path-filtered test reads is listed in that workflow's `paths`, in the same PR that adds the read. Treat two PRs that are each green as untested together until a run on the combined master says otherwise.**
- **Guard:** `scripts/ci/path-filters.test.mjs` and the `scripts/verify-chain.txt` entry in `.github/workflows/tool-tests.yml`. Cf. [[L-264]] (verify the combined master).

### L-414 · 2026-11-26 · tooling · a hook that dies with exit 127 or 0xC0000374 and prints nothing is a runtime crash, not a missing command; the hook prints a refusal for every exit code it does not expect (#4563)

- **Symptom:** pushes from the Windows PC died with exit 127 or 0xC0000374 and no output from the leak check, only on master-merge pushes with piped refs. The laptop passed the same pushes, so the first guesses were a missing command and a hook-shell problem.
- **Root cause:** on Node 24.20 for Windows, `Buffer.toString("utf16le")` on an odd-length view corrupts the heap. The scan decoded a slice cut at an odd byte, and the hook ran the script with no branch for an exit code it did not know, so a crash looked like silence.
- **Lesson:** **Drop the odd trailing byte before any utf16le decode. A guard hook prints a refusal and exits non-zero for every exit code that is not 0 or its own refusal code, so a runtime crash reads as a blocked push with a reason. Run the hook self-test under `sh -e`, the way git runs it, not under a forgiving shell.**
- **Guard:** #4563 (merged 2026-11-26, `8e183d480a`) carries the odd-byte drop, the hook refusal on an unexpected exit code and the `sh -e` self-test; the crash was PC-only and a retry changed nothing.

### L-388 · 2026-11-15 · tooling · `gh run list --json conclusion` is the empty string, not null, while a run is in progress; map it to a marker explicitly and key timers by run id plus attempt (#4324)

- **Symptom:** a window's hang guard cancelled a healthy rerun of #4324: the lead's script read a tab-split row, the in-progress conclusion was `""`, and the field after it shifted.
- **Root cause:** `jq '.conclusion // "-"'` replaces only null and false, so the empty string passed through, and a whitespace-split read drops an empty field.
- **Lesson:** **Map an empty conclusion to `-` explicitly (`if . == "" then "-" else . end`), read rows as JSON rather than splitting on tabs, and key every timer by run id and attempt so a rerun gets its own clock.**
- **Guard:** none in the repo (lead tooling); the window script carries the explicit mapping.

## testing

### L-353 · 2026-10-29 · testing · a spec with literal fixture dates, over code that reads the real clock, turns master red on a calendar date with no commit

- **Symptom:** a train push went red on master's own billing spec (5 of 109 cases) although no commit had touched it; the train's members were suspected first.
- **Root cause:** the code reads `new Date()` for a 72-hour floor while the spec billed a literal future date, so the case flipped once the wall clock passed the floor. Member passes were days old and nobody had run bare master that day.
- **Lesson:** **When code under test reads the clock, pin it (`jest.useFakeTimers().setSystemTime(NOW)`) or derive every fixture date from that NOW; a literal future date is a failure with a date on it. Before assembling a train, run the gate on bare `origin/master` first, so a red that is master's own is fixed on its own and never charged to a member.**
- **Guard:** the clock pin on the payment-due specs (5f6b2290b, train W26); the train pre-check of LEAD-LOG 2026-10-29 #3799. Cf. L-290, L-335. Extended 2026-11-01 (train q): two billing specs left the clock real, and the checkout anchor refuses a start within 91 minutes of the 1st at 12:00Z, so every api Verify that reached them between 10:29Z and 12:00Z on that day failed (33 tests, 2 suites) while the code was right; a run before 10:29Z had passed. Pin the clock in each spec whose subject reads it (`apps/api/src/testing/pin-clock.ts`, #4084), and when a month-boundary window exists, expect the red on the 1st and 2nd, not only on the day a commit lands. Extended 2026-11-13 (B1327): `CounterSaleScreen.date-scan.test.tsx` called `jest.useFakeTimers()` without a system date, and fake timers start at the real now, so its "fri" scan and TODAY/BACK chips failed on one weekday. Now pinned to Wed 2026-06-17 12:00Z in the same `beforeEach`. Put `setSystemTime` next to every `useFakeTimers`; a weekday-relative case is red one day in seven. No automatic scan for a fake-timer spec with no pinned date yet.

### L-434 · 2026-12-03 · testing · a hand edit made to prove a test red carries a marker, and the push refuses any added marker line (#4945)

- **Symptom:** after a reboot, a fix-revert probe's `return;` was still in a builder's tree. It switched off the B1595 credit floor and was caught by luck before a push.
- **Root cause:** a probe edit that disables a guard looks like ordinary code, so nothing told a reverted tree from one where the probe was left behind once the session that made it was gone.
- **Lesson:** **Every temporary edit that weakens a guard to prove a test red carries a fixed marker in a comment on the edited line, and the push gate refuses a net added marker line with its file:line. Detection must survive the session that made the edit: a reboot, a compaction or a handoff must not turn a probe into a commit.**
- **Guard:** `scripts/red-probe-guard.mjs` in `.husky/pre-push` (net change against `origin/master`, no override, fails closed without `origin/master`); `apps/api/src/common/red-probe-guard-script.spec.ts`; the bug-pipeline and dev-pipeline probe steps require the marker.

### L-422 · 2026-11-28 · testing · an assertion after a loop whose per-case setup resets the mocks checks only the last pass; assert inside the loop (#4584, R-383)

- **Symptom:** R-383's read of #4584 found `bookkeeping.service.spec.ts:431-441` vacuous. The test loops over DRAFT and SENT, and each pass calls `arm()`, which clears the mocks. The four `not.toHaveBeenCalled()` checks sit after the loop, so a call made on the DRAFT pass is erased before they run.
- **Root cause:** the loop body reset the shared mocks before each case, and the check that belonged to every case was written once, after the loop, where only the last case's calls survive. A negative check is the worst case: it goes green on an erased call.
- **Lesson:** **When a loop's per-case setup resets mocks or state, every assertion about a case goes inside the loop, after that case runs, and names the case in its message. Prove it with a probe: break one early case only and watch the spec go red.**
- **Guard:** none yet. The vacuous check is still on master at `ed6792fa35` (R-383 rated it LOW; other pins cover the behaviour), and there is no scan for an assertion after a resetting loop.

### L-420 · 2026-11-28 · testing · a negative assertion on printed output matches the field it means, never a bare digit run, when the output carries random ids (#4556 Replay)

- **Symptom:** #4556's Replay went red (run 46106483618) at `apps/api/scripts/report-corrected-units-sheet.db.spec.ts:446`, `expect(res.out).not.toMatch(/999/)`. Nothing had leaked: the output carried the run's random category UUID, which happened to contain `999`.
- **Root cause:** the test meant "the other tenant's 999 figure never reaches this sheet", but asserted on the digits anywhere in the text. Output that prints a fresh UUID, timestamp or sequence on every run will sometimes contain any short digit run, so the pin was a flake by construction.
- **Lesson:** **Assert on the figure, not the digits. Parse the value the test is about (the filed, delta or total field) or bound the token so it cannot sit inside a hex id (`(?<![0-9a-f-])999(?![0-9a-f-])`). Give the pin two red fixtures: a random id that contains the digits (must stay green) and a real leaked figure (must go red).**
- **Guard:** `apps/api/src/common/testing/corrected-units-sheet-figures.ts` (`sheetFigures`) and `report-corrected-units-sheet.figures.spec.ts` (a random id holding 999 stays green, a leaked 999 figure goes red); QD-9 in `report-corrected-units-sheet.db.spec.ts` asserts on the figures (#4585, `4cc083651d`). No scan for bare digit regexes on output yet. Cf. [[L-353]].

### L-409 · 2026-11-25 · testing · a change that adds a call to an outside service greps every `*.spec.ts` and every `*.db.spec.ts` rig for its fake, and a billing or ledger PR needs a green Migration replay run at the sha before it merges (#4489, fixed by #4497, W-1338)

- **Symptom:** #4489 merged on a green Verify and broke `billing/trial-addon-checkout.db.spec.ts`: subscribe, upgrade and downgrade now list and expire the business's open Checkout Sessions first, and that rig's Stripe fake had no `checkout.sessions`. Fail-closed code turns a missing Stripe member into one coded 503, so the spec saw a refusal instead of an error naming the missing member.
- **Root cause:** the search for the service fake did not reach the SA-690 rig, which is a `*.db.spec.ts`, and "Migration replay" (`.github/workflows/db-migrations.yml`) is the only CI lane that runs DB specs, so Verify could not see it. Nothing required a Migration replay run at the merged sha for a billing PR.
- **Lesson:** **When a change makes existing code call an outside service (Stripe, mail, storage), grep every `*.spec.ts` AND every `*.db.spec.ts` for a fake of that service and give each the new members. Wrap such a fake in `strictFake` so a missing member is named at the end of the test, not read as a refusal later. A billing, ledger or other Tier 1 PR does not merge on Verify alone: the gate needs a green Migration replay run at the exact sha.**
- **Guard:** `apps/api/src/testing/strict-fake.ts` (`strictFake(target, name, misses)`, pinned by `testing/strict-fake.spec.ts`) wraps the Stripe fakes in `trial-addon-checkout.db.spec.ts`, whose `afterEach` asserts `fakeMisses` is empty. The Tier 1 gate requires a Migration replay run at the sha (a lead rule, not a repo file).
- **Recurrence (2026-12-10, #5385):** once the tobacco cron read the tenant zone first (#5375), the hand-made Prisma mock in `scale-upgrade-regulated.db.spec.ts` lacked `tenantConfig` and `getTenantId`; the zone `catch` swallowed the TypeError and the spec asserted a call that never happened. The mock gained both members, the clock is pinned, and `db-migrations.yml` paths gained `tobacco/**` and `regulated/**` (L-428).

### L-396 · 2026-11-19 · testing · a change to a hook, or to a file a hook calls, runs every `*-script.spec.ts` that builds a hook fixture; a by-path review run misses them (#4363, fix round 2)

- **Symptom:** a push guard added as the first step of `.husky/pre-push` passed its own self-test and the by-path review runs, then CI Verify went red with 11 failures in two specs that drive the real hook in a temp repo.
- **Root cause:** each fixture copies only the files the hook used to call, so the new checker was missing and every push in them was refused; those specs were not in the by-path set.
- **Lesson:** **Before the read, list the specs that copy or run `.husky/*` (grep the hook name in `apps/api/src/common/*-script.spec.ts`) and run them with the hook change. A fixture that copies a hook must copy everything the hook calls, and a missing file refuses with a plain message, not a node stack.**
- **Guard:** the fixtures in `pre-push-trunk-script.spec.ts` and `skip-verify-audit-script.spec.ts` copy the checker and its lib, and each spec has a missing-checker case; `scripts/registry-root.self-test.mjs` lists the fixture. Cf. [[L-322]], [[L-323]].

### L-392 · 2026-11-19 · testing · a raw control byte typed into a regex literal makes a negative pin pass whatever the code holds (#4349, B1313)

- **Symptom:** twelve `not.toMatch` pins in ten spec files, and one till inventory pin, held a raw backspace byte (0x08) where a word boundary was meant, so each matched nothing and passed on any tree; three raw NUL bytes sat in a script as separators.
- **Root cause:** an editor or paste turned `\b` into the control character, the pin still read as a regex, and a negative assertion over a pattern that cannot match is always green.
- **Lesson:** **Write a boundary as the two-character escape, never a typed byte, and give every negative pin a probe that makes it match the thing it forbids (L-377). A source scan for control bytes (0x00 to 0x08, 0x0B, 0x0C, 0x0E to 0x1F, 0x7F) over every tracked text file, asserting it scanned files and with no exception list, is the standing guard.**
- **Guard:** the twelve pins were fixed in #4349 with a red then green probe each; the standing scan is owed (B1364).

### L-377 · 2026-11-12 · testing · a pin ships with a red probe the builder watched fail; a regex with a stray control byte matches nothing and passes whatever the tree holds (#4303)

- **Symptom:** the inventory pin that was meant to prove every till window is covered or excused could not fail: `CounterSaleScreen.escape-scan.test.tsx:259` holds a literal backspace byte (0x08) where `\b` was meant, so its file list was always empty. Both readers found it; the builder had not seen it fail.
- **Root cause:** the pin was written and run green once. A green pin proves nothing until it has been seen red on a tree that violates it.
- **Lesson:** **Every inventory pin or source-scan test ships with a probe the builder observed red (add the violating file, or remove the entry, and run it), and asserts that the scan found at least one file. A control byte in a pattern is read in a hex view of the line, not by eye.**
- **Guard:** none automatic yet; the corrected pin is owed in the counter lane's next PR (test-only). Cf. [[L-364]], [[L-322]]. Extended 2026-11-13 (B1324): the first overlap probe on the phone heading rise (spec 85 T9) read only settled pairs with both boxes in the window and passed on master while the bug stood; the strengthened probe reads the first frame after each scroll step and again settled, counts boxes below the window, and on master fails on the bug's own value (10 px: a 22 px hold over a 12 px gap). The replay cell also asserts its precondition (the section really is at rest) before it measures. Rule: a probe waits for nothing and measures at the moment the person sees it.
- **Recurrence (2026-12-04, #4878, R-1504 F1):** the payment-check-writers census row for the payment edit matched `resolveCheckEdit(dto, payment)` on its own line, so a non-VOID write that dropped the `...checkEdit,` spread stayed green: the pin proved the rule was computed, not that the write used it. The row now requires the resolve and then the spread, in order, inside `updatePayment`'s own slice. Rule: a census for "this writer applies the rule" matches the line that writes the rule's output (the spread or the column), and its red probe deletes that line, not the call.

### L-364 · 2026-10-31 · testing · a static pin that scans source text must read every shape the repo writes, template literals included; fix the source shape, never the pin, inside a train

- **Symptom:** the date-input size pin (`apps/web/app/globals-date-input.static.test.ts`, #2080) went red on the assembled train: the new product-count window's date input read as unsized, although its shared class constant carries `w-full`. The member that added the input never ran that pin: it is red at that member's own head too, so this is the case in [[L-323]], not a composition surprise.
- **Root cause:** the pin collects string literals only (`ts.isStringLiteralLike`). A class constant written as a template literal with a substitution (`${TALL}` inside the string) is invisible to it, and no earlier input used that shape, so the pin's own spec never fed it one.
- **Lesson:** **A pin that reads source text must handle every shape the repo writes (template expressions included), and its own spec must feed it the repo's real shapes. When a static pin goes red on a new file inside a train, change the source to a shape the pin reads (string concatenation, same classes); never edit the pin or its spec in the train.**
- **Guard:** the by-hand train pre-check set runs the web static pins (`apps/web/app/*.static.test.ts`) before the long verify, so a red surfaces early. Cf. [[L-322]], [[L-323]].

## domain

### L-072 · 2026-09-03 · domain · wave E `imp-10b`

- **Symptom:** 4 hand-typed client mirrors of Prisma enums drifted from the schema (invented,
  renamed, or omitted values); one hid a real action and broke a list filter.
- **Root cause:** each mirror was an independently hand-typed string union — TS never compares
  two such unions to each other, so the drift compiled clean and stayed invisible.
- **Lesson:** **Never hand-declare a client mirror of a server (Prisma) enum — derive one
  const-array union per enum from a shared package and pin it set-equal to `Object.values()` of
  the real enum in a spec, never against a second hand-typed "expected" list.**
- **Guard:** `apps/api/src/common/enum-parity.spec.ts` — a generic table (40 enums) against
  `packages/types/api/enums.ts`, plus a regression layer pinning the drifted files and the
  mobile jest stub that can't `require` the shared package directly.

### L-436 · 2026-12-04 · domain · an integrity check that flags a state keys on when the row was written against the state change; an undated row gets its own visible check (#5048, B1665)

- **Symptom:** `payment-on-dead-invoice` reported nine critical rows on a test tenant: credit applied to an invoice that was written off later, all made by normal app actions.
- **Root cause:** the check flagged every live credit row on a WRITTEN_OFF invoice, keyed on the state alone. A write-off covers only the balance still owed, so credit applied before it is real payment and looks identical to the corrupt row (credit applied after the write-off) the check exists to catch. Rows from before write-off dates were recorded have a NULL `writtenOffAt` and cannot be compared at all.
- **Lesson:** **A check that flags a state keys on the row's write time against the state's change date, not on the state alone; ask whether a legitimate writer could have made the row earlier. A row with a NULL change date (imported or legacy) is neither dropped nor flagged critical: it gets its own named check at a lower severity, so it stays visible and the critical check stays quiet.**
- **Guard:** `apps/api/src/invoices/dead-invoice-writeoff-check.db.spec.ts` (the legitimate row comes from the real credit and write-off writers and must read 0; a hand-typed later row is critical; an undated row appears only in `payment-on-undated-writeoff`).

### L-435 · 2026-12-03 · domain · a field someone cleared and a field nobody touched are different requests; never let `?? default` read both as "use the default" (#4900, B1579)

- **Symptom:** a new invoice prefills the business's default note and terms. A staff member cleared them, and the issued invoice still printed them; on a sale with no default it printed "Order #N" instead.
- **Root cause:** the web dropped a blank field from the body (`notes.trim() || undefined`), and the server filled a missing key from the default (`dto.notes ?? tenantDefaults.notes`). A missing key meant both "never touched" and "cleared", so clearing could not be said. The first server fix then stored a sent `null` as "no text", which broke the recurring generator: it sent a template's `null` terms meaning "none of its own", and every template invoice lost the default (R-1300).
- **Lesson:** **A field with a default has three states on the wire: absent (apply the default), explicit blank (the person cleared it; store null), and text. The client sends `""` for a field that was seeded or edited and is now blank, and omits the key only when it was never touched. Before changing what a value means to a shared writer, grep every caller for how it sends that value today; an internal caller that sends `null` for "none of its own" sends the key absent instead.**
- **Guard:** `@routeflow/types` `clearableTextField` and web `useClearableText`; api `newInvoiceText` (`invoices/default-terms.ts`); `invoices.create-text-defaults.spec.ts`, `invoices/new/page.cleared-text.test.tsx`, `invoices/[id]/edit/page.clear-text.test.tsx`, `recurring-invoices.text-defaults-b1579.spec.ts`.

### L-432 · 2026-12-03 · domain · a file the app exports must import back as-is; pin every export header as an import alias or a named read-only column (#4865, B1567)

- **Symptom:** a products export, re-imported unchanged, listed its own columns as unrecognized (Stock, Active, Avg cost, sales figures), ignored `Price per unit` and `Units per case`, and could create a second product where the SKU differed only in case.
- **Root cause:** the export header list and the import alias list were kept by hand in different files with no test tying them together, and the import matched rows by its own rules instead of the shared resolver.
- **Lesson:** **Every column an export writes is either an import alias or a declared read-only column with a named home, and a spec pins the two sets equal. A value whose meaning depends on another column (a per-unit price on a pack) applies only when that column still matches the stored record; otherwise skip that value with a warning, never the row. A new record with no price is refused, never created at 0.**
- **Guard:** `products-export-import-symmetry.spec.ts` (export headers set-equal to aliases plus `PRODUCT_EXPORT_READ_ONLY_HEADERS`); `import/product-export-round-trip.ts` (`isPackAnchoredPrice`, read-only warning); `import/products-import-match.ts` on the one resolver; Migration Hub stages a priceless new product SKIPPED (`missing-price`).

### L-429 · 2026-12-01 · domain · a scoped reader takes its business id as a required argument and refuses an empty one before any query (#4751)

- **Symptom:** `configReaderOf` accepted a call with no business id, and one caller made such a call.
- **Root cause:** the id was an optional parameter, so leaving it out compiled and ran instead of failing.
- **Lesson:** **Make the business id of a scoped reader a required parameter with no default, and refuse a null, undefined or empty value with a coded error before any query. Sweep every caller with a scan pin, because a type that allows `null` or `undefined` still compiles at a call site that forgot the id.**
- **Guard:** `apps/api/src/invoices/invoice-line-grouping.spec.ts`: "a missing tenantId (null / undefined / "") is refused with a coded error and runs no query" and "every caller in apps/api/src passes a tenantId" (both red on master); error code `SYSTEM_CONFIG_TENANT_REQUIRED`.

### L-427 · 2026-11-30 · domain · when a quantity feeds money, store its billed and never-billed split once, when the state is claimed under the lock, and every money reader takes one helper (#4597, B1458)

- **Symptom:** a return of pieces the customer was never charged for (ordered 12, billed 10, 2 brought back) refunded $10.00 and booked a tax REVERSAL of 2; the same happened after a delivered correction lowered the line.
- **Root cause:** every refund and reversal reader priced the return's raw `qty` as if all of it had been billed. "Billed" was never separated from "returned", and a split recomputed later from a live, editable invoice could shift.
- **Lesson:** **When a quantity feeds money, store the billed/never-billed split once, at the moment the state is claimed and under the same lock, and have every money reader consume one helper (`billedPart`) instead of the raw qty. "Never billed" means never CHARGED on a creditable invoice, not "not delivered".**
- **Guard:** `apps/api/src/returns/b1458-never-billed-return.db.spec.ts` (real Postgres, the amount in each case) and `apps/api/src/credit-notes/line-credit-headroom.never-billed.spec.ts` (red if either replay line goes back to raw qty); NOT VALID CHECKs on `neverBilledQty`. Cf. [[L-301]] (read under the lock).

### L-425 · 2026-11-29 · domain · a requirement stamped once at a lifecycle step goes stale when its inputs change later; derive it live through one function that the gate and every open read call (#4606, B149, B186)

- **Symptom:** a stop's age/ID requirement was written onto the stop at dispatch. An order linked to the stop later, or a category flag switched mid-run, left the driver screen saying the stop was not regulated while the completion gate refused it.
- **Root cause:** two readers answered one question: the dispatch-time stamp (read by every screen) and the live check at completion. Nothing recomputed the stamp when its inputs moved, so the screen and the gate disagreed.
- **Lesson:** **A requirement whose inputs can change after a lifecycle step is derived live by one exported function, and the gate and every read of an open item call it; only a finished item keeps the value recorded when it finished. Delete the stamp-at-step writer rather than adding a second recompute. Prove it with a case that changes an input after the step and reads again.**
- **Guard:** `stopRegulatedRequirements()` in `apps/api/src/common/regulated-delivery.ts`; `routes/run-projections.regulated-b149.spec.ts` (only that file reads the category flags to derive a requirement), `routes/routes.regulated-live-b149.spec.ts`, `common/regulated-live-stop.db.spec.ts` (REG-B186 R1, R2). Cf. [[L-368]] (one shared predicate).
- **Recurrence (2026-12-10, #5382, B1613):** six sites paired `loadAdvanceSourceStatuses` with `isAdvanceAvailable` by hand. They now call one read, `loadAdvanceSpendability` (`customers/available-credit.ts`), the debit reads it after its row is locked (409 `ADVANCE_NOT_AVAILABLE`), and `available-credit.sites.spec.ts` fails any other file that calls either function.

### L-426 · 2026-11-29 · domain · a loop that writes a value computed from a read taken before the loop double-posts a repeated key; resolve every entry to one row first, refuse a repeat, and write with increment (#4588, B1520)

- **Symptom:** a purchase-order receive of `[{A, 8}, {A, 8}]` against 10 outstanding answered 200: stock went up 16 with two movements while the line's `qtyReceived` read 8, so 6 more could still be received. A line id plus the same line's product id did the same.
- **Root cause:** each payload entry was checked against the PO lines read before the loop, so both entries passed the outstanding check, and the line write set `qtyReceived` to the stale read plus this entry, overwriting the first entry's write while the stock post ran twice.
- **Lesson:** **Before any write, resolve every request entry to exactly one target row with a pure helper (an id wins; a non-unique fallback key is a 400), refuse a row named twice rather than summing it, and write counters as `{ increment }`, never as a value derived from an earlier read. Test the repeat by id, by mixed keys and in either order, and assert nothing was written.**
- **Guard:** `apps/api/src/inventory/po-receive-resolve.ts` and its spec; `inventory.po-receive-repeat.spec.ts`, `b1520-po-receive-repeat.db.spec.ts` (REG-B1520). Cf. [[L-301]] (read the guard value under the lock).

### L-404 · 2026-11-24 · domain · the year in every document number is the tenant's calendar year through one helper, and a repo-truth scan fails a minting file that reads the server clock (#4475, W-1199)

- **Symptom:** at 23:30 on 31 December in New York a UTC server minted 2027 for estimates, credit notes, returns, POs and bills while invoices said 2026.
- **Root cause:** the earlier fix moved the invoice year only; every other minting site read the server clock itself, and no list of the sites existed, so the fix reached the one named caller and left the other series on the old clock.
- **Lesson:** **When one number series moves to a rule, sweep every site that mints any series, route all of them through one helper that reads through the caller's own tx, and pin the class with a scan that fails a minting file that reads `getFullYear()`. A per-site fix leaves the next series on the old clock. Cf. [[L-223]].**
- **Guard:** `common/number-year.ts`; `common/no-server-clock-number-year.spec.ts` (repo-truth lane); `common/document-number-year.spec.ts` (the New York cases were red on master with 2027).

### L-406 · 2026-11-24 · domain · a refusal added to one write path is added to every write method of that entity, and a pin lists the methods; the check sits where the effect happens (#4479, W-1318)

- **Symptom:** a PO line written before the guard existed posted a stock lot and an item update against a FAMILY product at receive, although create, raise-from-bill and edit all refused it.
- **Root cause:** the helper was called by the writers that create or change lines; receive, the one that posts stock, was never listed. The first fix then checked every line before the qty <= 0 skip, so a PO holding a legacy zero-quantity FAMILY line could not receive its other lines.
- **Lesson:** **When a refusal is added to a write path, list every method of that entity that writes and pin the list in a spec that fails when one skips the helper. Put the check where the effect happens (quantity above 0 posts stock), not on the row, or a legacy zero row blocks the rest of the document.**
- **Guard:** `inventory/inventory.po-family-refuse.spec.ts`, `products/family-writers-tripwire.spec.ts`.
- **Recurrence (2026-12-10, #5383, W-1797 PR-1):** writers on a WRITTEN_OFF invoice were refused one door at a time. The refusal moved into the four shared primitives with a required `door` argument, so a new caller fails tsc until it names one (coded 409 `INVOICE_WRITTEN_OFF_LOCKED`); 22 DB tests cover the 14 doors.

### L-401 · 2026-11-21 · domain · a background or send step that can fail writes a status the screen reads and tells the operator; a log line is not a report (#4381, #4372, #4399)

- **Symptom:** a recurring invoice whose auto-send email failed still wrote `SUCCESS`, so the card read "Succeeded" for an invoice nobody had been sent; a standing order that failed for any reason but one was only logged, the 06:00 run placed nothing and no one was told; a counter sale that did not email the invoice said nothing about why.
- **Root cause:** each step handled its failure with a warning log and went on to the success write, so the only record of the failure was a log nobody reads. Judging "did it work" from message text (or from the absence of a throw) hid the typed cause.
- **Lesson:** **Write the outcome after the step that can fail, from a typed code (`INVOICE_RECIPIENT_MISSING`, not message text): the status the card or run summary reads, and one operator notice per failed item per run. A step that committed its work before a later step threw is created, never failed. Declare a shared text such as a status prefix once in `@routeflow/types` and pin a single source.**
- **Guard:** `recurring-invoices.service.spec.ts` and `run-prefix-single-source.spec.ts` (#4381); `order-templates.customer-prices-unavailable.spec.ts` (#4372); `pickup-complete.complete-at-counter.spec.ts` and `invoice-reminder-email.recipient.spec.ts` (#4399).

### L-400 · 2026-11-21 · domain · a confirm the page shows is not enforcement; the server refuses without the ack field, under the lock (#4387, #4396)

- **Symptom:** the order page asked "edit anyway?" before an items save turned a sent invoice back into a draft, but any other caller of the same route (an older page, a script, a second tab with a stale read) reverted the invoice with no confirm.
- **Root cause:** the first PR put the rule only in the web: the read sent a flag and the page confirmed. The write route never asked for proof that the person had seen it, so the confirm was advice. A "changed since sent" test that compared the stored fingerprint to one stage only also listed an invoice emailed as a draft and later sent final with the same lines.
- **Lesson:** **When a screen confirms before a write has a side effect the person did not ask for, the route takes an explicit ack field and refuses without it (a coded 409 that names what would change), checked after the row lock and after the older refusals, with the exempt callers listed. The page sends the ack after the confirm and handles a 409 from a read that went stale by opening the same confirm with the server's numbers.**
- **Guard:** `orders.service.sent-revert-ack.spec.ts`, `order-edit-revert-set.ack.spec.ts`, `invoice-changed-since-sent.spec.ts` and `SentInvoiceEditConfirm.n2.test.tsx` (#4396).

### L-368 · 2026-11-05 · domain · a guard that asks "does a document stand on this order" counts every link that ties a document to it, through one shared predicate

- **Symptom:** a guard refused to move an order while a live return stood on it, yet an inline return raised on another order let the sold-from order through; the goods were already restocked and a later cancel credited stock twice.
- **Root cause:** the guard counted `Return.orderId` only. For an inline return that is the carrying order; the order the goods were sold on is `ReturnItem.sourceOrderId`. The header link and the line link are two answers to one question.
- **Lesson:** **Write the "is there a live X on these orders" test once, as a predicate that names every link (header key and line source key, dead statuses excluded), and make every guard count through it. Before trusting a guard, list each way a document can be tied to the row and write a red case for the link the author did not think of.**
- **Guard:** `liveReturnWhere` in `returns/live-return-guard.ts`; `live-return-guard.spec.ts` RO-36, the DB rows RO-31..35 and the three-caller census `live-return-guard.structure.spec.ts`. Cf. [[L-223]] (sweep every emit site, not the named ones).

### L-340 · 2026-10-24 · domain · one declared row-lock order, a pin that classifies every lock site, and no exception map that grows (#3680, #3697)

- **Symptom:** customer merge, refund, credit-note create and credit restore deadlocked 20 of 20 times in barrier specs. A retry wrapper hid it, and the second path surfaced as a 500.
- **Root cause:** each path locked Order, Invoice, Return and CreditNote rows in its own order, and one known inversion was parked in a `KNOWN_INVERSE` exception map instead of being fixed.
- **Lesson:** **Declare the row-lock order once as a constant and have a pin classify every lock site against it, so a new site fails until it is classified. Fix an inversion and delete its exception entry; an exception map may only shrink. A retry wrapper is not a deadlock fix.**
- **Guard:** `ROW_LOCK_ORDER` plus `common/order-lock-callers.guard.spec.ts` (`KNOWN_INVERSE` is `{}`), `returns/refund-claimers.pin.spec.ts`, `restore-credit-lock-order.db.spec.ts`.
- **Recurrence (2026-12-02, B1557 #4826, B1578 #4847):** the same shape on the User/Driver pair, which `ROW_LOCK_ORDER` does not cover. B1557 had `ensureDriverRow` lock User then Driver, so a permit enable racing a change to DRIVER stopped failing with P2002 and P2034. Hours later B1578 found two more Driver writers that still took Driver then User: `retireDriverRow` (a move off DRIVER) and `DriversService.remove`. Each deadlocked against an enable for the same user. Before calling a lock order fixed, list every writer of both tables, including deletes and retires, and fix them in one PR. Guard: `users/users-driver-row.db.spec.ts` (d)–(d6), REG-B1557 and REG-B1578 on real Postgres; `drivers/drivers.service.spec.ts` REG-B1578 (the User lock comes before any write).

### L-305 · 2026-10-12 · domain · wrapping write controls in a gate covers only the controls someone wrapped; sweep the rest by search and pin the list

- **Symptom:** after the read-only gate shipped (WriteButton/WriteLink, a refusal notice in the shared Modal slot), UX re-runs still found raw write controls, hand-rolled dialogs and a driver shell with no notice; each was a separate P2.
- **Root cause:** the gate is opt-in per control and the notice rides a component slot, so anything not built on those components is outside it; the API side had a registry plus a route-walk pin (SA-776), the web side had neither.
- **Lesson:** **When a gate or notice is delivered by wrapper components, enumerate the surfaces by search (raw buttons that post to write routes, `role="dialog"` markup outside the shared Modal) and pin the list in a spec; state plainly which surfaces are knowingly outside it.**
- **Guard:** none automatic yet; propose a static scan on the web like the API's route-walk pin. Known gaps recorded: hand-rolled dialogs; the driver banner shows only after a refused write (no driver-readable status). Cf. [[L-225]]. Extended 2026-11-13 (B1): a staff-control gate for the customer role was added as one helper, `seesStaffControls` (`apps/web/lib/default-unit-line.ts`), and applied by sweeping every entry point the bug did not cite: invoice list and detail, dashboard quick-create, command palette, returns list and detail, the orders bulk bar and inline-return dialogs. Each has a `*.customer-role.test.tsx`; no scan lists every staff-control site yet, so a new entry point is covered only if someone sweeps it.

### L-301 · 2026-10-12 · domain · a revision or guard value is written in the same transaction and lock as the check that reads it

- **Symptom:** two concurrent writers both passed a revision check and both committed, because the new revision value was appended after the first transaction committed.
- **Root cause:** check and write were separate steps, not one atomic compare-and-set under the row lock.
- **Lesson:** **Read the guard value after taking the lock, compare, and write the new value in that same transaction. A guard stamped after commit is a log, not a guard.**
- **Guard:** none automatic; DB specs that race two callers against one row. Cf. [[L-239]].
- **Recurrence 2026-10-18 (B1234):** the delivered-line lock ran on the locked rows but decided whether it applied from the order status read before the lock, so a delivery landing in between skipped it. Applicability is guard state too: read it under the lock. Unit + DB stale-read cases now pin it.
- **Recurrence (2026-12-10, #5376, W-1888):** `recordPayout`, `voidStatement` and `approve` read the commission statement before any lock, so two concurrent payouts both passed the remaining-balance guard (payout sum 2400 on a 1200 statement). `lockCommissionStatement` (`sales-agents/commission-statement-locks.ts`, `SELECT ... FOR UPDATE` with the tenant predicate) is now the first query of each writer's transaction.

### L-223 · 2026-09-26 · domain · "one ledger writer" needs a sweep of every emit site, not the named ones (B863–B866)

- **Symptom:** after the named add-on call sites were routed through the new single ledger writer, `subscribe()` still booked add-ons with its own emit on the old live-catalog formula. Only the run's final review caught it.
- **Root cause:** the brief named the call sites, and the change declared "the single add-on ledger writer" without sweeping the tree, so an unnamed writer kept a second formula.
- **Lesson:** **Before declaring one writer for a ledger or event stream, grep the whole tree for every emit of those events and every `amountDelta:` site, not only the call sites the brief named. Route each one through the writer or exempt it explicitly.**
- **Guard:** #2186: `subscribe()` (`subscription-mutation.service.ts` :395-421 at review) was the writer the sweep missed and now calls `emitAddonDelta`. On master, `ADDON_ENABLED/DISABLED` is emitted only in `billing/addon-ledger.ts`. No structural pin yet; propose one beside `mrr-paying-predicate.parity.spec.ts`.
- **Recurrence (2026-12-01, B1530, #4710):** the same shape on stock. Order stock has one settle (`settleStockForEdit`, behind `applyStockMovements`), but the invoice-to-order back-sync (`recomputeOrderFromInvoices`) rewrote order lines' sale qty without it. A delivered order's draft raised 10 to 12 left the SALE rows at -10, and the ledger agreed with itself, so the drift report could not see it. Sweep every writer of an order line's `qty`/`status`/units, not only the screens that edit orders. When a second path settles after delivery, decide what a cut means before it books a credit: goods that left come back only through a Return (IF-1S section 13a). Guard: `apps/api/src/invoices/backsync-stock-parity.db.spec.ts` (REG-B1530, real Postgres, each pin red under its own mutant).

## security

### L-438 · 2026-12-09 · security · a new controller on `RolesGuard` declares `@Roles` per route, and a spec runs the real guard, because the guard fails closed and a mocked one hides it (#5356, W-1497)

- **Symptom:** GET and PUT `/layouts/dashboard` returned a bare 403 for an operator and a tenant admin, while `/orders` returned 200 on the same token.
- **Root cause:** `LayoutsController` used `@UseGuards(JwtAuthGuard, RolesGuard)` with no `@Roles`, and `RolesGuard` refuses when no roles are declared. The unit specs called the controller or mocked the guard, so the refusal never ran.
- **Lesson:** **Putting `RolesGuard` on a class without `@Roles` on its routes locks out every role. Declare `@Roles` on each route (a read and a write can admit different roles), and run the real `RolesGuard` and `Reflector` in front of the controller in the spec, for each role.**
- **Guard:** `apps/api/src/layouts/layouts.controller.roles.spec.ts` (all five roles on GET, the write roles on PUT); the operator-permission census pins the controller as `@PermissionBase`. No scan yet for a `RolesGuard` class with an undecorated route.

### L-188 · 2026-09-17 · security · demo-booking OAuth/booking tokens in URL query strings

- **Symptom:** an OAuth/booking token traveled as a URL query parameter, the exact shape that ends up in server access logs, browser history, `Referer` headers, and analytics scripts.
- **Root cause:** a query string is the easiest place to carry a value across a redirect, but also the least private transport HTTP offers.
- **Lesson:** **Never carry an OAuth token, booking token, or any other bearer-shaped secret in a URL query string; use a fragment (`#`, never sent to the server) for a client-side handoff, or a POST body for a server-side one.**
- **Guard:** none yet; propose a lint/review checklist item flagging `token`/`code`/`secret`-named query params on any new route. Restored 2026-11-01 (it was archived on 2026-10-31 for room): this is a rule about RouteFlow's own routes, and the agent privacy rules cover what an agent does with URLs, not what the app puts in them.

## web

### L-437 · 2026-12-09 · web · a focus fix needs a check in a real browser; jsdom has no exit animation, so a Radix close handler that passes in jest can fire late in Chromium (#5359, W-1497)

- **Symptom:** edit-mode focus rows passed jest, yet the "changed in another window" prompt set a `doneWanted` flag that stayed set after edit mode ended, so the next Edit dashboard put focus on Done, and one Enter closed edit mode. One focus case also passed at its own red commit, so it proved nothing.
- **Root cause:** Radix fires `onCloseAutoFocus` after the dialog unmounts, and in a browser after the 150 ms exit animation, so passive effects have already run by then. jsdom has no animation, so jest ordered the events differently from Chromium. Trusting the jest run, and the reviewers who judged from the diff, left the late handler unchecked.
- **Lesson:** **A handler that Radix defers past unmount keeps no state that another effect resets, and every focus test is watched red first. Before calling a focus fix done, run the Playwright keyboard spec in Chromium; a jest green on focus is not evidence about timing.**
- **Guard:** the late restore was dropped and the handler parks focus while the save runs (#5359 rounds 3 and 4); `apps/web/e2e/dashboard-edit.spec.ts` carries the Chromium cases (E2E is skipped on PRs, so the Mac's run is the check). No automatic scan for a stateful `onCloseAutoFocus` yet.

### L-415 · 2026-11-27 · web · a rename that deletes CSS custom properties leaves every `var()` that named them invalid, and an invalid background computes to transparent while the text stays white; a static test resolves every `var()` of a shared shell (#4566)

- **Symptom:** on `/signup` and every auth-shell page the submit button rendered white text on a white card. It was in the accessibility tree, so every role-based test passed, and no new trial could start.
- **Root cause:** `auth-shell.css` styled `.rf-auth .rf-btn` with `background: var(--b700)`. The site rename (#4531) removed the `--b700`, `--b800`, `--b500`, `--ink-2`, `--ink-3` and `--tint` aliases, and two more tokens had never been defined. An unresolved `var()` makes the declaration invalid at computed time, so the background became `rgba(0,0,0,0)`; the build and the type check do not read CSS.
- **Lesson:** **A change that renames or removes a design token greps every stylesheet for the old names, and a shared shell has a static test that every `var()` in it resolves against the token files and that a button's background resolves to a colour different from its text. A screenshot or a visibility check at the end of the sign-up path, not an accessibility-tree check, is what shows a button nobody can see.**
- **Guard:** `apps/web/components/auth/auth-shell-tokens.static.test.ts` (red on the old CSS, listing the eight dead tokens) and `signup/page.submit-visible.test.tsx`, both from #4566. Cf. [[L-400]].

### L-416 · 2026-11-27 · web · a popup its page keeps mounted while closed runs its data hook on every page load; the hook takes `enabled: isOpen`, and a census pins the whole-catalog readers (#4565)

- **Symptom:** the staff New order draft and invoice pages were stuck for a long time after New product was opened on a tablet. Measured on a seeded test business, the page load read the whole catalog once (about 2.9 MB at 2,534 products, one signed thumbnail each) before anyone opened a popup.
- **Root cause:** four popups (New product, Product create, Group as variants, Assign products) each called `useProducts({ limit: 0 })` above their `if (!isOpen) return null`. `limit: 0` is the fetch-all sentinel, and a mounted query is active, so it also refetched on every product save while closed.
- **Lesson:** **A component that renders `null` when closed still runs its hooks. Any query inside a popup the page keeps mounted passes `enabled: isOpen`, through one helper (`useCatalogWhenOpen`), and a count-pinned census lists the files that may read the whole catalog. A fix says what it measured and what it could not reproduce.**
- **Guard:** `apps/web/components/popup-catalog-reads.test.tsx` (per popup: no read while closed, none after an invalidation, one once opened; an inventory pin forbids a direct `limit: 0` read in an `isOpen` popup file) and `apps/web/lib/whole-catalog-census.test.ts`, from #4565.

### L-413 · 2026-11-25 · web · a navigation guard marks the history step it pushes itself and ignores it; otherwise its own `history.back()` reads as the person pressing Back (#4516)

- **Symptom:** in a form guarded against leaving with unsaved edits, clearing a field and typing it back with one more letter opened the "Discard your changes?" question by itself, mid-typing. The order page had the same fault when a quantity was typed back to its saved value and on.
- **Root cause:** the guard pushes a sentinel history entry while dirty and calls `history.back()` when the form goes clean. If the form went dirty again before that step landed, the landing arrived as a `popstate` and was read as a real Back. The first tests only cleaned once.
- **Lesson:** **A guard that writes to history tags its own steps, ignores their `popstate`, and puts its sentinel back so a real Back is still asked. Test clean-then-dirty-again before the step lands, not only one clean transition.**
- **Guard:** `apps/web/app/(dashboard)/orders/[id]/edit-leave-guard.redirty.test.tsx` and `products/[id]/page.leave-guard.test.tsx` (#4516).

### L-408 · 2026-11-24 · web · a quantity box a scanner can type into holds its text until Enter, Tab or blur, then judges the whole text as one number (#4481, W-1336)

- **Symptom:** a 12-digit barcode scanned into a focused counter quantity box left a 4 or 5 digit quantity with no message.
- **Root cause:** the box committed on every keystroke and a scanner types digits as keys, so each prefix was a valid quantity and the last one accepted stayed.
- **Lesson:** **Where a scanner can type into a focused box, hold the text and commit once on a boundary through the screen's own commit path, refuse an out-of-range whole with one sentence, and clear the held ref before the commit so the blur after an Enter refocus finds nothing. Make the mode opt-in per screen; the order builder keeps per-keystroke commit. Cf. [[L-385]].**
- **Guard:** `use-held-qty.ts`; `CounterSaleScreen.qty-hold.test.tsx`, `CounterLineRow.qty-refusal.test.tsx` (a scanned code, Esc, Undo merge).

## deploy

### L-360 · 2026-10-30 · deploy · a landing is deployed only when every service status on the merge commit is SUCCESS; the repo has more than api and web

- **Symptom:** a train merge showed api and web SUCCESS while the mobile service failed. A gate that named "both services" would have called the landing done.
- **Root cause:** the deploy gate counted two services, but the commit carries one status per Railway service (api, web, mobile and the root), and mobile builds from the same packages and lockfile.
- **Lesson:** **Read every status context on the merge commit (`gh api repos/<owner>/<repo>/commits/<sha>/status`). A landing is done when none is failure or pending, and a failed one is read before anything else ships.**
- **Guard:** the window script prints every context and stops on any failure; the runbook wording is owed. Extended 2026-10-31 (train Y): the script also waits until NO service is pending before it flips private (the Y script flipped on the web failure while api and mobile were still building); the Z merge script's `wait_settled` does this and its EXIT trap waits the same way.

### L-418 · 2026-11-27 · deploy · a post-merge job that is cancelled at its time cap every run is no signal; PR checks show the E2E job as skipped, so a red there goes unseen

- **Symptom:** for about two weeks (sampled runs from 2026-11-12 to 2026-11-27) every sampled master run whose `E2E (Playwright)` job actually started ended `cancelled` at 45 minutes and 15 seconds. Site PRs merged with their E2E red and nobody saw it, because on a PR the E2E jobs are `skipped` and the run reads green.
- **Root cause:** `ci.yml` starts E2E on Railway's `deployment_status`, not on the PR, and the job's `timeout-minutes` is 45. The suite had grown past the cap, so the job was killed before it reported. A cancelled run is neither red nor green, and a freshness gate that skips E2E reports a green run too, so no check ever turned red.
- **Lesson:** **Read the E2E job's own conclusion and duration, never the run's. A duration at the cap means no E2E evidence at all, not a pass. A change to the site, or any page E2E covers, is proven by the local E2E lane on the tree, and the PR body says so; a merge does not wait on a signal that cannot arrive.**
- **Guard:** none yet (the lead reads the job rows by hand); owed: a check that fails when the E2E job ends cancelled at its cap. Cf. [[L-367]], [[L-388]].

### L-419 · 2026-11-27 · deploy · `npm run post-deploy-check` defaults to `http://localhost:3000`; a green run is not evidence about production unless `SMOKE_BASE_URL` names it

- **Symptom:** a deploy runbook step and the `regression` script both end with `post-deploy-check`, and the run printed a pass. Nothing said which API it had asked.
- **Root cause:** `scripts/post-deploy-check.mjs` reads `SMOKE_BASE_URL` and falls back to `http://localhost:3000` (and the `e2e-routeflow` test business). `local:validate` runs it against the local stack on purpose, so the same command is a local proof in one place and silently the same in the deploy runbook.
- **Lesson:** **A smoke script's target is part of its result. Print the base URL first and name it in the report; production proof sets `SMOKE_BASE_URL` to the deployed API and says so, and a pass without that line counts as local only.**
- **Guard:** none automatic. Cf. [[L-360]], [[L-393]].

