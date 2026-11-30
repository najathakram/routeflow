---
description: Convene the architect panel on one ranked item — "/architect-panel <item id>". Full tier only for risk class money, db, tenancy or signin; writes decision.md with the failing tests and the builder brief.
argument-hint: <item id> [Full|Quick|Lens]
---

Load the `architect-panel` skill (`.claude/skills/architect-panel/SKILL.md`) and run it on item
`$ARGUMENTS`.

1. Look up the item in the lead's ranked list (`$RF_LOCAL_HOME/ranked.json`, default
   `~/.routeflow/ranked.json`). Its `risk` field (a string or an array; aliases as in the skill)
   picks the tier: money, db, tenancy or signin → **Full**. Anything else → Lens or Quick, never
   Full unless the owner asked for it. Say so, and stop unless a tier was given: a builder item
   with no risk class needs only a one-page spec.
2. Count this item's lines in `PANEL-LOG.md` first. One run plus one amendment per item; an
   amendment must cite a failing test the first ruling got wrong. A third request goes back to the
   lead.
3. Keep to the clock: target 90 minutes, cap 4 hours, one cross-examination round.
4. Write `decision.md` in the evidence dir with every line of
   `references/decision-record.md` filled, including **Failing tests** and **Builder brief**.
5. Print the decision path and remind the lead to set it as the item's `decision` in
   `ranked.json`, which clears the start gate for the builder.

Never implement, push, merge or run prod commands from this command.
