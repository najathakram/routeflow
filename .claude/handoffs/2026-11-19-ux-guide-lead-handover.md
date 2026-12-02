# UX guide lead — handover 2026-11-19 02:35Z (safe stop)

Previous seat: "UX guide handover (rebrand hand-over session, id 190e6e)" (this session). Full log: `.claude/handoffs/2026-11-14-ux-guide-lead.md`
(130 KB; grep it, don't read it whole). Sources: `local-assets/ux-eval-2026-11-12/` (REPORT.md, bugguide/, rulings/UXG-R*.md,
FOLLOW-UPS.md, OWNER-DECISIONS.md, pr-bodies/, proof/). Slot queue: `local-assets/lead-2026-11-14/slot-queue.md`.

## State at handover
- origin/master `8faa1a09e5` (deployed, SUCCESS). Repo PRIVATE. Merged so far: #4315 #4316 #4331 #4334 #4336 #4350 #4351 #4352 #4353.
- **#4358** (P04) OPEN @bed13071c5, PASS 6994247918 on #3686. Window 60 was **stopped before merge** (Windows Lead safe stop 02:35:57Z); master still 8faa1a09e5, repo PRIVATE. Don't push to it; the new Windows Lead re-opens a window.
- **SAFE STOP at 02:35Z 11-19 (owner asked). Nothing is running for this seat; nothing was pushed.**
  - C5 PR-2 full web jest (slot **5j**) was killed mid-run: no result, re-run it. Already clean at df73edd076: web tsc 0
    (web tsconfig includes every test file; ignore `webtsc-specs rc=2`, a scratch tsconfig that cannot see jest types), lint 0, prettier 0.
    Gate script and logs: `batch1/run-c5b.sh`, `batch1/c5b.summary` in scratchpad
    `C:/Users/admin/AppData/Local/Temp/claude/7e59142e3f77cf6c/ec6a406b-5e7e-4103-bcd1-eae904d285b4/scratchpad/` (the script does NOT take or remove the lock; take it yourself).
  - Orphaned jest processes killed; **gate lock released** (`local-assets/lead-2026-11-14/uxg-gate.lock` absent).
  - Slot queue: 5j STOPPED (re-queue), 5k (lane B, B-11a) and 5l (C5 PR-3) ON HOLD.
  - node_modules delete in merged trees was stopped part-way: uxg-a root node_modules is PARTIAL (apps/web gone); uxg-b7a, c, c2, c5, d,
    p01, w1a untouched. All eight are MERGED and clean; finish with `cmd /c rmdir /s /q` per node_modules (removes links without following). C: 31 GB free.
  - Lane B told to stand down (no gates, no push). Windows Lead told of the stop; my asks to it (Mac mini Jest route, one combined
    window for 2a + 2b) are yours to follow up.
  - Local, installed, clean, NOT pushed: C5 PR-2 df73edd076 (uxg-c5b), C5 PR-3 7cebfb8291 (uxg-c5c, stacked on PR-2), B-11a 2ea93cccd5 (uxg-b11, lane B, stacked on PR-2).
  - No builder for C5 PR-4/PR-5 or C1 was started; no wave-2b tree was rebased or installed.


### Branch heads and installs at the stop (no install, verify or push running)

| Tree (C:/ClaudeCode/wt/) | Branch | Head | node_modules | On origin |
|---|---|---|---|---|
| uxg-c5b | `feat/uxg-c5-pr2-finance-customer-cards` | df73edd076 | installed | local only |
| uxg-c5c | `feat/uxg-c5-pr3-inventory-cards` | 7cebfb8291 | installed | local only (stacked on PR-2) |
| uxg-b11 | `fix/uxg-payments-received-empty` | 2ea93cccd5 | installed | local only (lane B; stacked on PR-2) |
| uxg-p04 | `fix/uxg-settings-restrictions-in-attention` | bed13071c5 | installed | yes, #4358 |
| uxg-e | `fix/account-mail-background` | 7a85b71653 | not installed | local only (base a1e5a564f9, not rebased) |
| uxg-e2 | `fix/sign-in-one-password-check` | 5716afc511 | not installed | local only (stacked on uxg-e) |
| uxg-w1b | `feat/uxg-w1b-buyer-phone` | b8047b706f | not installed | local only (rebase --onto origin/master 3c66dd73c8) |
| uxg-r11 | `fix/buyer-deep-link-seller` | e63fc9491f | not installed | local only (same rebase) |
| uxg-r12 | `fix/buyer-seller-from-address` | 8ba3d83b80 | not installed | local only (same rebase) |

Slot rows: 5j STOPPED (re-queue), 5k and 5l ON HOLD; Windows Lead says 5j-5l stay queued, start none until the new leads say so.

## Owner answers in force (all in chat, this session)
- npm ci: yes in uxg-c5b, uxg-c5c, uxg-b11 (done, all exit 0) AND "Yes, all of them" for the 5 wave-2b trees (uxg-e, uxg-e2, uxg-w1b,
  uxg-r11, uxg-r12) and up to 4 new build trees (C5 PR-4, C5 PR-5, C1 one map, follow-up PR). One install at a time, `cmd /c dir /AL <tree>`
  first (no junction), stop if C: < 10 GB, then `npm run build -w packages/pricing`.
