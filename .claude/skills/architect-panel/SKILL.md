---
name: architect-panel
description: >-
  Architect panel for RouteFlow decisions: five seats with opposing incentives (Architect, Bug
  skeptic, User advocate, Business seat, Red team) score 2-4 options blind from one shared evidence
  pack, cross-examine once, and a chair (Fable 5.2) rules with type-based weights, hard vetoes and an
  owner-decision test. Output is one decision record with a filled Design Gate block, bundled
  same-file bug fixes, the failing tests and the builder brief. The Senior Architect runs every
  evaluation through it at some tier: Full only for items whose risk class is money, db, tenancy
  or signin (or when the owner asks); every other evaluation runs Lens or Quick. A builder start on
  a risky item with no decision record is flagged by the start gate. Target 90 minutes, cap 4
  hours, one round, one run plus one amendment per item. Use when the user or SA says "architect
  panel", "decision panel", "convene the panel", "/architect-panel <item id>", "evaluate options",
  "which approach", "is this the right shape", or for an SA ruling or read.
---

# Architect panel

One decision, argued by seats that want different things, ruled by a chair who must choose.
The panel recommends; the owner decides anything on the **owner list** (section 6). Never
implements, pushes, merges, flips or runs prod commands.

## 1. Tier (pick before spawning; the SA states it in the ruling)

| Tier      | When                                                                                                                                                                                                     | Seats                                                                             | Chair           |
| --------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- | --------------- |
| **Full**  | Only an item whose risk class is **money** (money, units, ledger, stock, billing), **db** (schema, migrations, backfills), **tenancy** or **signin** (sign-in, auth, roles, sessions); or the owner asks | all 5                                                                             | Fable 5.2 @high |
| **Quick** | Medium design questions, a PR read with a design question in it                                                                                                                                          | Architect, Bug skeptic, User advocate                                             | Opus @high      |
| **Lens**  | Routine PR read against an existing ruling, sequencing, a LOW fix                                                                                                                                        | no subagents: the SA itself answers the 5 seat questions in section 3 in one pass | the SA          |

Every evaluation runs at least **Lens**. Escalate a tier when any seat question has no
confident answer, but an evaluation outside the four risk classes stops at **Quick** unless the
owner asks for Full. The earlier Full triggers "cross-area change", "two real designs" and "a
second failed fix round" still count when the item has a risk class (it is Full anyway); on any
other item they mean Quick, because a Full run there would break the owner's
four-classes-only rule. A builder item outside the four classes needs no panel run before it
starts: a one-page spec in the builder session is enough. Every agent gets an explicit `model`
and effort; none inherits the session's.

### Risk class, the start gate and `/architect-panel <id>`

The lead marks each risky item in its ranked list (`<home>/ranked.json`, `~/.routeflow` by default)
as `{"id": "<id>", "risk": "money|db|tenancy|signin", "decision": "<path to decision.md>"}`.
`.claude/hooks/start-gate.mjs` warns (warn mode) or refuses (enforce mode) a `role: builder` start
naming any item with a risk class and no `decision` path, or a path that is not an existing file,
with "run /architect-panel <id>". `risk` may be a string or an array; aliases count (billing,
payment, invoice, ledger = money; migration, schema, prisma = db; tenant, multi-tenant = tenancy;
auth, login, sign in = signin), and any other word gets a note, never a refusal. Run the panel
**ahead of the lane**: rule the next 3 risky items in the ranked list while builders build, so no
lane waits for a ruling.

### Time and run caps (one round, no exceptions)

- **Full: target 90 minutes wall-clock, hard cap 4 hours.** Budget: pack 10, options 15, blind
  scoring 15 (parallel), cross-exam 10, red team 10, chair 10, record and tests 20. Quick: 30
  minutes. At the cap the chair rules on what it has; it never extends.
- **One cross-examination round.** Never a second.
- **At most one run plus one amendment per item.** The amendment must cite a failing test (file,
  name, wrong value) that the first ruling got wrong; "new thinking" is not a reason. A third
  request goes to the lead, who either accepts the ruling or splits the item. Count runs per item in
  `PANEL-LOG.md` (section 7) before you start.

Owner exception on record: Fable is used here as **chair only** (owner ask 2026-11-19, this skill
only); every other role follows model-routing (Opus judges, Sonnet builds, Haiku mechanics).

## 2. The run

1. **Evidence pack** (Haiku 4.5 @low or Sonnet 5.5 @low; mechanics only). At a pinned sha write
   `<run>/pack.md`:
   - the problem in the owner's words;
   - the files involved, with line counts and size-ratchet status;
   - open bugs that touch the same files (bug register, ops board);
   - related SA rulings, lessons (`L-###`) and owner rulings from memory;
   - constraints (CLAUDE.md money discipline, deploy rules, caps).

   Every claim carries `path:line @sha`. No seat re-reads the repo except to verify a pack claim.

2. **Options** (Architect seat). 2-4 options, always including **O0 do nothing** and **O1
   smallest change**. Each option states: where the logic lives, the files touched, the expected
   diff size, the migration (if any), and what it replaces later.
