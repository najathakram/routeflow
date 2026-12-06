# Standing rules (owner rulings that apply to every session)

Loaded by an `@` import in the repo `CLAUDE.md`, so every machine (PC, Mac mini, laptop) gets the same rules by `git pull`.
Auto memory is machine-local and drifts; it keeps only per-machine notes and dated, short-lived rulings.
Keep this file under 6 KB. One rule per line. A new ruling edits its line; it does not add a second one.
No client names, no tenant slugs, no secrets. Rulings tied to one bug or one feature belong in the specs, not here.

## How we work with the owner

1. **Owner away.** Once the owner says they stepped out, they stay out until they send a new chat message (a short message does not mean "back"). Never open a question box and never wait. Write each question, recommendation first, to the owner brief (`local-assets/handoff-<date>/OWNER-QUESTIONS.md`), take the reversible recommended option where the panel or SA can settle it, log it, and keep landing, routing and building. Ask the queued questions in one batch after the owner's next message. (Owner 12-03, restated 12-04.)
2. **Owner present.** The lead opens the question box. Decisions go in it with options and a recommendation, never in prose, and never park work saying "waiting for you". Land every gate-ready PR and send lane orders before a box. Use a box only when nothing else is waiting.
3. **Chat stays quiet.** No per-hook, per-event or per-batch status to the owner or the lead. Send decisions, boxes, failures, answers, verdict lines and PR-ready lines only. Times in lane messages come from `date -u` run right before sending.
4. **Lane problems.** The lead answers them, then the SA. They are never escalated to the owner.
5. **SA decisions** go through `/architect-panel`; the owner gets only what the panel cannot settle.
6. **Speed.** A PR is built and open in 1 to 2 hours, not days. Infrastructure setup is 2 to 3 hours wall-clock, with built-ins and parallel lanes. Every routine needs an enforcer or a visible freshness number.

## Usage and models

7. **Usage thresholds.** Write the handoff, the next-lead prompts and a lane card per lane (tree, branch, local and remote sha, next commands) by 97% or 99% weekly usage (owner 12-05). Below that never throttle, idle or shed work for usage. When usage runs out the owner switches account.
8. **Cheaper by efficiency, never by cuts** (owner 12-05): keep the fleet and the quality. Cost is calls times context: fresh session per task, subagents for wide reads, Sonnet for waiting and mechanical work, builders at medium effort, unused connectors off.
9. **Models.** Opus, or Sonnet under Opus review, implements. Fable only plans and chairs the panel. Every builder brief names its model.

## Shipping

10. **Tests.** Locally run only the tests that prove or disprove the change, plus check-types (and DB specs for money); full suites run on GitHub CI. A reader trusts the builder's logged run and CI and never repeats them.
11. **Merge trains.** The lead forms a train whenever that is faster. Three cleared PRs make a train. Open no new PR above 10 open.
12. **No lost work.** Land unmerged trees and unpushed branches as PRs unless superseded or off-plan; cleanup removes only what is on master.
13. **Every fix is beta-tested** by persona agents before release; the daily update gets its own beta pass (owner 12-04). Betas run on Haiku or Sonnet, never Opus (owner 12-05).
14. **A guard-hook block, a classifier refusal or a permission refusal is a stop.** Never reach the same change by another command. Commit trailers sit in one final paragraph with no blank line between them.
15. **GitHub spend.** Never suggest or ask about paying for GitHub. If private CI is blocked, open a public window with the watchdog, then flip private. Do this only within an owner window; the machine that owns the window flips.

## Public text and customers

16. **No hand-sent payment links.** Never ask the owner to send a payment link; every pay or add-card prompt comes from RouteFlow itself.
17. **Website and public text** claim only what the code and UI really do. On data retention, Terms and Privacy, public places get a neutral line and a pointer; the analysis stays in rf-specs.
18. **Client data** is never a test target or an example (see the test-tenant policy in `CLAUDE.md`).

## Machines

19. **PC load.** At most 3 verifies plus one API type check at a time (4 at once starved the machine); use the laptop for more verify lanes. Never hang a machine.
20. **Never junction or borrow another tree's `node_modules`**; each tree installs its own.
21. **A pre-push that printed no hook output did not run.** Check the push log. Killing a queued verify can let a push through with a false marker.

## Product

22. **Mobile app paused, not deleted.** No `apps/mobile` work of any kind (plan, build, BETA, review gate, "mobile mirror" follow-up) until the owner asks for it. Phones load the web app; a phone check means the web app at 390 px. A future app will be rebuilt in the web app's style, not on the current Expo structure, so leftover `apps/mobile` code or pins are no reason to do mobile work. If a shared change turns an `apps/mobile` type check or test red in CI, the builder makes the smallest fix that keeps CI green, with no new mobile behaviour; that is not mobile work. (Owner 12-05, said several times.)

## Review and landing (owner 12-05)

23. **Review tiers.** Money or screen changes get two Opus reads; everything else one. FAST lane (40 changed lines or fewer, no risky path, no screen) gets one Sonnet read. A new head re-pins only verdicts whose files it touches; the reader checks the delta first.
24. **PR age.** No PR stays open past 24 h: land it, name a finisher who lands it that day, or close it (branch kept).
25. **DB slot.** Daily at 13:00Z, 15 to 30 minutes with the owner: one ready schema PR per sitting, merged within the hour, an owner yes for every `railway` call.
26. **Reuse first.** Before any spec, ruling, brief or estimate, list what already exists (path:line) and how the industry solves it, then extend it; new code says why nothing fits (owner 12-05).
