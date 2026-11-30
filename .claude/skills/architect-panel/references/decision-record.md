# decision.md shape

```
# <subject> — panel decision <UTC stamp> @ <sha>  (tier: Full|Quick|Lens, type: <weights row>)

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
```
