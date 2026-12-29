# Ops monitor

A live, local board of every RouteFlow bug, feature, spec, release, work item and sub-item, with
a map of the product areas and what is being done in each. Owner decision
`D-2026-10-19-live-ops-monitor` (routeflow-specs). Code lives here; **all data lives in the
private routeflow-specs repo**.

Why it will not drift like the four boards before it: nothing in it is a snapshot someone has to
remember to refresh.

| Fact                                                         | Where it comes from                                             | Who types it                 |
| ------------------------------------------------------------ | --------------------------------------------------------------- | ---------------------------- |
| PRs, branches, CI checks, merges, repo visibility            | GitHub (`gh api graphql`, `git for-each-ref`) every 60-120 s    | nobody                       |
| Deploys                                                      | `railway status --json` (read-only), when the CLI is present    | nobody                       |
| Bugs                                                         | the registry `.claude/campaign/bugs/B*.md` on `origin/master`   | nobody (the registry script) |
| Product areas                                                | the file tree of `origin/master`                                | nobody                       |
| Items, claims, status, blocks, rulings, owner answers, notes | events in routeflow-specs `events/<machine>/<YYYY-MM-DD>.jsonl` | a lane, once, with `rf`      |
| Pushes and PR actions                                        | events written by the post-push hook                            | nobody                       |

The reconciler compares the two halves and raises **drift alarms** within a minute: an item still
"building" whose PR merged, a PR or branch with no item, two lanes on one card, a lane silent for
30+ min while holding a card, an item past its ETA, a stale source, a bad event line. Every panel
shows how fresh its sources are.

## Run

```bash
npm run ops:monitor            # http://127.0.0.1:4317 (localhost only)
npm run ops:monitor -- --lan   # also on the LAN (read-only; the page shows private work titles)
npm run ops:monitor -- --views # also write the generated views (WORK-REGISTER.md, board JSON) to git
node tools/ops-monitor/server.mjs --once   # one collection pass, one-line summary, exit
npm run ops:test               # node tools/ops-monitor/test/run-all.mjs
```

Views are off by default (never in cloud). Exactly one machine, the PC monitor, runs with
`--views` as the single writer; every other monitor stays read-only. `rf views` stays manual.

The `--views` monitor also runs the register sync (register rows → events): first pass after 60 s,
then every 5 min. It waits up to 45 s for the specs lock (the collector holds it for each 30-second
pull), and logs every pass that appends nothing, with the reason (busy, pull failed, generated mode,
0 changes), once per change (a busy streak logs at its first pass, then every 6th). When a dry
register sync (read-only, so the cloud runs it too) still finds changes to append and the register's
last commit is more than 15 min old, every monitor raises the `items-stale` alarm and shows a banner:
"Work items are behind the register: N changes from … ago have not reached the board".

The monitor is an always-on process on the PC (owner approved). It needs `git`, `gh`
(authenticated) and, optionally, `railway` (linked in the tree it runs from). The fleet scheduler's
`ops-writer` job (`bin/ops-writer.mjs`, every 5 min, from the scheduler checkout that
runner-refresh fast-forwards to origin/master) keeps the one `--views` writer up on current code:

- It starts the writer when `/api/health` does not answer.
- It restarts a writer it started when `tools/ops-monitor` changed, or when that writer stopped
  answering or its snapshot is more than 4x the limit old.
- It never kills a process it did not start. The pid and sha live in `<opsHome>/writer-pid.json`
  and the output goes to `<opsHome>/writer.log`.

`ops-health` is RED when the snapshot is older than 3 min or any source is down, not only when the
monitor does not answer.

The `ops-selfcheck` job (`bin/ops-selfcheck.mjs`, every 15 min, PC only) compares what the board
shows with ground truth:

- master sha from `git ls-remote`;
- open PRs and their head shas, and repo visibility, from `gh`;
- the live push queue from `heavy-slot status`;
- free disk from statfs;
- this machine's session status files.

A difference must still be there in a second pass 90 s later before it counts. Drift makes the job
RED, which turns its Freshness row stale and raises the `freshness-stale` alarm on the board. The
list goes to `<opsHome>/selfcheck.json`.

## The CLI

`rf` typed in any checkout runs the program in the current ops tree (the one the hooks use);
`RF_OPS_TREE=local` keeps the checkout's own. A read never waits for a writer. A write waits up to
100 s for the lock, says so every 15 s, and if it gives up says that nothing was saved.
`rf doctor` warns when the running copy is behind origin/master.