- Delete node_modules in merged trees only: yes (stopped part-way, see above).
- Full web Jest may move to the Mac mini: yes. Route unknown to me; asked the Windows Lead (msg 02:2xZ) for the recipe. Until then, PC under the lock.
- Goal the owner set: run in parallel, expedite.

## Next steps, in order
1. **C5 PR-2** (`feat/uxg-c5-pr2-finance-customer-cards` @df73edd076, local only): re-run the gates under the lock (slot row, CPU < 70%); when full web jest is green, add the suite/test counts and
   `SelectionBar.test.tsx` (new) to `pr-bodies/c5-pr2.md` line 16 (body already updated for the rebase: base 8faa1a09e5, 18 files,
   SelectionBar bullet; old copy `c5-pr2.pre-rebase.md`). check-gate the body, brand scan 0, audited-skip push
   (`SKIP_VERIFY=1 SKIP_VERIFY_REASON="..."`), open PR base master, ops item + link (`node tools/ops-monitor/bin/rf.mjs item new ... / event link`),
   ask rf-review (local_342f392b-8155-4d12-ba95-4c5103757cf8) for a fresh Tier 2 read posted on #3686, batched line to the Windows Lead.
2. Tell lane B (local_1711d950-afa4-48c1-9b3f-5196a9f9e117) "PR-2 is on origin" + slot go: **B-11a** @2ea93cccd5 in uxg-b11 (installed, rebased, range-diff all "=").
3. **C5 PR-3** @7cebfb8291 in uxg-c5c (installed): gates (row 5l), update `pr-bodies/c5-pr3.md` "Stacked on ... b5e2ee3aa9" to the pushed PR-2 sha, push, PR stacked on PR-2.
4. **Wave 2b prep now** (don't wait for 2a merges). All five trees are clean, local only, based on a1e5a564f9:
   - uxg-e `fix/account-mail-background` 7a85b71653 (2 commits); uxg-e2 `fix/sign-in-one-password-check` 5716afc511 (stacked on e, +3). Tier 1 x2 each.
   - uxg-w1b 7 commits, uxg-r11 8, uxg-r12 16: the first 4-5 are lane C's commits already squashed into master (#4334) — rebase with
     `--onto origin/master 3c66dd73c8` (merge-tree was clean). R12's old Tier 1 PASSes stood only at 8ba3d83b80: fresh reads needed.
   - Rebase in each tree's own worktree (allowed), npm ci, gates, push, PR, fresh reads.
5. **Build the unbuilt** (all branch conditions now merged: W1-A #4336, lane D #4352, lane C PR 2 #4351):
   - C5 PR-4 run/dispatch panes and C5 PR-5 reports picker: `rulings/UXG-R10-c5-phone-tables.md` (+ amendment, R10-A1). Disjoint files, two builders, new trees off origin/master.
   - C1 one map PR-1..PR-4: `rulings/UXG-R8-c1-one-map.md`. Spec says branch each after the previous merges (shared layout.tsx,
     CommandPalette.tsx); to expedite, build as one local stack in one tree and cut refs at commit boundaries (`git branch <name> <sha>`,
     no checkout). Tell the SA lane (local_6fa91768-b769-4b71-83f6-1926061c333f) about the stacking first. Re-verify every path:line on master.
   - Builders: Sonnet 5.5 medium, test-first; Opus reviews. Each tree gets its own npm ci (owner yes covers 4 new trees).
6. **Follow-up PR** A48, A49, A51-A62 (FOLLOW-UPS.md) + dock class fix A42-A45, after #4358 merges (A60/A61 touch its files).
7. **Docs-only bookkeeping PR**: FOLLOW-UPS rows, lessons, code map (Gate 2/3 trailers).

## Rules that bit this seat
- Verdicts count only when posted on #3686 at the exact head; in-session reads never carry. A PASS carries a rebase only if range-diff is "=" on every commit.
- Message lanes by `local_…` id; display names can be unreachable. A peer's "release" is never owner approval.
- Ops stop hook: every branch + PR needs an ops item link before the turn ends.
- Never: force push, `--no-verify`, stash/switch/reset --hard in lane trees, edit the dirty main checkout, merge, flip visibility,
  railway/prod commands, touch `apps/web/public/site/**`, `(marketing)/**`, `e2e/8*-site-proof*`. Brand scan (the case-insensitive regex in the 11-14 card) = 0 before every push/post.
- Max 4 of this seat's PRs open at once; no junctioned node_modules.

## Lanes (all idle unless noted)
Windows Lead local_48834784-f206-4dbf-9be1-18be914d1fdf (owner channel, names windows) · lane B local_1711d950-afa4-48c1-9b3f-5196a9f9e117 ·
rf-review local_342f392b-8155-4d12-ba95-4c5103757cf8 · rf-bugs local_cd372be8-cb95-4c45-b032-9c76507ee55b · uxg-sa local_6fa91768-b769-4b71-83f6-1926061c333f ·
lane C local_f2cb69b8-67d6-402d-9738-293e1053ef4b · lane A local_71cffa0b-55ea-4352-bead-27310c16acf8 · W1-A local_8df72ee3-38e1-4096-a032-8d0167517d1c.
New lead: tell the Windows Lead and lane B your session id in your first message.

## Remaining count
2a: 4 PRs (#4358 merging, C5 PR-2, B-11a, C5 PR-3). 2b: 5 built PRs. Unbuilt: C5 PR-4, PR-5, C1 PR-1..4. Then follow-up + docs PR.
