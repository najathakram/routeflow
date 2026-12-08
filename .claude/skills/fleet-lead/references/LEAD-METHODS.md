# Lead methods that made landing fast and cheap (2026-12-05)

Read this after `.claude/STANDING-RULES.md`. The standing rules are the owner's rulings (review tiers, FAST lane,
targeted tests, betas on Haiku/Sonnet, PR age, DB slot, usage thresholds). This file is how the lead works
inside them. Each method names the incident that earned it; the anchors are in `LEAD-LOG.md`.
Paths under `local-assets/` and `~/.routeflow/` are machine-local (gitignored or outside the repo): each
machine keeps its own copy, and a fresh clone has none of them.

## Landing

1. **One landing train, not hand merges.** A background script reads a list of `<PR> <tier> <beta> [after=<PR>]`
   rows every ~4 min. When CI is green and the verdicts and BETA line are posted at the head, it runs the gated
   merge, waits for the 4 Railway deploys and a 200 from health, then drops the row. Tier 1 = two PASSes (money,
   screens), tier 2 = one. The PC copy is machine-local (`local-assets/pr-audit-2026-12-05/train.sh`), and its
   productised build is ops item W-1738. Read `train.log`; never restart it blindly.
2. **Refusals name their cause.** "tested base too stale" means the builder merges master. A missing trailer
   means an empty commit carrying `Bookkeeping-Follow-Up: pending`. Docs-only PRs are exempt from the trailer.
3. **Carry, don't re-read.** After a clean master merge whose PR-own patch-id is unchanged, a reader posts a
   carry of their verdict at the new head. The BETA line carries the same way: `BETA · #N at <sha> · PC ·
   carried · PASS (carried from <comment id>; <why no screen changed>)`. The train counts only lines that
   start with `BETA`, so a carry written inside a verdict does not count.
4. **Delta re-pins only.** A reader reads the delta from its last verdicted head, and holds the re-pin until
   the builder's CI-fix head is pushed: one read, not two.

## Lanes

5. **Lanes talk directly** (`local-assets/fleet/LANES.md`). The lead routes only pushes, verdicts, blocks and
   owner answers, in three lines or fewer. Each reader owns a block of R-ids, so there are no id collisions.
6. **A red CI goes to the builder with the first `##[error]` per job**, not a summary. Most reds today were
   source pins flagging new files, not logic bugs.
7. **Account switch or quota stop:** every lane commits open work locally, writes
   `local-assets/fleet/cards/<lane>.md` (tree, branch, local and remote sha, uncommitted files, next commands),
   and stops. Never clean a tree to stop it.

## Cost

8. **Subagents for wide reads.** Ops cleanup, asks triage and list status ran as 3-4 parallel Sonnet agents,
   each writing a table to `local-assets/ops-clean-<date>/`, so the lead kept only the summaries.
   A FAST-lane review is a single Sonnet subagent that posts its `VERDICT` line.
9. **Tenant switches ship as code defaults, not prod writes.** Turning a per-tenant setting on for everyone
   is a small PR (absent = on, `"false"` = off). No live-tenant DB writes, and any business can opt out.
10. **Read the code before estimating.** Every effort figure in an owner box cites the `path:line` that was read.
    A relayed "days of product work" was wrong once (the path already existed behind one guard).

## Safety

11. **Nothing with uncommitted work is deleted** (owner 12-05). Save a patch to
    `local-assets/salvage-<date>/` first, and let the builder who wrote it judge each hunk (on master,
    superseded, or unlanded) in `VERDICTS.md`.
12. **Infra self-checks first each session.** Check `~/.routeflow/fleet/jobs/*.json` for `ok:false`, the
    scheduler heartbeat, and `/api/snapshot` on :4317. A stale `index.lock` froze the scheduler for 37 h, and
    a hand-started monitor hung; #5132 makes both heal themselves.
13. **The train's tree-install needs 20 GB free on C:.** Below that, builders merge master by hand. Docker's
    build cache frees space only inside `docker_data.vhdx`; Windows gets it back only after a diskpart
    compact with Docker stopped (the owner runs it as admin).

## Reuse first (owner 12-05, standing rule 26)

