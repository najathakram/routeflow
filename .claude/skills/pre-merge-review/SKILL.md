---
name: pre-merge-review
description: Independent, adversarial review that every PR must pass BEFORE it enters a merge window — plus the bounded fix loop when it fails. Use before merging anything to master, when the lead fills block A, when a PR reports "ready", or when the user says "review before merge", "pre-merge", "is this safe to merge". Not a substitute for a lane's own in-lane review; it is the second, independent gate that catches what an embedded reviewer structurally cannot see.
---

# Pre-merge review — the independent gate

**Owner ruling 2026-09-13: every change is reviewed independently before merge.** Same day,
evidence for why: PR #710 had passed **three** in-lane Opus refute rounds and full CI, and read
READY; one independent pass found a money seam (two halves of a door quote fed from
differently-filtered line sets — drivers over-collecting cash). PR #711 read READY and carried
1,012 lines of engine scratch at the repo root and 19 commits authored by a test identity, about
to land on a public master. Neither lane could see its own blind spot. This gate exists for that.

## Model routing (owner rulings 2026-09-13 + 2026-10-15 — the decider never implements; Fable is not used)

| Step                        | Model · effort      | Why                                                                   |
| --------------------------- | ------------------- | --------------------------------------------------------------------- |
| Hygiene pre-check           | **Haiku** · low     | mechanical: authorship, root scratch, secrets, client ids             |
| Independent verdict         | **Opus** · high     | a verdict over a compact input; the tier that has been catching seams |
| Fix (if BLOCK)              | **Sonnet** · medium | the lane's own executor writes the fix from a design                  |
| Fix design (if non-obvious) | **Opus** · high     | what to write                                                         |
| Re-review of the delta      | **Opus** · high     | delta only, never the whole PR again                                  |
| Docs-only PRs               | lead reads the diff | an adversarial pass on docs is theatre                                |

Opus (alias `opus`) for every verdict and design step; Fable is not used. Never the lane's own in-lane reviewer for the verdict — independence
is the entire point.

## Procedure

### 0. Scope the PR

`gh pr view <n> --json headRefName,changedFiles,additions,deletions,isDraft,mergeable`. Locate the
worktree that holds the branch (`git worktree list`). **Read-only** on that worktree — `git -C <path>`,
never `cd` into another session's tree.

- **Docs-only** (no `apps/`, `packages/`, `scripts/`, `.github/`): the lead reads
  `git -C <wt> diff master...HEAD --stat` and the diff itself, records CLEAN, done. No agent.
- **Code**: continue.

### 1. Hygiene pre-check (Haiku, or the lead by hand — ≤ 2 minutes)

These are the cheap, mechanical things that were about to reach a public master on 2026-09-13:

- **Authorship**: `git -C <wt> log origin/master..HEAD --format='%ae' | sort | uniq -c`. Any
  address that is not the pinned identity is a BLOCK (a test identity on public history).
  Check the _repo-level_ config too: `git -C <repo> config --show-origin user.email` — a
  repo-local override poisons every worktree at once.
- **Scratch at the repo root**: `git -C <wt> diff master...HEAD --name-only | grep -vE '^(apps|packages|scripts|docs|\.claude|\.github)/'`
  — engine artifacts (`build-plan.md`, `cause-brief.md`, …) written to cwd instead of the run dir.
- **Secrets / client identifiers**: the repo goes public for CI. Grep the diff for connection
  strings, tokens, and any live client slug or business name (approved test tenants only:
  `test`, `e2e-routeflow`, `routeflow-demo`, `qa-*`, `e2e-*`, `ux-audit-*`).
- **Migration present?** If `apps/api/prisma/migrations/` changed: this PR needs the owner's
  prod-migrate window and the drift gate; flag it on the queue row.
- **Design Gate (owner R19)**: the PR body links its spec or carries a Lite/Hotfix gate block, and
  `node .claude/skills/future-proof/scripts/check-gate.mjs <spec>` (or `gh pr view <n> --json body -q .body | … -`)
  exits 0. No gate, or a failing one, is a BLOCK; the brief then adds the gate's PR-stage checks
  (`.claude/skills/future-proof/references/REVIEWER-CHECKLIST.md`).

### 2. Build the reviewer's brief — this is where the value is

The reviewer must be told **what an embedded reviewer could not see.** A generic "review this"
re-finds what the lane already found. Always include:

1. **Provenance and risk profile.** Who/what produced it (hand, engine, resumed engine). What
   review it already had (e.g. "three in-lane Opus rounds"). Known incidents on this branch
   (e.g. "the engine reported complete over five red tests"; "a test was mutated to match the
   implementation and restored by hand"). Late hand-patches that never went through a loop.
2. **The invariant the batch exists to protect**, stated as a sentence. The reviewer verifies
   _that_, not the diff's self-description.
3. **Required explicit yes/no answers** (pick the ones that apply; always the first two):
   - Did you find any **weakened assertion** — a looser `expect`, a deleted test, an exact
     match turned `objectContaining`, a case renamed away?
   - Can any **money write double-apply** on retry/offline replay?
   - Is every new/changed query **tenant-scoped** (`forTenant()` / `tenantTransaction`; the
     tenant proxy scopes only the top-level model — nested relation filters are not scoped)?
   - Any **locally redeclared enum/shape** instead of `@routeflow/types` (lesson L-072)?
   - Any money math outside `@routeflow/pricing`, any `qty * unitPrice` on a boxed line?
   - A **second lock** layered on `withAdvisoryLock`, or a transaction threaded into
     `updateOrderItems`?
   - For a seam: are the two halves of any computed amount fed from **the same filtered set**?
     3b. **Radius.** Embed the review-pack radius for every changed export. An unaddressed grep-only caller of a changed contract is a FAIL. Label post-sha symbols.
4. **Scope discipline for the reviewer**: hard cap ~12 tool calls; work from the diff and the
   files it touches; no repo-wide exploration; no style/formatting findings; report only what
   would hold the merge or that an approver must know.
5. **Return contract**: `VERDICT: BLOCK | MERGE-WITH-NOTES | CLEAN`, each finding as
   `file:line — concrete failure scenario (inputs → wrong outcome) — why it matters — confidence`,
   plus the required yes/no answers stated explicitly. Under ~600 words.

Template: [reviewer-brief.md](reviewer-brief.md).

Optional extra lenses (machine-local; skip if absent), never a substitute for the Tier gate: `~/.claude/skill-library/pocock-code-review/`, `addy-doubt-driven-development/`, `ponytail-review/` (every line needed?), `addy-security-and-hardening/` for auth or tenancy diffs.

### 3. Dispatch

One `Agent` call, `model: opus`, `effort: high`, `subagent_type: general-purpose`, the brief
above. **Never the lane's own session**, never a reviewer that already reviewed this branch.
Two PRs → two agents in one message, in parallel.

**DARK until the flip (R5):** the dispatch count is `node scripts/review-tier.mjs` (tier 1 = two
independent PASSes, tier 2 = one). Record its line next to the hand tier; keep tiering by hand.

### 4. Record the verdict where merges are decided

Write it on the PR's row in the merge queue (`local-assets/handoff/<date>/MERGE-QUEUE.md`):
verdict, the blocking findings verbatim-short, owner lane, required answers. A **BLOCK removes
the PR from block A** until cleared. MERGE-WITH-NOTES stays in block A only if the notes are
hygiene the owner lane clears before the window; otherwise it is a BLOCK.

### 5. Fix loop (bounded)

- The **owning lane** fixes it — red-first test for the finding, Sonnet fix, **one** in-lane
  Opus refute of the delta. Not the reviewer, not the lead.
- **DARK until the flip (R5):** label each finding **MECH** (format, commit subject or trailer,
  comment typo, import order) or **MUST**; label only while dark, the delta re-read below is still
  dispatched. For each MUST the builder replies **ACCEPT** (fixed at sha) or **REJECT** (reason
  plus evidence); a REJECT goes to the same reviewer's delta read, which holds or withdraws it.
- Then the lead dispatches an **independent re-review of the delta only** (`git diff
<verdict-sha>..HEAD`), same model, a brief that quotes the original finding and asks: is it
  closed, and did the fix introduce anything? Never re-review the whole PR.
- **Two rounds maximum.** A PR still BLOCKED after two independent rounds is escalated to the
  owner with both verdicts side by side — not merged, not silently re-reviewed a third time.
- Hygiene BLOCKs (authorship, root scratch) are cleared by the lane with a rebase and **one**
  force-push (a branch push is not a merge and is not covered by any merge freeze); re-verify
  with the step-1 commands, no agent needed.

### 5b. After the merge — the registry is part of "done" (owner ruling 2026-09-13)

A fix is not finished when it merges; it is finished when the registry says so. Within the same
window as the merge (or in the Option B follow-up PR at the latest):

- every registry row the PR fixes: `node scripts/campaign/bugs.mjs prove B### --pr <n>` — from a
  master-current tree, via the CLI, never a hand-edited `state:`;
- every fix the PR shipped that has NO row yet (neutral tags like `TRIAL-1`): the sole minter
  files it **as fixed, citing the PR**, not as queued — a fix without a row is invisible to the
  next audit;
- rows the PR _claimed_ but did not fix: release the claim (back to `queued`, with a note).
  The lead checks this on the next PR from the same lane; a lane with unproven merged fixes does
  not get its next PR reviewed until the rows are current. Periodic reconciliation (a worker
  auditing every open row against master for fixes that already landed — batch F49 found 31,
  #693 fixed two nobody proved) is a standing task, not a one-off.

### 6. Gate semantics

- No PR enters block A without a recorded verdict of CLEAN or cleared MERGE-WITH-NOTES.
- A verdict is per-HEAD. New commits after the verdict → re-review the delta, **except a merge-only delta**
  (a master merge, an empty remerge-diff, the PR's own patch byte-identical): when
  `merge-delta-check.sh` posts `DELTA-CHECK <PR> <old> -> <new> CLEAN` there is no re-read and no beta
  re-walk (lean rule 2, `fleet-lead/references/LEAN-RULES.md`). A hand resolution is NEEDS-READ: one read of
  the resolved hunks only, and readers run only the specs that delta touches (lean rule 3).
  **DARK until the flip (R5):** run `node scripts/review-delta.mjs <verdict-sha> <head-sha>`; record
  the `review-delta` line beside the verdict; for any other delta still dispatch the re-read; the flip
  compares the two. A carry still needs green CI at the new head.
- The independent pass **replaces** in-lane rounds 2 and 3, it does not add to them: the
  house standard is one in-lane refute + one independent verdict. Four Opus passes where two do
  better is the cost the owner cut on 2026-09-13.

## What this skill deliberately is not

- Not a code-style review. Not a place to file nitpicks.
- Not a replacement for the lane's red-first tests or its one in-lane refute.
- Not a third or fourth review round — if a PR keeps failing, the lane's design is wrong, and
  that is the owner's call.

## Learning clause

After every BLOCK that reaches production-adjacent code, append one line to
`references/CATCHES.md`: date, PR, the class of defect, why in-lane review missed it. That file
is how the brief in step 2 gets sharper; a catch that leaves no record teaches nothing.