`node tools/ops-monitor/bin/rf.mjs <command>` (alias it as `rf`). See [LANE-HOWTO.md](LANE-HOWTO.md)
for the lane version; `rf --help` for every flag.

| Command                                                                                               | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `rf next [--lane L] [--role R] [--claim]`                                                             | top unblocked, unclaimed item for the lane (assigned to it, or unassigned in its areas), by priority → train → ETA → id; `--role R` (builder, tester or reviewer) keeps that role's items (an item with no `role` is builder work; a member gets their own role by default)                                                                                                                                                                                                                                |
| `rf claim <id> [--branch B] [--steal]` / `rf release <id>`                                            | one owner per card; a claim held by another lane is refused unless `--steal`                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rf status <id> <status>`                                                                             | draft · idea · planned · spec · building · review · ready · shipping · live · verified · parked · dropped                                                                                                                                                                                                                                                                                                                                                                                                  |
| `rf block <id> --by X [--unblocker L]` / `rf unblock <id>`                                            | blocked flag                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `rf item new …` / `rf item edit <id> …` / `rf item show <id>`                                         | items with parent/children, train, area, type                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `rf item new/edit … --blocked-by ID,ID`                                                               | items that must land first: `rf next` holds the item, and once every blocker is live, verified or dropped with no claimant, `rf sync` prints `FREE TO START` and the monitor raises `blocker-cleared`; `--blocked-by -` clears it                                                                                                                                                                                                                                                                          |
| `rf event link <id> --pr N`                                                                           | prints the item's title; refuses an unknown item, or a PR whose title shares no word with the item's, unless `--force`. A PR title `gh` cannot read warns and links.                                                                                                                                                                                                                                                                                                                                       |
| `rf event <kind> …`                                                                                   | any event kind: ruling, owner-decision, note, link, push, pr, …                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `rf comment <id> "<text>" [--to L,M] [--reply-to <eventId>]`                                          | talk on the item: `--to` mentions lanes or members (unknown names refused), `--reply-to` answers a comment on the same item. The board is the only channel between sessions on other computers and accounts                                                                                                                                                                                                                                                                                                |
| `rf inbox [--all] [--keep] [--json]`                                                                  | comments for you (a mention, a reply to yours, or a comment on an item your lane claimed), then marks them read; `rf brief` and the prompt hook print "N new comments for you" with the text; `rf item show` prints the thread                                                                                                                                                                                                                                                                             |
| `rf inbox --wait [--timeout S] [--interval S]`                                                        | waits for something for you: pulls the specs repo every 45 s and exits 0 as soon as a comment or assignment for you is unread (printed, then marked read), or 3 after `--timeout` (default 1800 s). An idle agent runs it as one background command, so the exit wakes it: that is how sessions on other Claude accounts hear each other                                                                                                                                                                   |
| `rf assign <id> --to <member> [--note N]`                                                             | hands the item to one team member: it tops their `rf next` (whatever its lane or role), nobody else is handed it, and it lands in their inbox, brief and prompt hook. `--to -` clears it. A lane takes work through `rf item edit <id> --lane`                                                                                                                                                                                                                                                             |
| `rf lane retire <lane> --note T` / `rf lane unretire <lane>`                                          | (lead) takes a lane off the board: it leaves the lane-silent alarm and the lanes list, and its events and items keep their history. Refused while the lane still holds a claim (release it first) and on a lane the events never saw. A claim on a retired lane is refused until `rf lane unretire`. Append-only events (`lane.retire`, `lane.unretire`)                                                                                                                                                   |
| `rf anomaly ls [--all]` / `rf anomaly ack <eventId> --note T`                                         | (lead) lists the event anomalies by the event they were raised on (`--all` adds the acknowledged ones), and acknowledges one: that anomaly stops alarming, and a NEW anomaly of the same kind still alarms. The anomaly alarm names the command. Claim conflicts are not acked: they clear when the loser releases. Append-only (`anomaly.ack`); notes are scrubbed like comments                                                                                                                          |
| `rf triage` / `rf triage promote <id> --location L --severity S` / `rf triage reject <id> --reason R` | tester intake: a member with role tester files `rf item new --type bug --steps … --screen … --evidence <https link>` and it is always a `draft` ("Waiting for triage", never handed out by `rf next`). `rf triage` lists the drafts; promote (lead, coordinator only) masks client names, runs `scripts/campaign/bugs.mjs file`, closes the draft as dropped + tag `promoted` with the new B-id in `related`, and comments to the reporter; reject closes it with the reason. The board has a Triage panel |
| `rf ls [filters] [--json]`                                                                            | list items                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `rf backfill [--dry]`                                                                                 | one-time import of the register, PLAN trains, owner queue and the board state                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `rf views [--dry]`                                                                                    | regenerate WORK-REGISTER.md, the DASHBOARD marker sections and `local-assets/board/out/*.json`                                                                                                                                                                                                                                                                                                                                                                                                             |
| `rf auto-status [--apply] [--no-push]`                                                                | one auto-status pass outside the server: polls GitHub + Railway once, prints the status moves (linked PRs merged → shipping, one that says "Closes" in the latest deploy → live, open → review); `--apply` pulls under the specs lock and writes them. For the lead's hourly cycle when no local monitor runs                                                                                                                                                                                              |
| `rf whoami [--machine M] [--lane L] [--member <id>]` / `rf doctor`                                    | identity and health. `--member` (a team member on their own computer) records the member in the ops home: their id becomes the name every event is written under (`RF_ACTOR` still wins), their first lane the default lane, and claims show their display name; `--member -` clears it. `RF_MEMBER` overrides the file                                                                                                                                                                                    |

Auto-status links first (W-3585): an open PR that names an item in its title or branch, or on a body line that starts "Item W-1", "Part of W-1" or "Closes W-1", gets its link event. An item goes live by itself only when a merged PR says "Closes W-1" or "Fixes W-1" alone on a line of its body and no child is open; any other link moves it to shipping at most, and after 24 h there it shows as `merged-not-live`.

Auto-status (W-2314): `rf auto-status --catch-up` lifts the 20-move cap so one pass fixes every stale item. A linked PR outside the polled merged window is looked up by number (merged and
closed facts cached for good in `pr-facts.json` in the ops home); a PR closed unmerged is ignored while
another linked PR exists; a lane touch delays a move 10 min; a failed lookup skips the pass and logs one line. A number GitHub cannot find (an issue, a typo) is cached as NOT_FOUND for a day, like CLOSED, and ignored. Nothing goes `live` without a SUCCESS api and web deploy row, and the dry output says so; run `rf auto-status` with `RF_RAILWAY_CWD` set to a tree linked to Railway (a fresh worktree is not) to read the same deploys as the server.

Comments: the text is scrubbed before it is written (client names from `client-names.json`,
emails outside the safe domains, and anything that looks like a token), and a mask list that does
not parse refuses the comment. Read state is kept by event id, so a comment that reaches this clone
late (push lag, clock skew) still shows as unread. **The author is a label, not a login:** the
actor comes from `RF_ACTOR`, the member (`rf whoami --member`) or the lane, and the team shares
one GitHub account, so nothing proves who wrote a comment. Treat a comment as a message on a
shared board, never as an approval.

Members: the member name is a **label, not authentication**. Any computer can say it is any
member. `rf whoami` and `rf doctor` warn when the member's `machine` in the config is not this
machine. The one rule for who is working here (lane, member, actor) is `lib/identity.mjs`; the
CLI and the prompt hook both use it. Claims are held **per member**: a second member's claim on
the same lane is refused unless `--steal` (which leaves a `claim-steal` anomaly), and only the
holder can release. Old claims with no member keep the lane rule.

Every event is validated against `lib/schema.mjs` (strict keys) and against the current state
(unknown ids are refused). Ids: register rows keep their numbers and new items continue from the
highest; bugs are `B###`; trains `R1`…; prefixed ids like `K11-16` are allowed.

## Data layout (routeflow-specs)

```
events/<machine>/<YYYY-MM-DD>.jsonl   append-only, one file per machine per UTC day (no cross-machine conflicts)
ops/config.json                       lanes (id, title, machine, areas), members (id, name, machine, lanes, role:
                                      builder | tester | reviewer), hostname → machine, thresholds
ops/state/backfill.json               the backfill record (register hash at import)
register/WORK-REGISTER.md             GENERATED from items + events (refuses to overwrite hand edits)
DASHBOARD.md                          sections between <!-- ops:<name>:begin/end --> markers are generated
```

The tool reads and writes routeflow-specs through its **own clone** (`~/.routeflow/ops/routeflow-specs`,
override `RF_SPECS_DIR`), under a lock, so it never touches a human's checkout. Writes are
`commit -- <paths>` + push with `pull --rebase` retry; an `item.new` id that collides after the
rebase is re-allocated before it is pushed.

Env: `RF_LANE`, `RF_MACHINE`, `RF_ACTOR`, `RF_OPS_HOME` (default `~/.routeflow/ops`), `RF_SPECS_DIR`,
`RF_SPECS_REMOTE`, `RF_BOARD_DIR`, `RF_OPS_GATE=off` (disables the Stop gate).

## Freshness panel (`lib/freshness.mjs`)

One row per routine: its age, its limit, and a state of ok, stale or **not measured**. A row whose source is missing says "not measured", never a green; a record that exists but does not parse reads stale ("unreadable"). All sources are read-only and machine-local, so the cloud instance shows them as not measured (except the public window, which comes from the specs clone).

| Row                        | Source                                                                                    | Limit                                |
| -------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------ |
| Push-check queue           | `~/.routeflow/heavy-slot/queue/<ms>-<pid>-<rand>.json` (count, oldest wait from the name) | 30 min                               |
| Scheduler heartbeat        | `~/.routeflow/fleet/scheduler-heartbeat.json`                                             | 10 min                               |
| Merge desk, last run       | `~/.routeflow/fleet/merge-desk.json`                                                      | 30 min                               |
| Owner ask, last record     | `~/.routeflow/fleet/owner-ask.json`                                                       | 24 h                                 |
| Code map refresh           | `fleet/code-map.json`, else `.claude/code-map/_meta.json` `generatedAt`                   | 24 h                                 |
| Graph refresh              | `fleet/graph.json`, else `graphify-out/BUILT_AT` mtime                                    | 24 h                                 |
| Free disk (this machine)   | `fs.statfsSync(home)`                                                                     | under 10 GB is stale                 |
| Free disk (other machines) | `fleet/disk-<machine>.json` `{ machine, freeGb, at }`                                     | under 10 GB, or older than 30 min    |
| Public-window deadline     | specs `ops/visibility-window.json` `{ openedAt, deadline }` + repo visibility             | stale past the deadline while PUBLIC |

A fleet record is one JSON object. Its time is the first of `at`, `ts`, `updatedAt`, `endedAt`, `generatedAt`. Only a record with none of those keys falls back to the file's mtime. A key that is present but null means **never ran** and reads stale (the launcher writes `at: null` when it has never had a good run). `ok: false`, `overall: "RED"` or an `error` field reads stale too, citing `reason`, `failedAt` or the error.

**Jobs:** one row per `~/.routeflow/fleet/jobs/<id>.json` (`{ id, finishedAt, ok, exitCode, tail }`). It is stale on `ok: false`, or when older than twice the job's `everyMinutes` in `scripts/fleet/jobs.json`. A job listed there for this platform with no record yet reads not measured. A job with no `everyMinutes` (missing from `jobs.json`) has no limit, so a good run reads not measured, never ok; a failed one is still stale. A `finishedAt` in the future reads not measured.

**Public window:** past the deadline, only an explicit PRIVATE reads closed. PUBLIC, or a visibility the GitHub source could not read, reads stale.

Every stale row also adds a `freshness-stale` warn alarm to the snapshot. This machine's disk row is named as `scripts/fleet/probe.mjs` names its disk file (`scripts/fleet/config.json` `machine.hosts[hostname]`, else `machine.default`, else `pc`), so that file is not shown twice. `RF_HEAVY_SLOT_DIR` and `RF_FLEET_DIR` override the two folders.

## Hooks (`.claude/settings.json`)

Every ops hook is registered as `node .claude/hooks/ops-run.mjs .claude/hooks/ops-<name>.mjs`. The
trampoline runs the hook from the ops tree, the scheduler checkout named in
`~/.routeflow/fleet/scheduler-heartbeat.json` (`checkout`), which the fleet's runner-refresh job
fast-forwards to origin/master every 5 minutes. A session in a stale tree still feeds the board
with current code. `RF_OPS_TREE=local` runs the session tree's own copy, for testing a hook change
live. A copy that will not import falls back to the local one. The same tree serves the CLI:
`node <checkout>/tools/ops-monitor/bin/rf.mjs`.

The ops tree must be clean master. Its `git status --porcelain` must be empty, and its HEAD must be on
origin/master. The scheduler does not publish a checkout that fails this check
(`checkoutRefused` says why). ops-run refuses a tree that fails it, and also a heartbeat older than
30 minutes. A refused run uses the session's own copy, prints one `ops-run:` line on stderr, and
writes `~/.routeflow/fleet/ops-run-alert.txt`, which turns ops-health RED. The next good run
removes the file.

- `.claude/hooks/ops-post-push.mjs` (PostToolUse, Bash and PowerShell): a successful `git push` to
  najathakram/routeflow or a `gh pr create|ready|merge|close` records its own event (detached; never
  slows or fails the tool call).
- `.claude/hooks/ops-stop.mjs` (Stop): refuses to end a turn after a push or PR whose event is
  missing or whose branch is not linked to an item, or after a merge with no status event; prints
  the exact `rf` command. Fails open on its own errors, when the ops clone is missing (CI, cloud),
  and after three identical blocks.

## Layout

```
bin/rf.mjs            CLI
lib/schema.mjs        event + item schema (strict)       lib/config.mjs   paths, identity, lanes
lib/ids.mjs           ids, ETA parsing                    lib/areas.mjs    file → area → domain
lib/fold.mjs          events → state                      lib/next.mjs     rf next ranking
lib/store.mjs         clone, lock, read/append/push       lib/collector.mjs  GitHub, git, registry, Railway
lib/reconcile.mjs     drift alarms                        lib/snapshot.mjs   the one object the page renders
lib/backfill.mjs      one-time import                     lib/views.mjs      generated markdown + board JSON
lib/turn-actions.mjs  hook bookkeeping                    server.mjs + public/  the page (http + SSE, vanilla JS)
```

Zero dependencies (Node built-ins only). Security-sensitive registry bugs are masked to "Security
hardening item (details machine-local)" everywhere. No client names belong in this directory.

## Client names never leave the machine

The names and slugs of live tenants must not appear in any git repo, the page, the brief, the
generated views or `last-snapshot.json`. They are listed in `<opsHome>/client-names.json` (a JSON
array of strings, or `{ "names": [...] }`; machine-local, outside both repos, filled in by the
lead). Online the same array comes from the `CLIENT_NAMES_JSON` secret variable, and the cloud
service refuses to start (exit 1) when the list is empty. `lib/mask.mjs` replaces each name
(case-insensitive, whole word, longest first) with "a live business": the server masks every
snapshot string before it is broadcast, served or saved (reloading the file when it changes,
checked at most every 60 s), and `rf brief`, the session hook and the views writer use the same
list. The specs `ops/config.json` no longer takes a `clientNames` list.

A file that exists but does not parse (or holds no list) is an error, never an empty list: the cloud
service, `--lan` and `--views` (which writes to git) refuse to start (exit 1, the message names
`client-names.json`, never its contents); plain localhost starts and warns once; the brief hook and
`rf brief` print only "ops brief disabled: client-names.json unreadable". A file that breaks after a
good load keeps the last good list. Names are masked from the collector inputs _before_ the
snapshot is built (and again after), and each text is masked before it is cut or clipped, so a
name is never left as a fragment; incident ids are date + index only (`INC-1015a`), never a file
slug.

- `.claude/hooks/ops-status.mjs` (Stop + SessionStart): writes `<opsHome>/status/<session>.json`
  (lane/title, worktree, branch, head, open PR, last assistant message first 300 chars; home dirs
  become `~`, token/key-like strings and env values are redacted, client names masked; atomic, fail
  open, 2 s budget, prunes files older than 7 days). On SessionStart it prints one line per other
  status file on the machine (the lane brief only with `RF_STATUS_BRIEF=1`). `rf status-sync` (the
  2-min timer in `--views` mode, waiting up to 45 s for the specs lock) pulls the clone, then turns
  THIS machine's changed files (< 24 h old) into `heartbeat` events in its own `events/<machine>/`
  file, in one lock hold; a failed pull appends nothing. A change of branch / PR / head / lane /
  title emits at once; message-only activity emits one keep-alive per session per 10 min; at most
  20 events per run. `rf brief --refresh` appends locally without pushing. Heartbeats feed lane activity (so `lane-silent` sees them) and never touch items; the
  snapshot's `machines` list (3 days) drives the "Machines and lanes" panel.