14. **Inventory before design.** Several 12-05 items were rebuilt or estimated in days when an engine already
    did most of the work (the delivered-line correction path existed behind one guard). Industry data shows the
    same pattern with AI agents. GitClear 2025 (211M changed lines, 2020-2024; vendor source): copy-pasted lines
    rose from 8.3% to 12.3% while moved (refactored) lines fell from 25% to under 10%. "Do Coding Agents Reuse
    Existing Code or Reinvent the Wheel?" (RepoReuse, arXiv 2609.35357): agents explore less of the repo as turns
    go on, and by turn 5, 50.8% of task chains duplicated logic. arXiv 2601.21276 (Python only): agent PRs carry
    1.87x the semantic redundancy of human PRs, and reviewers still rated them neutral or positive, so duplicates
    pass review unless someone is asked. Guard 2 (`scripts/ci/new-clones.mjs`, jscpd, the `new-clones` job in `pr-form.yml`) BLOCKS a new
    clone of existing code (owner 12-06) unless a commit trailer or PR body line says `Reuse-Waiver: <reason, 15+ chars>` (put it in the PR body: the lasting record; the runner log is thrown away); the reviewer brief asks the reinvention question. The fix that works is research, then plan, then
    implement, with the reuse rule written down and checked. For every new action item, bug, feature or change:
    - **Step 0, before any spec, panel, brief or estimate:** a `## What we already have` block. Sources:
      `graph.mjs radius/explain` on the domain symbols, the code-map INDEX row, a grep for the domain words, the
      architect-panel decision records and `LESSONS.md`. Each row gives the engine or helper, path:line, what it
      already covers, and the gap in lines. Add one row on how the industry solves it, with a named source.
    - **The plan says "extend X at path:line", not "build Y".** A new module, service or table carries a line
      saying why no existing one fits. The Design Gate's area sweep and replace-later check read this block.
    - **Re-read at each phase.** The builder re-runs the inventory before coding, because a planner's list goes
      stale (method 10).
    - **Readers check for reinvention, not only the diff.** For each new exported function or component, grep for
      an existing one doing the same job. A duplicate of an existing engine is a FAIL that names the engine.
    - **Guards to build** (ops items; the next lead files them): `check-gate.mjs` refuses a spec with no
      `What we already have` block or a block without path:line; a duplicate-block check on new code in CI.

- **Never brief from an issue title or a PR title; read the body, the last comments and the code at a pinned sha first** (#2474, #2647, #2075, #2665, #2693).

## Cost rules (owner 2026-12-06 cost)

Owner 12-06: "I don't want to see this kind of token wastage anymore, ever again." Measured over 11 h: lead 1,264 Opus turns (254M tokens), 28 Opus reads (132M), 5 Sonnet planners (~70M), 6 reviewed PRs blocked on the Mac BETA login. One place each; briefs and templates point here.

15. **Lead batching.** The lead takes no turn per CI result, hand-back or Mac ping. A Haiku dispatcher runs `scripts/fleet/lead-digest.mjs` every 30-60 min (lands in the sibling PR `feat/lead-digest-carry`) and posts eligible carries with `scripts/fleet/carry.mjs --post`. The lead wakes only for the ESCALATE block, owner questions and verdicts. At about 100k tokens of context the lead starts a fresh session from its handoff card.
16. **Reader packs.** Before an Opus read, a Haiku step builds the pack: the diff, the relevant ranges of touched files, the governing rules. The reader starts from the pack. After a master merge a re-read covers only `git diff <last passed head> <head> -- <PR files>`; an empty delta is a carry, never a read. Tier gates unchanged: money and screens 2 Opus reads, others 1, FAST lane 1 Sonnet.
17. **Gate-runnable first.** A lane does not start an item unless its landing gate (beta, DB sitting, CI) can run now. Otherwise the item waits on the board with the blocker named.
18. **Builder briefs carry pointers and a cap.** path:line pointers gathered once by a cheap agent, and a turn cap (default 60; at the cap the builder hands back with what is committed).
19. **Plans are read by section.** A lane reads its own section and its plan-N file, never the whole plan set.
20. **Spend check.** At each batch the lead reads get_usage. If weekly usage rises more than 5 points in a UTC day while fewer than 3 items landed that day, the lead stops starting new work and reports to the owner in the question box.
