# Lead handoff, Windows main session (2026-11-10, updated 2026-11-11T05:39Z at weekly 98%)

**Owner:** stepped out ~08:00Z: "keep things running, get the work done; write the handoff and the next lead session prompt at 99% usage". Standing: land green batches (no box per window; migrations and prod commands still need the owner's per-call yes); Mac mini for heavy tests; STOP at 99%, nothing new starts, resume after reset **2026-11-12 10:00Z**.

**State:** master **a64c3774be** (window 28b: #4272 #4269 #4276 #4273; all 4 services SUCCESS at head; post-deploy PASS; board #3686 6765500928). Repo PRIVATE. Open PRs 7 (incl. new #4281). Window 28 first attempt aborted 09:08Z on #4274 (nothing merged).

## SA-1125 (API DB login switch): DONE (SA rf-specs 3b785a050)
- Since 07:36:06Z the prod API connects as `routeflow_app` (NOSUPERUSER, BYPASSRLS). V1-V4 all pass (+30 log check 08:07:28Z: 0 permission denied, health 200).
- Rollback: set api DATABASE_URL to `${{DATABASE_URL_PREVIOUS}}` and redeploy.
- Owner housekeeping ~11-17: delete APP_DB_URL_CANDIDATE + DATABASE_URL_PREVIOUS; optionally remove the lead ssh key (routeflow-lead-pc).
- In-container access: plain ssh to the user from `railway.cmd ssh config --service @routeflow/api --dry-run`, `'cd /app/apps/api 2>/dev/null || cd /app; node -' < script.js`. Scripts local-assets/lead-2026-11-09/sa1125-*.

## Not yet landed
| Item | sha | next |
|---|---|---|
| #4281 SA-1118 | 6f9797ae82 | gate-complete (Tier 1, 2 PASS at this sha), merges clean on a64c; land in next window |
| factory PR-1a (branch feat/sa1124-pr1a-offline-create) | 92c874b04c | CONFLICTS with a64c (size-ratchet.spec.ts): factory merges master, readers re-pin (delta), then open PR |
| factory PR-1b (feat/sa1124-pr1b-review-gate) | e418dde39f | CONFLICTS (size-ratchet.spec.ts, invoices.service.ts): merge master after PR-1a, delta reads; body fixed per SA-1135 |
| factory PR-1a2 (local, not pushed) | 25b47d8907 | owes type ratchet, full api jest, Opus review, orders+invoices DB lanes |
| #4280 W-1187 PR-1c | 7c1dad52cf | master merge after PR-1a (ratchet baseline), readers re-pin |
| #4274 B929 | c718ace2e5 | REAL RED on Linux CI: prisma-call-place.spec B5-5 (a.one logged twice; stack-keyed dedupe differs in/out of runAtPlace). bug-high fixes red-first after reset, delta read |
| #4264 counter park | 6f05ec7235 | conflicts on ParkedSalesDialog.tsx with #4273 (now on master): counter merges master, two delta readers (Tier 1). Counter waits for the lead's message |
| #4275 wp11 | bdde4393cc | round 2 (Restore MUST folded); evidence #3686 6762352924; two Mac mini readers (Tier 1) |
| B1296 (fix/b1296-system-client) | c5c5ca437f | body #3686 6761799726; two readers, then PR |
Verify every head with `gh pr view N --json headRefOid` / `git ls-remote` before a window; a moved sha = re-pin.

## Lanes (all stopped at safe spots)
- factory: as above; handoff side-session-notes/local_f4be8fcf-.../factory-sa1124-handoff-2026-11-10.md.
- bug-high: after-reset queue (notes: bug-high-after-reset-queue.md): #4274 red first, then SA-1134-D1 (after #4281 lands), B916. Parked B900 tests local 93d42d4fd6.
- wp7: stopped after #4275 round 2. counter: waiting. SA: at rest, next number SA-1136; next on the DB login is SA-1123 (c) after its census.
- Owner box owed: SA-1134-O1 (cancelled draft reopens as draft (Recommended) or live).

## Window procedure (proven 11-10)
1. Head check: edit MEMBERS/WT in `local-assets/lead-2026-11-10/train28-head-check.sh` (sets RUN_DB_SPECS=1; npm ci first; hooks off per command), run in background.
2. Window: edit MASTERFULL/MEMBERS/REOPEN in `local-assets/lead-2026-11-04/train28-window.sh` (or copy to train29); opener `local-assets/lead-2026-11-10/open-window-28b.sh` shows the watchdog → deadline → check-no-runner → script chain (edit its wait time and master sha). Never open a window while an older watchdog is still armed.
3. After: services SUCCESS at head, PRIVATE read back, `SMOKE_BASE_URL=https://routeflowapi-production-d504.up.railway.app npm run post-deploy-check`, board post, ledger, bookkeeping docs PR (owed for windows 27 and 28b).
Lesson logged 11-10: the head check runs on Windows only, so members touching apps/api/src/prisma should also run the api unit lane in a Linux (node:24) container.

## Records
Ledger local-assets/growth-review-2026-11-04/ledger.md (append, `date -u`). Overflow lane msgs: local-assets/lead-2026-11-09/pending-lane-msgs.md. Board #3686. Monitor faults to fix later: billing-blocked runs counted as failing; master commits counted as unpushed.

## Update 2026-11-11T05:39Z (supersedes the lines above where they differ)
- Read back now: master a64c3774be, repo PRIVATE, open PRs 7.
- **Counter set (owner asked "all done?"): NO, 1 of 6.** W-1185 item count DONE (#4273). W-1184 back/leave parks + W-1186 unknown scan opens New product: open in #4264 (master merge + two delta reads). W-1187: #4268, #4269 merged; #4280 conflicts; web drag, Sort A-Z, buyer-portal drag not started. W-1188: #4265, #4272 merged; PR-2 web date chip and PR-3 regular-order chip not started. W-1183 umbrella open. Also open: counter apple-ux re-walk, return at a different price part 3, clerk confirms over the credit limit. Plan: local-assets/lead-2026-11-09/urgent-counter-order-plan.md. Ops monitor shows these as "planned" (stale). **This set is first after the reset.**
- **Catalog tenant upload:** owner allowed the upload 11-10 and asked for a parallel lane (catalog-upload session local_423216d1-d911-41fc-a844-700f07a918fa). It stopped at "Sign in as admin": its classifier refused the click; the lead did not do it for the lane. Owner approves in that session or signs in themselves. Files: local-assets/catalog-research/catalog-import-2026-11-10.csv (96 rows, Rate 0, SKU empty) + photos-to-upload/ (3 exact-match photos). Fresh prod backup taken: backups/production_20261110_175113_pre-catalog-import.sql (verified). Prices: $0 now, re-import the priced sheet later.
- **Impersonation bug (file + route):** "Sign in as admin" lands on /login when a buyer-portal session is open. Cause: the impersonate handler (apps/web admin/tenants/[id]/page.tsx ~2050-2065) sets localStorage + tenant cookie but never the rf-op-auth presence cookie; middleware resolveOperatorPathGuard then treats it as buyer-only. Fix: impersonate sets the op presence cookie, exit clears it. Workaround: sign out of the buyer portal first. Old (since 7aa20e712b, 09-04), not caused this week.
- Next lead prompt: .claude/handoffs/2026-11-12-next-lead-prompt.md (counter set first).

## Environment inventory (05:45Z 11-11, read-only; full: local-assets/lead-2026-11-10/environment-inventory-2026-11-11.md)
- origin/master a64c3774be, PRIVATE; no watchdog running, Docker down, :3000/:3001 free, C: 108G free (89% used). Local master ce0ed80a11 is 204 behind (main checkout dirty: 672 entries, 578 are .claude/campaign/bugs churn; 2 stashes, not inspected).
- Open PRs 7, no sha moved vs the gate table. Not in the table: #4278 (cost-attribution chore, CLEAN) and #4263 (dependabot): gate status unknown, check them.
- **At-risk work: 40 unlanded local branches with commits on no remote ref** (PR-1a2 25b47d8907, B900 tests 93d42d4fd6, w1170-f/g/h 31 commits, fix/c1b-tenancy-optional-models, factory-* fixes, feat/ai-limits-pr1, backup/w1187-pr1b-full, ...). Owner of each lane decides push or drop; pushes run the pre-push verify, so queue them.
- Worktrees 251: 36 dirty (real edits in wt/sa-bk, wt/counter-mm, wt/gf-ins1, wt/fac-radix, wt/fac-1062, wt/counter-pk4, factory-lane-fb7c4e, wt/wt-px-3755, b313-reg-e2e), 29 clean but holding unpushed commits, 168 finished clean (list: local-assets/lead-2026-11-10/worktrees-finished-2026-11-11.txt).
- Branches: remote 48 (4 merged, 2 superseded, 7 open PRs, 23 recent no-PR, 12 stale >21d needing keep/delete); local 208 (110 merged, 31 superseded/squash-landed, 58 unfinished no PR). ~2,680 pr/rv/review fetch refs are clutter. git cherry overstates "unique" for squash-merged branches.
- Cleanup needs the owner's yes (janitor --paths with the finished list; never --force, never worktree remove --force on the PC).

## Catalog upload DONE (05:47Z 11-11, catalog-upload session)
- Preview 96 created / 0 updated / 0 errors; Import 96 created. Photos 3/3 attached. All prices $0 (re-import the priced sheet when the client sends it; the importer updates by barcode then name). Result: local-assets/catalog-research/upload-result-2026-11-11.md.
- Follow-up: the tenant now shows 99 products; 3 pre-existed (e.g. an older 2g 20ct item that may duplicate a new row). Owner/client decides whether to merge or archive the old ones; nothing deleted.