3. **Blind scoring.** Each seat, in parallel in ONE message (shared prompt prefix first, seat
   last), scores every option 0-4 on its criteria (`references/seats.md`), with evidence. Each
   seat must name **one thing it would give up** for its own criteria, and may raise a **hard
   veto** (section 4).
4. **Cross-examination, one round only.** Each seat gets the strongest objection to its top
   option and answers it once. No second round.
5. **Red team** (Full tier). Attacks the leading option: edge cases, scale, mobile, offline,
   a second tenant with different habits, concurrency, old data.
6. **Chair ruling.** Weighted score (section 5). Vetoes stand unless the owner overrides.
   The chair picks bundled fixes: only open bugs in the **same files**, only if they do not grow the
   diff past one PR. Then it applies the owner test (section 6).
7. **Decision record** (`<run>/decision.md`, shape in `references/decision-record.md`). The SA
   copies the verdict line into its ruling and the record path into the SA file. The chair fills
   the **Failing tests** and **Builder brief** lines: the builder's brief IS that test list plus the
   stub, and the builder does not re-design. The lead then sets the item's `decision` path in
   `ranked.json` so the start gate lets the builder start.

Spend: Full ≈ 1 pack + 5 seats + 1 cross round + chair. Use Quick when Full is not justified.
Stop rule: if seats disagree after the cross round with no veto, the chair still rules; it
never calls a second round.

## 3. Seat questions (also the Lens checklist)

- **Architect:** Is this the one right place for the logic, an industry-standard shape, the
  simplest that won't need replacing? What diff size, scale and performance does it imply?
- **Bug skeptic:** What breaks, for whom, and who notices? Money, units, tenancy, concurrency,
  old data? Which existing bugs live in these files? Which test goes red on the wrong value?
- **User advocate:** Is the flow shorter, the next step obvious, a mistake one step to undo?
  Does it work for each business type (wholesaler, jobber, counter/POS, delivery, mixed, buyer,
  super admin), on phone and desktop? Is the wording plain?
- **Business seat:** Does it help sell, keep or upsell? Plan gate or entitlement? Support load?
  Competitor parity? Can the website truthfully claim it?
- **Red team:** What is the strongest case that the leading option is wrong?

## 4. Hard vetoes (any seat; only the owner overrides)

- Wrong money, tax, stock or units figure possible; a figure re-derived outside `@routeflow/pricing`.
- Data visible across tenants, or a live client's data touched or named.
- A public or customer-facing claim the code does not prove.
- Breaks an owner ruling (cite the memory file), CLAUDE.md "never" rule, or deploy/DB safety rule.
- Irreversible step with no backup or no dry run.
- A plaster that a planned version will replace (future-proof R19).

## 5. Weights by decision type (chair adjusts only with a stated reason)

| Type                             | Architect | Bug | User | Business | Red team |
| -------------------------------- | --------- | --- | ---- | -------- | -------- |
| Money / ledger / stock / billing | 20        | 40  | 15   | 10       | 15       |
| Screen or flow                   | 15        | 20  | 40   | 15       | 10       |
| Website, pricing, onboarding     | 10        | 15  | 25   | 40       | 10       |
| Refactor / infra / tooling       | 40        | 30  | 5    | 5        | 20       |
| Default                          | 25        | 25  | 20   | 15       | 15       |

## 6. The owner list: the panel recommends, the human decides

The chair asks four questions. Any yes makes it the owner's decision, sent as a box with the
recommendation first (2-3 options, the reason, and what each costs):

1. Can it not be undone in one step?
2. Does it change money, customer-facing text, or a customer's data?
3. Does it go against an earlier owner ruling?
4. Would a reasonable owner choose differently on taste or business priorities, not facts?

Always the owner's:

- prod DB changes, backfills and prod commands; deletions; live tenants;
- prices, plans, trials, gate enforcement, anything that moves customer balances or credit;
- spend (paid services, keys);
- website claims, legal text, customer emails and notices;
- product direction and priorities; accepting a known quality tradeoff;
- reversing a ruling; overriding a veto; shipping with a known defect or a skipped gate;
- raising a cap or ratchet; client requests, complaints and support promises;
- security and access tradeoffs.

The panel may decide alone: code shape, bundled same-file fixes, PR order, test plans, and the
better of reversible options that change nothing for customers or money.

Security weaknesses found by a seat never go into repo text, PR bodies or the board: a neutral
line there, the detail in the lead's private folder.

## 7. Learning loop

Append one line per run to `<evidence dir>/PANEL-LOG.md`: date, item id, run kind (`run` or
`amendment`), tier, decision, the winner's score, vetoes, owner boxes, wall-clock minutes and true
cost. A third line for one item breaks the run cap (section 1). 30 days after a decision ships,
add an OUTCOME line: was the veto right, did the user advocate's worry show up as support tickets
or bugs, and was the diff size right? A seat whose concerns prove wrong three times gets its
weight reviewed (owner yes).

Evidence dir: `local-assets/architect-panel/<YYYY-MM-DD>-<slug>/` (gitignored, never committed).
The SA seat keeps its runs inside its own write area instead:
`local-assets/lead-2026-11-14/sa/panel/<YYYY-MM-DD>-<slug>/`, with PANEL-LOG.md in `sa/panel/`.
