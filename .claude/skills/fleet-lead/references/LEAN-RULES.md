# Lean review rules (owner, 2026-12-04 20:48Z: "Fix all of those problems")

Cuts the churn of re-pinning, re-reading and re-betaing a PR whose own patch did not move. They override any
older line in this skill or in `pre-merge-review` that says "any new sha re-pins" or "always re-read the delta".

1. **No master merge and no re-pin** when a PR shares NO file with what landed and merges clean. The staleness
   and overlap rule of `gated-merge.sh` decides.
2. **A merge-only delta is cleared by DELTA-CHECK.** Merge-only means a master merge, an empty remerge-diff, and
   the PR's own patch byte-identical. `merge-delta-check.sh` posts `DELTA-CHECK <PR> <old> -> <new> CLEAN`: no Opus
   re-read and no beta re-walk for it. Any hand resolution is NEEDS-READ: one delta read of the resolved hunks only.
   A hand-resolved merge on a tier-1 PR counts as a code delta, so NEEDS-READ means reading the resolved hunks (and
   rule 3's lane exception applies). On a first read there is no earlier verdict: "the delta" is the whole PR diff
   against its merge-base. (R-1712 NITs.)
3. **Readers run only the specs the delta touches**, plus the PR's own named specs, never the whole suite. CI is
   the full run. **Exception:** on a tier-1 money PR with a real code delta, the reader still runs the touched
   module's FULL DB lane at the gated sha (`fleet-lead/SKILL.md`, the "Tier-1 money reviews run the module's FULL DB
   lane" rule, which stands). A merge-only delta that DELTA-CHECK clears needs no lane run.
4. **One read per head.** Readers wait for the lead's sha message; a builder pushes once with every open finding
   folded in. No read of a head the lead has not sent.
5. **Landings are batched.** Everything gate-met lands back to back; PRs that must merge master do it once, after
   the batch.
6. **Overlapping PRs serialize.** A PR that must land after others is read once, after it carries them.
7. **Betas: one build per head.** A beta is deferred when a known merge will move the head.
8. **No PR sits.** Owner, 2026-12-05: "Stop PRs sitting for too long! We gotta move on fast". A PR open 24 h gets
   one outcome that same day: it lands; or it has a named finisher and a same-day landing slot; or it is closed with
   the reason in a comment and its branch kept. Reviews are routed when a PR opens, never batched. Only schema PRs
   that need prod-migrate are parked, and each goes to the owner-questions queue.
9. **Message the lead only on a step change.** A push (PR number plus full sha), a verdict or BETA posted, a block or
   a decision needed, or the queue done. No progress, ack or status messages; the lead replies only when your step
   changes. (Owner, 2026-12-05: "make your work more efficient and cheaper, without sacrificing quality".)
10. **Tests run once locally and once in CI.** Builders run the touched specs, plus the module DB lane for tier-1
    money. Readers read the diff and the CI result, and run a test only to prove a finding or where CI has no
    coverage. Never re-run a suite the builder and CI already ran.
11. **A delta re-pin reads only the changed hunks.** Run `merge-delta-check.sh` first; CLEAN means no read.
12. **Reports and messages are 5 lines or fewer.** Details go in the PR or the verdict comment.
13. **A clean master merge pushes without a second verify.** When the merge has no hand-resolved file, push with
    `SKIP_VERIFY=1 SKIP_VERIFY_REASON="clean master merge, no hand-resolved files; verified at <old sha>; CI re-runs
    full"`; CI re-runs the full suite. Any hand-resolved hunk takes the normal verify. The merge commit itself carries
    the trailer or the gate refuses it: `git merge origin/master -m "Merge master into <branch>" -m
    "Bookkeeping-Follow-Up: pending"`.
14. **While the repo is public, local runs are targeted and CI runs the full suite** (owner, 2026-12-05 07:48Z; confirmed and extended 09:31Z to a 72 h window that ends 2026-12-08 09:31Z, when the repo goes private). Run
    only the specs for the files you changed, plus `npm run check-types -w <touched workspace>` (and the spec tsc
    ratchet when you touched specs); tier-1 money changes also run their module DB lane. Push with
    `SKIP_VERIFY=1 SKIP_VERIFY_REASON="targeted: <specs> pass, check-types <ws> clean; full suite on CI (owner rule
    12-05 07:48Z)"`. The HEAD trailer rule stands and CI must be green before the train merges. Exception: while the
    repo is private and CI cannot run (from 2026-12-08 09:31Z), the full local verify applies. Owner words, 09:31Z: "Keep the repo public for the next 72 hrs, and run all the CI on GIT."

## Review tiers (owner, 2026-12-05)

Two reviews only for money logic and screens, one review for everything else. Tier 1 (money logic or any screen):
two independent Opus PASSes, real green CI, and a BETA for anything user-visible. Tier 2 (everything else): one PASS
and real green CI. The full text is `fleet-lead/SKILL.md` section 3.

## Tools

- `merge-delta-check.sh <PR> <old> <new> [--dry-run]`. Exit 0 CLEAN (posts the DELTA-CHECK comment), 1 NEEDS-READ
  (names the files to read), 2 usage error, 3 CLEAN but the comment failed. Run it before routing any re-read
  after a push. A clean merge that shifts the context around the PR's own lines gives NEEDS-READ on purpose:
  read only the named files.
- `gate-delta.jq` replaces `gate.jq` for the gate table. It carries verdicts and betas only through an unbroken
  DELTA-CHECK CLEAN chain to the head, and prints `dc=N` when it does. With no DELTA comments its output is
  identical to `gate.jq`.
- Only the lead desk runs `merge-delta-check.sh` without `--dry-run`: these comments cannot be authenticated, so a
  DELTA-CHECK line posted by anyone else is void.
- Until the tooling PR lands them under `scripts/fleet/`, the three scripts live PC-local in
  `local-assets/handoff-2026-11-30/`; a lane without that folder (the Mac) treats every delta as NEEDS-READ.
