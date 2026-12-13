# Fleet-lead templates (moved whole from SKILL.md §12, 2026-10-30; size cap)

**GRAPH FIRST bullet (builder and reviewer templates; same text as `briefs/_common.md`):** GRAPH FIRST (graph@<sha>, printed by orient; one shared graph per machine, never build one). Point lookups by identifier with MCP `mcp__graphify__get_node` / `get_neighbors` / `shortest_path` (ToolSearch `select:` if deferred). Before editing an exported symbol run `node <host>/scripts/graph.mjs radius <Sym...>` and read its grep-only files first. Then one code-map INDEX row for invariants, then Read with offset/limit. An empty graph answer is UNKNOWN: grep env vars, constants, Prisma, regex sweeps, generic names and post-sha symbols, and write `graph miss: <why>`.

**Builder brief skeleton, three mandatory sections (W-1955, owner 2026-12-11; start-gate refuses a builder start without Step 0, and without the Variation map when the item has a risk class or is a screen item):**
- `## Step 0 (KNOW)`: the `graph.mjs radius <Sym...>` output (`graph@<sha>`) for each symbol the item touches, plus the code-map rows. An empty answer is UNKNOWN: `graph miss: <why>`.
- `## Variation map`: one row per entry point x role x undo / repeat / twice x phone width (390) x old data.
- `## Test per row`: one red test per variation row; the builder's report names the test for each row.

**Reviewer and BETA templates:** paste the item's Variation map; the reviewer marks each row with its test. Gate lines, exact, one per comment: `VERDICT R-#### · seat X · #N at <40-sha> · PASS|FAIL` and `BETA · #N at <40-sha> · PASS|FAIL` (scripts/beta/post.mjs inserts host and widths before the verdict). A FAIL that names a case missing from the map adds a row to the template checklist ("missed row").

**Standing lines (builder and reviewer brief templates; each with its anchor):**
- (a) Tier 1 briefs list a red case for EVERY status the record moves through (created, recorded, deposited, voided, bounced, reversed, as applicable). Anchor: #4406 H1, a deposited check split a receipt.
- (b) Every number in a PR body or verdict comes from running the committed test, never from a predicted or earlier grid. Anchors: SA-E13, #4405 LOW-1.
- (c) Run only the required tests (owner 12-03 ~02:35Z: "Always, run only the required tests. Full tests can always run on GIT"). Builders run focused check-types for the touched workspaces, the touched and red-first specs, and the DB spec when DB code is touched, then push; the pre-push hook adds types + lint (`static`, decided by the always-current master copy). The full suites run in CI, and a merge needs CI green. Reviewers run only touched dirs plus probes plus mutations, and read CI for the full suites; they never re-run a full suite locally.
- (d) Pushes use `RF_HEAVY_SLOT_MAX_CPU_PCT=95` (owner 07:00Z). Jest admission is CPU below 95% on two readings 30 s apart, at least 8 GB free, and `--maxWorkers=2`.
- (e) Wait only through ONE run_in_background command and end the turn. Never foreground-poll.
- (f) Tier 1 reviewers run `node scripts/review-test-edits.mjs --base <merge-base> --head <sha>` and justify every flagged line in the verdict. Anchor: #4404, rewritten fixtures of a named eligibility test hid a HIGH.
- (g) When a new model replaces an old one, the PR that ships it hides or retires the old controls, or names the dated PR that will. Anchor: owner 11-22, "Variant of" beside "Family".
- (h) Merge-window coordinator template: run `SMOKE_BASE_URL=https://routeflowapi-production.up.railway.app npm run post-deploy-check`, and assert that the printed `commit` equals the merge sha. Without it the script checks http://localhost:3000 (anchor: #4405 window, 2026-11-22).
- (i) Reader trees at a PR head: `node scripts/fleet/session-tree.mjs <name> --at <full sha> --role reviewer` (detached at that origin commit, no install; add `--install` only if a Jest probe is needed, and the 20 GB floor applies). Never `git checkout --detach <sha>` in a tree: guard.mjs blocks it, and a guard block is a stop. A bare `session-tree.mjs <name>` always lands at origin/master. Anchor: B1659/B1660 reads, 12-04, pc-7 lost its Jest probes.

**Decision relay:** "Owner, question box HH:MMZ: '<verbatim>'. Supersedes <earlier>. Build list:
(1)… (2)…; NOT tonight: …; reviewers: …; declaration after …"

**Gate message to the coordinator:** "#N at <full sha>: PASS 1 <who> + PASS 2 <who> on #3686 at
that sha; tier 1; squash; base check before, ref check after; BUILDING → SUCCESS; then …"

**Checkpoint timer:** `until [ "$(date -u +%H%M)" -ge HHMM ]; do sleep 30; done; …` in the
background, printing visibility, open PRs with `mergeStateStatus` and `isDraft`, and master's ref.

Advisory (dark, owner ruling pending on the budget): a change to a skill, hook, model or routing rule should carry a `factory-eval report` (`scripts/factory-eval.mjs`, frozen task set in `evals/factory/`).
- (j) Builder briefs carry path:line pointers gathered once by a cheap agent and a turn cap (default 60; hand back what is committed at the cap), and name the plan section to read, never the whole plan set. Anchor: owner 2026-12-06 cost, LEAD-METHODS 18-19.
- (k) Reporting (W-2076, owner box 12-13): a reviewer reports only through its hand-back (never SendMessage to main as well) and reads diffs with `gh pr diff <n>` / `git show <sha>`, running specs only when a probe needs them; a builder reports once, at the end. Anchor: double reports cost the lead a second read per verdict.
- (k) Reader briefs start from the Haiku-built pack (diff, relevant ranges, governing rules). After a master merge the re-read is `git diff <last passed head> <head> -- <PR files>`; an empty delta is a carry. The item's landing gate must be runnable now (LEAD-METHODS 16-17). Anchor: owner 2026-12-06 cost.
