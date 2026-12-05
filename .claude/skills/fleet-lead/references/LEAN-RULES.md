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
