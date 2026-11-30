# decision.md shape

The chair fills every line. The last two sections are the builder's brief: the lead opens the
builder start with the "Builder brief" section (its `role: builder` line must stay within the first
3 lines, where the start gate reads it), then the "Failing tests" list, and the builder does not
re-design.

```
# <subject> — panel decision <UTC stamp> @ <sha>  (tier: Full|Quick|Lens, type: <weights row>)

Item: <ranked id>. Risk class: money|db|tenancy|signin|none. Run: run|amendment (amendment cites
the failing test the first ruling got wrong). Wall clock: <minutes> (target 90, cap 240).

Verdict line (paste into the SA ruling): <option> — <one-sentence reason>. Owner boxes: <n>.

## Options and scores
| Option | Architect | Bug | User | Business | Red | Weighted |
(each cell = score; weights from the type row; vetoed options are marked VETO)

## Decision
- Chosen: <option>. The one place the logic lives: <path>. Files: <n>. Expected diff: <lines>.
- Rejected: <option>: <why>, for each.
- Bundled fixes (same files only): <bug ids> or none.
- Risks and the test that catches each (red-first).
- LATER rows (not in this PR): ...

## Design Gate
(the future-proof block, filled from the pack and the seats; it must pass check-gate)

## Owner boxes (only items that pass the owner test)
1. <question> — Recommended: <option>, because <reason>. Alternatives and their cost.

## Dissent
- <seat>: <what it still disagrees with and why>.

## Failing tests (file, name, wrong value)
- <spec path> :: "<test name>" — today returns <wrong value>, must return <right value>.
(one line per behaviour the chosen option changes; each goes red on master before the build)

## Builder brief
role: builder
Item <id>, decision <path to this file>. Make every test under "Failing tests" pass, in the files
named under "Decision", within the expected diff. Do not change the design; a blocker goes to the
lead, who decides whether it is worth the one amendment.
```
