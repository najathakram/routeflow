#!/usr/bin/env node
// bugs.mjs — the in-repo bug catalogue: intake, selection, and the fix carve-out.
//
// WHY THIS EXISTS
// The campaign already had two of the three things a bug tracker needs. The
// *state machine* lives in the register's `status/F##.jsonl` (one row per bug
// ID, guarded by campaign-check). The *board* lives in GitHub Issues, one card
// per batch, with lanes derived from live PR/CI state. What was missing was the
// *catalogue* — the description of what each bug actually IS. That lived only in
// `local-assets/docs/routeflow-bug-register.html`, which is gitignored and can
// only be republished by the owner, so no agent could file a bug or read one
// back. An automated pickup loop cannot be built on a source of truth that
// agents cannot write to; this file is that source of truth.
//
// It deliberately does NOT duplicate the state machine. A row here carries what
// a bug *is* (title, location, severity, symptom); `status/F##.jsonl` still owns
// what a bug *is doing* (queued/proven/done + its proof). `next` joins them.
//
// CONCURRENCY — THE SHARD LOCK
// The campaign runs several sub-agents at once, routinely on ONE batch, so two
// processes read-modify-write the same `status/F##.jsonl` within milliseconds of
// each other. Every write path here asserts its OWN row landed and nothing looks
// at the rest of the file, so the second writer's copy silently erased the
// first's — a proven, evidence-backed row reverted to `queued` with both gates
// green. Every shard read-modify-write therefore runs inside a `<shard>.lock`
// directory (see `withShardLock` below): the READ is inside the lock too, or the
// patch a caller computed is already stale by the time it writes.
//
// LOCK ORDER — CATALOGUE, THEN SHARD. ONE WAY, NEVER THE REVERSE.
// bugs.jsonl (the catalogue) gets the exact same protection, for the exact
// same reason: `file`, `move`, `import`, `index` and `discharge` all
// read-modify-write it, and every one of them ALSO touches a shard (a ledger
// row, or — for `discharge` — every OTHER shard's dischargeEvidence) in the
// same critical section. The rule, enforced by this file's own self-test
// (both statically, by parsing this source for the pattern, and at runtime,
// by racing two lock-order-obeying commands against each other): a command
// that needs both locks takes `withCatalogueLock` FIRST and `withShardLock`/
// `withShardLocks` nested INSIDE it, never the other way round. One-way
// ordering is what makes deadlock structurally impossible — there is no
// cycle to wait on when nothing ever takes them in the opposite order.
//
// THE CARVE-OUT
// Owner decision (2026-09-02): agents may auto-take normal bugs unattended, but
// anything touching money math, tenant scoping, or migrations is planned and
// parked for review. Those are precisely where this repo has taken production
// incidents — the three pricing.ts mirrors drifting, unscoped bulk writes, and
// destructive migrations. `classify()` below is that rule, expressed once, so
// the dispatcher cannot forget it and nobody can quietly widen it in passing.
//
// USAGE — every implemented command (`cmds.*` below is the source of truth;
// keep this list in sync with it, not the other way round):
//   node scripts/campaign/bugs.mjs import                     # seed the catalogue from the register HTML (owner-machine only)
//   node scripts/campaign/bugs.mjs file "<title>" --location "<where>" --severity high|medium|low|critical [--symptom "..."] [--batch F## --tier T1|T2|T3] [--files "a.ts b.ts"]   (--tier is required whenever --batch is given)
//   node scripts/campaign/bugs.mjs next [--json] [--no-claims]  # the next batch an agent may take (the head of wave 1)
//   node scripts/campaign/bugs.mjs waves [--cap N] [--hub-threshold N] [--json] [--no-claims]  # the parallel schedule
//   node scripts/campaign/bugs.mjs list [--open] [--sensitive] [--batch F09]
//   node scripts/campaign/bugs.mjs stats
//   node scripts/campaign/bugs.mjs expand                      # create/refresh one record per catalogue row
//   node scripts/campaign/bugs.mjs sync [--quiet] [--rescan] [--check]    # derive History from the ledger + an ANCHORED git scan (idempotent; Gate 4 runs this every turn)
//     --check: read-only; exits 1 naming records whose front matter lags the ledger (front matter only; the commit scan is out of scope) (the pre-push self-test runs it on the real tree)
//   node scripts/campaign/bugs.mjs show <B###>
//   node scripts/campaign/bugs.mjs note <B###> "<text>" [--section "Root cause" [--replace]]   # --section APPENDS under the existing body (a placeholder section is replaced); --replace overwrites on purpose
//   node scripts/campaign/bugs.mjs index                        # rebuild bugs.jsonl from the records (regenerate, never hand-edit)
//   node scripts/campaign/bugs.mjs brief <F##|B###>             # everything an agent needs to start a batch, in one output
//   node scripts/campaign/bugs.mjs prove <B###> --pr <n> --proof "REG-B### ..." [--pending-deploy] [--build-plan <path>]  (--build-plan is REQUIRED for a T3 row)
//   node scripts/campaign/bugs.mjs close <B###> --sha <commit sha> --why "<how verified fixed>" [--batch F## --tier T1|T2|T3]   # registry state already-fixed; a bug with no ledger row needs --batch + --tier
//   node scripts/campaign/bugs.mjs correct-close --id <B###> --sha <commit sha> --reason "<why the old sha was wrong>"   # an already-fixed row's sha only; audited in closeCorrections + History
//   node scripts/campaign/bugs.mjs already-fixed <B###> --pr <n> --why "<where verified fixed>" [--was-proven "<why the proof was wrong>"]   # --was-proven is the only way a proven row can reach already-fixed
//   node scripts/campaign/bugs.mjs invalid <B###> --why "<why this row should never have been filed>"   # withdraws a queued/in-flight row (e.g. a fixture error) as state refuted
//   node scripts/campaign/bugs.mjs discharge <F##> --evidence "<post-deploy proof>" [--evidence-B### "<per-row proof>"]   # per-row evidence is REQUIRED for every T2 row
//   node scripts/campaign/bugs.mjs reopen <B###> --why "<failing REG-B### token or the run that showed the regression>"
//   node scripts/campaign/bugs.mjs claim <F##>                  # flip that batch's workable rows to in-flight (next/waves skip it)
//   node scripts/campaign/bugs.mjs release <F##>                # give them back
//   node scripts/campaign/bugs.mjs tier <B###> <T1|T2|T3> --why "<reason>"
//   node scripts/campaign/bugs.mjs status [F##]                 # per-batch done/analysed counts
//   node scripts/campaign/bugs.mjs triage                       # catalogue bugs with no ledger row at all
//   node scripts/campaign/bugs.mjs move <B###> --to <F##> [--tier T1|T2|T3] [--why "<reason>"]   (an uncampaigned id needs --tier to get its first row)
//   node scripts/campaign/bugs.mjs enrich                       # pull the register's detail blocks + files into every record (owner-machine only)
//   node scripts/campaign/bugs.mjs deps [--bug B###] [--hub-threshold N] [--all]
//   node scripts/campaign/bugs.mjs render [--open]              # regenerate the derived HTML view
//   node scripts/campaign/bugs.mjs self-test                    # also runs as a step of `npm run verify`
import {
  readFileSync,
  writeFileSync,
  existsSync,
  readdirSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  utimesSync,
  statSync,
  openSync,
  closeSync,
  realpathSync,
  renameSync,
  symlinkSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { tmpdir } from "node:os";
import { execFileSync, execSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { scrubbedGitEnv } from "../lib/check-git-hooks.mjs";
import {
  LOCK_ABANDON_MS,
  bootStamp,
  ownerPath,
  pidAlive,
  sleepSync,
  withLock,
} from "../lib/mkdir-lock.mjs";
import {
  FIRST_RUN_WINDOW,
  REGISTRY_GIT_TIMEOUT_MS,
  REGISTRY_PREFIX,
  registryMissingMessage,
  registryMode,
  registryRoot,
  registrySource,
  syncRepoOverride,
  syncStatePath,
} from "../lib/registry-root.mjs";
import { checkRegisterFresh, freshnessRepoFor } from "../lib/register-freshness.mjs";
import {
  claimExplicitId,
  claimNext,
  claimsDirFor,
  prMax,
  readOpenPrClaims,
} from "../lib/bug-id-claims.mjs";
import { commitRecord, discardRegistry } from "../lib/registry-records.mjs";
import { RegistryError, withRegistryWrite } from "../lib/registry-write.mjs";
import { normalizeEvidence } from "./normalize-evidence.mjs";
import {
  hasRegToken,
  hasManualVerificationRow,
  manualVerificationIds,
  BUG_ID_RE,
} from "./reg-token.mjs";

// The repo root, independent of cwd — resolved from this file's own location
// (scripts/campaign/bugs.mjs) rather than process.cwd(), so a --build-plan
// path resolves the same way whether this runs via `npm run bugs --` or a
// direct `node scripts/campaign/bugs.mjs` from some other directory.
const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

// The register's location comes from scripts/lib/registry-root.mjs and nowhere else (B1-a): it is
// anchored on the repo root, not the cwd (B278), and BUGS_ROOT still points the REAL commands at a
// throwaway directory instead of re-implementing their logic against a fixture (see
// cmds["self-test"]). Read lazily (never cached in a top-level const) so a self-test that sets
// process.env.BUGS_ROOT mid-run is honoured immediately.
//
// `allowMissing` is deliberate and narrow: the writers (import, file) create the register on an
// empty fixture. Every command except self-test is stopped at dispatch (bottom of this file) when
// the register is missing, with exit 2 and the fix command, so a read never sees "0 rows".
const rootDir = () => registryRoot({ allowMissing: true });
// The register path as a person should read it in a message: repo-relative while it sits inside
// the repo, absolute otherwise. Never a hardcoded string.
const shownRoot = () => {
  const rel = relative(REPO_ROOT, rootDir()).split(sep).join("/");
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : rootDir();
};
const CATALOGUE = () => join(rootDir(), "bugs.jsonl");
const STATUS_DIR = () => join(rootDir(), "status");
// Overridable via BUGS_REGISTER for the same reason as rootDir(): the self-test
// exercises the real cmds.enrich against a fixture instead of a hand copy of it.
const REGISTER = () => process.env.BUGS_REGISTER || "local-assets/docs/routeflow-bug-register.html";
const BOARD = () => join(rootDir(), "board.json");
// Overridable via BUGS_PIPELINE_DIR for the same reason as REGISTER(): the
// self-test exercises the real cmds.brief against a fixture discovery.md
// instead of the real .claude/pipeline directory.
const PIPELINE_DIR = () => process.env.BUGS_PIPELINE_DIR || ".claude/pipeline";

const SEVERITY_RANK = { critical: 0, high: 1, medium: 2, low: 3, none: 4 };

// ── the carve-out ─────────────────────────────────────────────────────────
// Matched against title + location. Deliberately over-broad: a false "sensitive"
// costs one owner glance, a false "safe" costs a production money bug.
const SENSITIVE = {
  money:
    /pricing\.ts|\bprice|\bmoney|invoice|credit[- ]?note|payment|\btax\b|discount|promo|billing|commission|wallet|estimate|vendor[- ]?bill|bookkeeping|\bcost|settle|refund|deposit|ledger/i,
  tenancy:
    /\btenant|\brls\b|impersonat|\bauth\b|\brole\b|permission|\bscoped?\b|\bjwt\b|session|forTenant|platform[- ]admin/i,
  migration: /migration|schema\.prisma|prisma migrate|backfill|\bdrop (table|column)|destructive/i,
};

function classify(bug) {
  const hay = `${bug.title ?? ""} ${bug.location ?? ""}`;
  const reasons = Object.entries(SENSITIVE)
    .filter(([, rx]) => rx.test(hay))
    .map(([k]) => k);
  return { sensitive: reasons.length > 0, reasons };
}

// ── io ────────────────────────────────────────────────────────────────────
const readCatalogue = () =>
  existsSync(CATALOGUE())
    ? readFileRetry(CATALOGUE(), "utf8")
        .split(/\r?\n/)
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];

// Whole-file replace (B1559): a reader never sees the catalogue half-written.
function writeCatalogue(rows) {
  rows.sort((a, b) => Number(a.id.slice(1)) - Number(b.id.slice(1)));
  mkdirSync(rootDir(), { recursive: true });
  writeFileAtomic(CATALOGUE(), rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
}

// Latest state per bug ID, read from the shards campaign-check already guards.
function readState() {
  const state = new Map();
  if (!existsSync(STATUS_DIR())) return state;
  for (const f of readdirSync(STATUS_DIR()).filter((n) => n.endsWith(".jsonl"))) {
    const lines = readFileRetry(join(STATUS_DIR(), f), "utf8").split(/\r?\n/).filter(Boolean);
    lines.forEach((line, i) => {
      // A crash here used to take down the ENTIRE command with no indication
      // of which shard or line was at fault — and via Gate 4, went completely
      // silent (the hook swallows a non-zero exit and prints nothing).
      let o;
      try {
        o = JSON.parse(line);
      } catch (e) {
        fail(`malformed JSON in ${f}:${i + 1} — ${e.message}\n  line: ${line.slice(0, 200)}`);
      }
      state.set(o.id, o);
    });
  }
  return state;
}

// Inside a register write transaction a refusal must unwind (so the clone is handled by the
// transaction), not exit.
let inRegistryTxn = false;
class BugsFail extends Error {}
const fail = (m) => {
  if (inRegistryTxn) throw new BugsFail(m);
  console.error(`bugs: ${m}`);
  process.exit(1);
};

function flag(args, name, fallback = null) {
  const i = args.indexOf(`--${name}`);
  if (i === -1) return fallback;
  const v = args[i + 1];
  // A missing or flag-shaped value means the CALLER's next `--flag` silently
  // became this flag's value (e.g. `prove B1 --pr --proof "..."` would have
  // set pr to the literal string "--proof"). Fail loudly instead.
  if (v === undefined || v.startsWith("--"))
    fail(`--${name} requires a value${v === undefined ? "" : ` (got "${v}")`}`);
  return v;
}

// Like `flag`, but collects EVERY `--name` occurrence rather than only the
// first — `--tag security --tag "audit-2026-06 security"` must contribute
// both raw values, not just the first one `flag()` would return.
function flags(args, name) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] !== `--${name}`) continue;
    const v = args[i + 1];
    if (v === undefined || v.startsWith("--"))
      fail(`--${name} requires a value${v === undefined ? "" : ` (got "${v}")`}`);
    out.push(v);
  }
  return out;
}

// Tag vocabulary: lowercase, digits, hyphens only, and never starting with a
// hyphen — this is the same shape a Plane label name and a URL-safe slug
// both already require, so a tag string is never the thing that needs
// escaping downstream (a catalogue row, a record's front matter, a Plane
// payload).
const TAG_RE = /^[a-z0-9][a-z0-9-]*$/;

// `--tag` mirrors `--files`'s space-joined-value convention (one flag can
// carry several names) AND is repeatable (`flags()` above), so a raw value
// list first gets flattened on spaces, then validated, then deduped+sorted —
// invalid input fails BEFORE any write, never after.
function normalizeTags(rawValues) {
  const all = rawValues.flatMap((v) => v.split(" ").filter(Boolean));
  for (const t of all)
    if (!TAG_RE.test(t))
      fail(`invalid tag "${t}" — tags must match ${TAG_RE} (lowercase letters, digits, hyphens)`);
  return [...new Set(all)].sort();
}

// Batches are always uppercase F##. Every command that takes one must agree —
// `file` used to be the one command that didn't, so `file --batch f11` wrote a
// ledger row whose own `batch` field (f11) disagreed with the shard it landed
// in (F11.jsonl), and would duplicate the shard outright on a case-sensitive
// filesystem (Linux CI).
function normBatch(raw, { optional = false } = {}) {
  if (raw === null || raw === undefined || raw === "") {
    if (optional) return null;
    fail("a batch is required and must look like F##");
  }
  const b = String(raw).toUpperCase();
  if (!/^F\d{2}$/.test(b)) fail(`batch must look like F## (got "${raw}")`);
  return b;
}

// "B04" and "B4" are the same bug — compare NORMALISED forms rather than
// migrating the nine zero-padded ids (B01-B09) that predate this convention.
// Returns null for anything that isn't a B-id shape at all.
const normId = (raw) => {
  const m = /^B0*(\d+)$/i.exec(String(raw ?? "").trim());
  return m ? `B${m[1]}` : null;
};

// Resolve a user-typed id to whatever form the registry actually stores on
// disk (e.g. "B04", not "B4") by comparing normalised forms against the
// catalogue — WITHOUT migrating any file. Falls back to the uppercased input
// verbatim when nothing matches, so an unknown id still fails with the
// caller's own "no record"/"no ledger row" message instead of a new one here.
function resolveId(raw) {
  const typed = String(raw ?? "")
    .toUpperCase()
    .trim();
  const key = normId(typed);
  if (!key) return typed;
  const hit = readCatalogue().find((r) => normId(r.id) === key);
  return hit ? hit.id : typed;
}

const stripTags = (s) =>
  s
    .replace(/<[^>]+>/g, "")
    .replace(/&middot;/g, "·")
    .replace(/&amp;/g, "&")
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();

// ── commands ──────────────────────────────────────────────────────────────
// A plain object literal inherits Object.prototype, so `cmds["toString"]`,
// `cmds["constructor"]`, `cmds["valueOf"]` and `cmds["hasOwnProperty"]` are
// all truthy inherited functions — `node bugs.mjs toString` (etc.) silently
// exited 0 having done nothing, which a hook or script that shells out and
// branches on the exit code reads as success. Object.create(null) has no
// prototype at all, so the unknown-command guard below needs no special
// case: `cmds[cmd]` is simply undefined for anything not explicitly assigned.
const cmds = Object.create(null);

// One-time seed. Idempotent: never overwrites a row that already exists, so a
// hand-edited symptom survives a re-import.
cmds.import = () => {
  if (!existsSync(REGISTER()))
    fail(
      `register not found at ${REGISTER()} (gitignored — this runs on the owner's machine only)`,
    );
  const html = readFileSync(REGISTER(), "utf8");
  const rows = [
    ...html.matchAll(
      /<tr><td><a href="#b\d+">(B\d+)<\/a><\/td><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><td>(.*?)<\/td><\/tr>/g,
    ),
  ];
  if (!rows.length)
    fail(
      "no bug rows matched — the register markup changed; fix the pattern rather than importing nothing",
    );

  // The read, the merge and the write are ONE critical section — this used to
  // run with no lock at all, so a concurrent `file`/`index`/`move` landing
  // between the read and this write had its own catalogue change silently
  // discarded when this write landed second.
  withCatalogueLock(() => {
    const existing = readCatalogue();
    const known = new Set(existing.map((r) => r.id));
    const state = readState();
    let added = 0;

    for (const [, id, title, location, sevCell, stateCell] of rows) {
      if (known.has(id)) continue;
      const sev = /chip (critical|high|medium|low)/.exec(sevCell);
      const bug = {
        id,
        title: stripTags(title),
        location: stripTags(location),
        severity: sev ? sev[1] : "none",
        register: stripTags(stateCell),
        batch: state.get(id)?.batch ?? null,
        source: "register-import",
        filedAt: null,
      };
      const c = classify(bug);
      bug.sensitive = c.sensitive;
      bug.sensitiveFor = c.reasons;
      existing.push(bug);
      added++;
    }
    writeCatalogue(existing);
    console.log(`imported ${added} new row(s); catalogue now holds ${existing.length}.`);
  });
};

// Clone mode only: run a writer inside the register's one write transaction. Its output is held
// back and printed after the push lands, so an id is never shown for a row that was not recorded.
function throughRegistry(label, body) {
  const realLog = console.log;
  try {
    const out = withRegistryWrite(
      ({ dirty }) => {
        const lines = [];
        console.log = (...a) => lines.push(a.join(" "));
        inRegistryTxn = true;
        try {
          body();
        } finally {
          console.log = realLog;
          inRegistryTxn = false;
        }
        return { paths: dirty(), result: lines };
      },
      { label },
    );
    for (const line of out.result) console.log(line);
  } catch (e) {
    if (!(e instanceof RegistryError || e instanceof BugsFail)) throw e;
    console.error(`bugs: ${e.message}`);
    process.exit(e.exitCode ?? 1);
  }
}
// What makes two `file` calls the same filing: the normalised title and location, filed within
// IDEM_WINDOW_MS. A re-run after a crash comes within minutes; the same title filed later is a new bug
// (a regression), never folded into the old row. BUGS_IDEM_WINDOW_MS is honoured only in the self-test.
const IDEM_WINDOW_MS =
  process.env.BUGS_SELF_TEST === "1" && process.env.BUGS_IDEM_WINDOW_MS !== undefined
    ? Number(process.env.BUGS_IDEM_WINDOW_MS)
    : 60 * 60 * 1000;
const idemKeyOf = (title, location) =>
  createHash("sha256")
    .update([title.trim().replace(/\s+/g, " ").toLowerCase(), location.trim()].join("\n"))
    .digest("hex");

cmds.file = (args) => {
  if (registryMode() === "clone" && !inRegistryTxn)
    return throughRegistry("file", () => cmds.file(args));
  const title = args[0];
  if (!title || title.startsWith("--"))
    fail(
      'usage: file "<title>" --location "<where>" --severity critical|high|medium|low [--symptom "..."] [--batch F## --tier T1|T2|T3] [--files "a.ts b.ts"] [--id B###]',
    );
  const location = flag(args, "location");
  const severity = flag(args, "severity", "medium");
  const filesFlag = flag(args, "files");
  // B453: a lead reserves an id across several lanes ahead of time (each
  // lane's own tree mints max+1 independently, so three sessions filing the
  // "next" id at once used to collide on the same number). --id lets the
  // caller pin a SPECIFIC id instead of taking whatever max+1 resolves to in
  // THIS tree; format-checked here (fails fast, before the lock), range- and
  // existence-checked below once maxId is known.
  const explicitIdRaw = flag(args, "id");
  const explicitId = explicitIdRaw ? explicitIdRaw.toUpperCase() : null;
  if (explicitId && !BUG_ID_RE.test(explicitId))
    fail(`--id must match ${BUG_ID_RE} (e.g. B453) — got "${explicitIdRaw}"`);
  // Validated BEFORE the catalogue lock is ever taken — an invalid tag must
  // exit 1 with the catalogue byte-for-byte unchanged, not rolled back after
  // a partial write.
  const tags = normalizeTags(flags(args, "tag"));
  if (!location) fail("--location is required: an agent cannot route a bug it cannot place");
  if (!(severity in SEVERITY_RANK))
    fail(`--severity must be one of ${Object.keys(SEVERITY_RANK).join("|")}`);

  // Tracked mode mints max+1 over THIS tree, so a tree behind origin/master can reuse an id master
  // already holds (B1291, B1292); refuse before any lock or write. Also applies to --id (a stale tree
  // can accept a reservation master already used). A fixture BUGS_ROOT skips it; a BUGS_ROOT that is
  // this repo's own register (plane-intake --apply) does not (freshnessRepoFor).
  // B1585: `claims` (filled below) adds the ids other lanes hold; null for a fixture BUGS_ROOT and in
  // clone mode.
  let claims = null;
  if (registryMode() !== "clone") {
    const prefix = registrySource().prefix;
    const repoDir = freshnessRepoFor(process.env, REPO_ROOT, prefix);
    if (repoDir) {
      const fresh = checkRegisterFresh({
        repoDir,
        prefix,
        localIds: [...readCatalogue().map((r) => r.id), ...readState().keys()],
      });
      if (!fresh.ok)
        fail(
          `refusing to mint a bug id: the register in ${repoDir} ` +
            `${fresh.stale ? "is behind" : "could not be checked against"} origin/master (${fresh.reason}). ` +
            `Bring origin/master into that tree first (on master: git pull --ff-only; on a branch: ` +
            `git merge origin/master), or file from a fresh worktree off origin/master.`,
        );
      // B1585: a tree level with master still cannot see ids other lanes hold. Count this machine's
      // claim ledger and the ids open PRs add (bug-id-claims.mjs). Fail closed, like the fetch above.
      const bugsDir = `${prefix}/bugs`;
      let open;
      try {
        open = readOpenPrClaims({ env: process.env, repoDir, bugsDir });
      } catch (e) {
        fail(
          `refusing to mint a bug id: could not read the ids open PRs hold (${e.message}). ` +
            `Retry in a minute; the id would otherwise collide with a PR on another machine.`,
        );
      }
      for (const w of open.warnings) console.error(`bugs: warning: ${w}`);
      const branch = spawnSync("git", ["-C", repoDir, "rev-parse", "--abbrev-ref", "HEAD"], {
        encoding: "utf8",
        env: scrubbedGitEnv(),
      }).stdout?.trim();
      claims = {
        dir: claimsDirFor(process.env),
        prIds: open.ids,
        who: { tree: repoDir, branch: branch || null, pid: process.pid },
      };
    }
  }

  // The id allocation below and the catalogue write at the bottom are ONE
  // critical section. Split, two sessions filing at the same moment read the
  // same snapshot, allocate the SAME id, and the second one's ledger write
  // takes the update branch over the first one's row — both exit 0 printing
  // the same `filed B##`, and one entire bug (catalogue row, ledger row and
  // record) is gone with nothing to detect it.
  withCatalogueLock(() => {
    const rows = readCatalogue();
    // Clone mode: a re-run after a crash between the push and the print finds its own row.
    const idemKey = registryMode() === "clone" ? idemKeyOf(title, location) : undefined;
    const age = (r) => Date.now() - Date.parse(r.filedAt); // NaN (no filedAt) never matches
    const recent = (r) => age(r) >= 0 && age(r) < IDEM_WINDOW_MS; // a future stamp is clock skew
    const prior = idemKey && rows.find((r) => r.idemKey === idemKey && recent(r));
    if (prior) return console.log(`filed ${prior.id} — ${title} (already filed)`);
    // Never infer a free id from a gap — reserved is not abandoned. Always
    // max+1, over the UNION of the catalogue's ids AND every ledger shard's:
    // two sessions filing against the same catalogue snapshot used to allocate
    // the SAME id (only the catalogue side of the union was considered), and
    // whichever session's catalogue write landed second clobbered the first's
    // row outright.
    const shardMaxId = Math.max(
      0,
      ...[...readState().keys()].map((id) => Number(String(id).slice(1)) || 0),
    );
    const maxId = Math.max(
      shardMaxId,
      rows.reduce((m, r) => Math.max(m, Number(r.id.slice(1))), 0),
    );
    // B453/B455: an explicit --id is refused only when it is actually IN USE — a row in the
    // catalogue or in any ledger shard (the same union maxId is derived from). A free id below
    // max (a gap another lane reserved but never filed here) is a legitimate reservation; the
    // auto-mint is unaffected because it still takes max+1 over the union. A record file can
    // exist with no catalogue/ledger row behind it (an orphan from a prior partial `file` or a
    // hand-created fixture), so that is checked too.
    if (explicitId) {
      const inUse =
        rows.some((r) => String(r.id).toUpperCase() === explicitId) ||
        [...readState().keys()].some((id) => String(id).toUpperCase() === explicitId);
      if (inUse)
        fail(
          `--id ${explicitId} is already in use in this tree (catalogue or ledger; current max ` +
            `id is B${maxId}) — pick a free id, or mint the next id with no --id`,
        );
      if (existsSync(recordPath(explicitId)))
        fail(`--id ${explicitId} already has a record at ${recordPath(explicitId)}`);
    }
    // Every argument is checked before the id is claimed (R-1006): a refused --batch/--tier must not
    // burn a claim.
    const batch = normBatch(flag(args, "batch"), { optional: true });
    let tier = null;
    if (batch) {
      tier = (flag(args, "tier") ?? "").toUpperCase();
      if (!/^T[123]$/.test(tier))
        fail(
          "--tier T1|T2|T3 is required with --batch — a ledger tier is a ruling, not a default. " +
            "File without --batch (it lands in `triage`) and set the tier after analysis with `tier`.",
        );
    }
    if (explicitId && claims?.prIds.has(explicitId))
      fail(
        `--id ${explicitId} is already added by open PR ` +
          claims.prIds
            .get(explicitId)
            .map((n) => `#${n}`)
            .join(", "),
      );
    // B1585: take the id in this machine's claim ledger, the last step before anything is written. An
    // auto-mint starts past every id an open PR adds and every id claimed here, and skips a claim it
    // loses. --id takes a new claim, its own earlier claim, or a lead reservation. A claimed id that a
    // later refusal leaves unfiled stays skipped: reserved is not abandoned.
    let mintedId = explicitId ?? `B${maxId + 1}`;
    if (claims) {
      if (explicitId) {
        const c = claimExplicitId(claims.dir, explicitId, claims.who);
        if (!c.ok)
          fail(
            `--id ${explicitId} is already claimed on this machine` +
              (c.holder?.tree ? ` by ${c.holder.tree} (${c.holder.branch ?? "no branch"})` : "") +
              ` (${join(claims.dir, explicitId)})`,
          );
      } else mintedId = claimNext(claims.dir, Math.max(maxId, prMax(claims.prIds)), claims.who);
    }
    const bug = {
      id: mintedId,
      title,
      location,
      severity,
      symptom: flag(args, "symptom"),
      register: "open",
      batch,
      source: "filed",
      filedAt: new Date().toISOString(),
      // Omitted entirely (never `null`) when empty — JSON.stringify drops an
      // `undefined`-valued property on its own, so this needs no separate
      // "if (tags.length)" branch the way `batch` does.
      tags: tags.length ? tags : undefined,
      idemKey,
    };
    const c = classify(bug);
    bug.sensitive = c.sensitive;
    bug.sensitiveFor = c.reasons;

    // A bug with no ledger row is invisible to campaign-check and to `next`, so
    // filing must create it. This write can fail() and exit — it now runs
    // BEFORE the catalogue is touched at all, so a refused write never leaves a
    // catalogue row describing a bug whose ledger row does not exist, or (the
    // concurrent case: two sessions filing at once) belongs to a DIFFERENT
    // session's title/batch because that session's catalogue write landed
    // first and got silently clobbered.
    let ledgerWhat = null;
    if (bug.batch) {
      // mustBeNew: this id was allocated moments ago as a FRESH one. If a row
      // for it already exists, another writer took it — refuse loudly instead of
      // quietly merging this bug into that one.
      const { what, row } = upsertLedgerRow(
        bug.batch,
        {
          id: bug.id,
          batch: bug.batch,
          tier,
          state: "queued",
          pr: null,
          proof: null,
          evidence: null,
        },
        { mustBeNew: true },
      );
      if (row?.batch !== bug.batch || row?.tier !== tier || row?.state !== "queued")
        fail(
          `ledger write for ${bug.id} did not land as intended — re-read row is ${JSON.stringify(row)}`,
        );
      ledgerWhat = what;
    }

    // Only NOW touch the catalogue. Anything below that still throws (expand()
    // deriving a record, the --files rewrite) restores the pre-write catalogue
    // rather than leave a dangling row with no record behind it.
    const before = readCatalogue();
    rows.push(bug);
    writeCatalogue(rows);
    try {
      console.log(`filed ${bug.id} — ${title}`);
      console.log(`  location : ${location}`);
      console.log(`  severity : ${severity}`);
      if (c.sensitive)
        console.log(
          `  carve-out: touches ${c.reasons.join(", ")} — an agent may PLAN this but must not fix it unattended.`,
        );
      else console.log("  agent-safe: yes");
      if (!bug.batch)
        console.log("  no batch yet — run @tech-lead to batch it, or pass --batch F##.");

      if (bug.batch)
        console.log(`  ledger   : ${bug.batch}.jsonl row ${ledgerWhat} (tier ${tier}, queued)`);
      else {
        console.log(
          "  ledger   : none — pass --batch F## so campaign-check and `next` can see it.",
        );
        console.log(
          "  triage   : an unbatched bug is invisible to next/status/deps — run `triage` to list every bug in this state.",
        );
      }

      // Filing a bug and leaving it without a record is exactly the drift this
      // registry exists to prevent, so create it in the same breath. expand is
      // idempotent and never touches an existing narrative.
      //
      // MUST run AFTER the ledger write above: expand derives the record's
      // front matter (and its body header line) from frontFor(bug, st), and
      // `st` is this ledger row. Calling expand first used to bake in
      // "uncampaigned"/no-tier permanently into the body until the next
      // unrelated sync happened to touch this bug.
      cmds.expand();
      console.log(`  record   : ${recordPath(bug.id)}`);

      // A filed bug's front matter otherwise never carries `files` (only
      // `enrich` writes it, and only for register imports) — with no files,
      // `deps` sees zero edges for it and the dependency graph can only ever
      // get less complete as bugs get filed rather than imported. `tags`
      // lands the same way, next to `files`, on the same write.
      if (filesFlag || tags.length) {
        const rec = readRecord(bug.id);
        if (rec) {
          const front = { ...rec.front };
          if (filesFlag) front.files = filesFlag;
          if (tags.length) front.tags = tags;
          writeRecord(bug.id, front, rec.body);
          if (filesFlag) console.log(`  files    : ${filesFlag}`);
          if (tags.length) console.log(`  tags     : ${tags.join(", ")}`);
        }
      }
    } catch (e) {
      writeCatalogue(before);
      // The ledger row this call just ADDED (mustBeNew:true guarantees it was
      // an add, never an update) is not this catch's to leave behind — left
      // in place, it is an orphan with no catalogue row and no record, and
      // no gate or command can see it.
      if (bug.batch) dropLedgerRow(bug.batch, bug.id);
      fail(
        `file: ${bug.id} failed after the catalogue write (${e.message}) — catalogue and ledger restored to their pre-write state`,
      );
    }
  });
};

const refuseTracked = (cmd) => {
  console.error(`bugs: ${cmd}: the register is tracked in git here; commit with git`);
  process.exit(2);
};
const registryCommand = (body) => {
  try {
    body();
  } catch (e) {
    if (!(e instanceof RegistryError)) throw e;
    console.error(`bugs: ${e.message}`);
    process.exit(e.exitCode);
  }
};

// Clone mode: make hand edits to B###.md in the register clone durable (3-way merge onto origin).
cmds["commit-record"] = (args) => {
  if (registryMode() !== "clone") return refuseTracked("commit-record");
  const ids = args.map((a) => (normId(a) ? resolveId(a) : null));
  if (!ids.length || ids.includes(null)) fail("usage: commit-record B### [B###…]");
  registryCommand(() => {
    const r = commitRecord(ids.map((id) => `${REGISTRY_PREFIX}/bugs/${id}.md`));
    console.log(`recorded ${ids.join(", ")}${r.pushed ? "" : " (already identical on origin)"}`);
  });
};

// Clone mode: print, save, then clear a dirty clone's edits (nothing is pushed).
cmds["registry-discard"] = () => {
  if (registryMode() !== "clone") return refuseTracked("registry-discard");
  registryCommand(() => {
    const { dir, patch, loose } = discardRegistry();
    if (!dir)
      return console.log("registry-discard: the register clone is clean, nothing to discard");
    if (patch) console.log(patch.trimEnd());
    for (const p of loose) console.log(`untracked: ${p}`);
    console.log(
      `registry-discard: cleared ${loose.length} untracked file(s) and the diff above; saved in ${dir}`,
    );
  });
};

// Re-tagging is idempotent (adding an already-present tag or removing an
// absent one is a no-op, not an error) so a script can call this without
// first reading the current set. Same validation as `file --tag`; the
// resulting set is written to BOTH the catalogue row and the record's front
// matter, and the key is dropped entirely (never left as an empty array)
// once the last tag is removed.
cmds.tag = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const action = args[1];
  const rawNames = args.slice(2);
  if (!BUG_ID_RE.test(typed) || !["add", "remove"].includes(action) || !rawNames.length)
    fail("usage: tag <B###> add|remove <name...>");
  const names = normalizeTags(rawNames);

  withCatalogueLock(() => {
    const id = resolveId(typed);
    const rows = readCatalogue();
    const idx = rows.findIndex((r) => r.id === id);
    if (idx === -1) fail(`tag: no catalogue row for ${typed} — file it first`);

    const current = new Set(rows[idx].tags ?? []);
    if (action === "add") names.forEach((n) => current.add(n));
    else names.forEach((n) => current.delete(n));
    const next = [...current].sort();

    if (next.length) rows[idx].tags = next;
    else delete rows[idx].tags;
    writeCatalogue(rows);

    const rec = readRecord(id);
    if (rec) {
      const front = { ...rec.front };
      if (next.length) front.tags = next;
      else delete front.tags;
      writeRecord(id, front, rec.body);
    }
    console.log(`${id}: tags ${next.length ? next.join(", ") : "(none)"}`);
  });
};

// ── selection: what is workable, what blocks it, and in what order ────────
// A batch is workable when it holds rows nobody is on. `in-flight` is the local
// signal (written by `claim` below) and a live team.mjs claim comment is the
// authoritative one; the local signal exists so the exclusion survives a lost
// GitHub read, which is the difference between "two agents got the same batch"
// and "the dispatcher waited".
const WORKABLE = new Set(["queued", "regressed"]);
// CONFLICT-RELEVANT is a strictly wider question than WORKABLE, and conflating
// the two deleted the constraints that matter most. A row someone is fixing
// RIGHT NOW is the most conflict-relevant row in the repo — it is being edited —
// yet `in-flight` is not workable, so the conflict graph dropped it and
// `deps` stopped reporting the F11<->F12 pair the moment F11 was claimed.
// Anything a writer is holding open counts here; only proven/done rows fall out.
const CONFLICTING = new Set([...WORKABLE, "in-flight"]);
// The standing agent cap (feedback_cap_background_agents_at_four) — a wave that
// proposes more parallel batches than the fleet can run is not a plan.
const AGENT_CAP = 4;

const boardJson = () =>
  existsSync(BOARD()) ? JSON.parse(readFileSync(BOARD(), "utf8")) : { batches: {} };

// A board card's issue number is fed to `gh` and printed back to the operator
// as a `team.mjs claim <n>` instruction, so it is validated at the boundary
// where it enters: anything that is not a plain positive integer is not an
// issue number, and falls into the existing "no board card" branch — which is
// the honest report — rather than into a request or a command line. A crafted
// value used to reach a SHELL (the gh call went through execSync, which spawns
// cmd.exe on win32, and a `501" & echo … & rem ` board value executed), and a
// non-scalar printed as `(issue #[object Object])` with a claim instruction
// nobody could run.
const boardIssue = (raw) => {
  // The typeof guard is not decoration: String(["501"]) is "501", so a
  // one-element array would otherwise pass the digits test. Only a number or a
  // string can be an issue number.
  if (typeof raw !== "number" && typeof raw !== "string") return null;
  const t = String(raw).trim();
  return /^[1-9]\d*$/.test(t) ? Number(t) : null;
};

// ⚠️ THIS IS scripts/team/team.mjs's CLAIM GRAMMAR, RE-STATED. team.mjs is a
// CLI, not a module, so there is nothing to import — the two readings of the
// same GitHub comments MUST CHANGE TOGETHER, IN ONE COMMIT. See the matching
// warning at team.mjs's `isAgent`/`parseClaim`/`liveClaims`.
//
// The three rules, and why each one is load-bearing (all three were broken here
// and the divergence went the dangerous way — this file freed leases team.mjs
// still held, and honoured leases team.mjs did not):
//   1. MARKER FIRST. Only a comment whose body starts with `<!--rf:agent-->` is
//      protocol. team.mjs filters on it before parsing anything; this file did
//      not, so ONE unmarked `claim:` comment from anybody shut the dispatcher
//      down for every batch on the board.
//   2. NO LEADING WHITESPACE. team.mjs anchors `^claim:` / `^release:` with /m;
//      this file allowed `^\s*`, so an INDENTED `release:` line inside a marked
//      comment freed a lease team.mjs still enforces — `next` would hand out a
//      batch `team.mjs claim` refuses with "held by …".
//   3. PER COMMENT, NOT PER LINE. `--jq .[].body` flattens every comment into
//      one stream of lines, which destroys rule 1 (a line has no marker) and
//      lets a release in one person's comment cancel a claim in another's.
//      Fetch structured objects and keep the comment boundary.
// A failure to read (offline, no gh, no auth) NEVER pretends the batch is free:
// it degrades to the local `in-flight` signal and says so.
const TEAM_MARKER = "<!--rf:agent-->";
// Byte-for-byte team.mjs:103 and team.mjs:113.
const TEAM_CLAIM_RE = /^claim:\s*id=(\S+)\s+lease-until=(\S+)/m;
const TEAM_RELEASE_RE = /^release:\s*id=(\S+)/m;

// Pure, so the self-test can drive the exact comment payloads that broke this
// with no network at all.
function readClaims(comments) {
  const all = (Array.isArray(comments) ? comments : []).map((c) => ({
    commentId: c?.id,
    body: String(c?.body ?? ""),
  }));
  const agent = all.filter((c) => c.body.startsWith(TEAM_MARKER));
  const released = new Set();
  for (const c of agent) {
    const m = TEAM_RELEASE_RE.exec(c.body);
    if (m) released.add(m[1]);
  }
  const now = new Date();
  const live = agent
    .map((c) => {
      const m = TEAM_CLAIM_RE.exec(c.body);
      return m ? { id: m[1], leaseUntil: new Date(m[2]), commentId: c.commentId } : null;
    })
    .filter(Boolean)
    .filter((c) => !released.has(c.id) && c.leaseUntil > now)
    // Rule 4 of the shared grammar: LOWEST LIVE COMMENT ID WINS. Issue comment
    // ids are server-assigned and totally ordered, which is the only reason
    // team.mjs's claim is a real compare-and-swap — see team.mjs:11-13 and its
    // matching `.sort` in liveClaims. This file used to take whatever the API
    // returned first, so with two live claims on one issue the two readers
    // named DIFFERENT holders.
    .sort((a, b) => a.commentId - b.commentId);
  if (live.length) return live[0];
  // An INFORMAL claim — a session that wrote "Claimed for planning …" in prose
  // instead of taking a lease — is not a lease and must not be treated as one,
  // but it is exactly how the F11 collision happened (a live session held
  // fix/F11-run-cancel-skip while `next` proposed F11). Surface it; the human
  // or the lead decides. Never guess a lock from prose. Scanned over ALL
  // comments, marked or not: prose is prose whoever wrote it.
  const informal = all.find(
    (c) =>
      !TEAM_CLAIM_RE.test(c.body) &&
      !TEAM_RELEASE_RE.test(c.body) &&
      /\bclaim(ed|ing)\b/i.test(c.body),
  );
  return informal
    ? { informal: true, why: informal.body.replace(/\s+/g, " ").trim().slice(0, 140) }
    : null;
}

// gh returns ONE page unless asked otherwise, and `--paginate --slurp` returns
// an ARRAY OF PAGES — so flatten. Both readers of this protocol use this exact
// expression. (`--slurp` cannot be combined with `--jq`: gh rejects the pair
// outright, so the projection happens here in JS instead.)
const flattenCommentPages = (pages) => (Array.isArray(pages) ? pages : []).flat();

// Named so the self-test can assert the argv itself: "does this reader ask for
// every page" is the question, and a source grep is not an answer.
const ghCommentsArgs = (issue) => [
  "api",
  "--paginate",
  "--slurp",
  `repos/{owner}/{repo}/issues/${issue}/comments?per_page=100`,
];

// Deliberately a `let` binding rather than a function declaration: it is the
// single network-bound call in the selector, and the self-test substitutes it
// to drive `selectBatches`/`next` against a fixture lease. `gh` cannot be
// shimmed onto PATH instead — execFileSync spawns a real executable and win32
// refuses a .cmd without a shell.
let liveClaim = (issue) => {
  // `null` here used to be the SAME return value as "checked, and free" —
  // indistinguishable at the call site from an actual clean check. A batch
  // with no board.json issue at all silently passed as free and was then
  // proposed with an uncompletable `claim <issue#>` instruction. Route it
  // through the same "unknown" branch a failed network read already uses.
  if (!issue) return { unknown: true, why: "no board issue for this batch" };
  let comments;
  try {
    // execFileSync, never execSync: no shell is involved at any point, so the
    // argument vector cannot be re-parsed as a command line whatever the board
    // says. team.mjs has always called gh this way; this file had not.
    const out = execFileSync("gh", ghCommentsArgs(issue), {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15000,
    });
    const pages = JSON.parse(out || "[]");
    if (!Array.isArray(pages)) throw new Error("gh returned a non-array comment payload");
    // WITHOUT --paginate gh returns page 1 — the OLDEST 100 comments — while a
    // claim is by construction the NEWEST comment. A lease posted as comment
    // #101 was invisible here and in team.mjs alike: the batch was not busy, so
    // it occupied no capacity and every conflict it carried was dropped.
    comments = flattenCommentPages(pages);
  } catch (e) {
    return { unknown: true, why: firstLine(e) };
  }
  return readClaims(comments);
};

// Every batch that holds workable rows, with everything the selector needs to
// rank it and everything the operator needs to see why it was skipped.
function batchIndex() {
  const catalogue = readCatalogue();
  const state = readState();
  const board = boardJson();
  const byId = new Map(catalogue.map((r) => [r.id, r]));
  const batches = new Map();

  for (const [id, row] of state) {
    if (!row.batch) continue;
    if (!batches.has(row.batch))
      batches.set(row.batch, {
        batch: row.batch,
        bugs: [],
        sensitive: [],
        inFlight: [],
        issue: boardIssue(board.batches?.[row.batch]),
      });
    const b = batches.get(row.batch);
    if (row.state === "in-flight") b.inFlight.push(id);
    if (!WORKABLE.has(row.state)) continue;
    const bug = byId.get(id) ?? { id, title: "(not in catalogue)", location: "", severity: "none" };
    b.bugs.push(bug);
    if (bug.sensitive ?? classify(bug).sensitive) b.sensitive.push(bug);
  }
  for (const [k, b] of batches) if (!b.bugs.length && !b.inFlight.length) batches.delete(k);
  return { batches, state };
}

const worstRank = (b) => Math.min(...b.bugs.map((x) => SEVERITY_RANK[x.severity] ?? 4), 4);
const worstSeverity = (b) =>
  Object.keys(SEVERITY_RANK).find((k) => SEVERITY_RANK[k] === worstRank(b)) ?? "none";

// Deterministic: worst severity first, then the bigger batch, then the name.
// Never a Map/readdir order — two agents ranking the same ledger must agree.
const rankBatches = (list) =>
  [...list].sort(
    (a, b) =>
      worstRank(a) - worstRank(b) ||
      b.bugs.length - a.bugs.length ||
      String(a.batch).localeCompare(String(b.batch)),
  );

// Batch-level hard conflicts between OPEN bugs: two batches that share a
// non-hub file must never run in parallel. Hub files stay a review signal, not
// a conflict — see buildGraph's warning.
function batchConflicts(hubThreshold) {
  const g = buildGraph(hubThreshold);
  const open = (id) => CONFLICTING.has(g.state.get(id)?.state);
  const conflicts = new Map();
  const link = (a, b, files) => {
    if (!conflicts.has(a)) conflicts.set(a, new Map());
    const m = conflicts.get(a);
    if (!m.has(b)) m.set(b, new Set());
    files.forEach((f) => m.get(b).add(f));
  };
  for (const id of g.bugs) {
    if (!open(id)) continue;
    for (const [other, e] of g.edges.get(id)) {
      if (!open(other) || !e.hard.length) continue;
      const a = g.batchOf.get(id);
      const b = g.batchOf.get(other);
      if (!a || !b || a === b) continue;
      link(a, b, e.hard);
      link(b, a, e.hard);
    }
  }
  return conflicts;
}

// Greedy colouring, capped at the agent limit. Greedy is the right tool here:
// the graph is tiny, the answer must be stable between runs and explainable to
// a human, and an optimal colouring would still be re-computed the moment a
// batch is claimed. Order is the ranking above, so the worst severity gets
// wave 1 and nothing in a wave shares a non-hub file with anything else in it.
//
// `busy` is the batches that are ALREADY being worked — in-flight locally, or
// held under a live team.mjs lease. They are pre-coloured into wave 1 rather
// than deleted, because deleting them deleted the constraints they carried:
// claiming F11 used to make F11<->F12 vanish, and `next` then offered F12 to a
// second agent editing the same two web files. They occupy a slot of the agent
// cap (four agents means four, whatever they are already on) and are never
// returned as a pick — the wave assembly below walks `ranked` only.
function computeWaves(ranked, conflicts, cap = AGENT_CAP, busy = []) {
  const waveOf = new Map();
  const sizes = [];
  const busySet = new Set(busy);
  for (const b of busySet) {
    waveOf.set(b, 0);
    sizes[0] = (sizes[0] ?? 0) + 1;
  }
  for (const b of ranked) {
    const neighbours = [...(conflicts.get(b.batch)?.keys() ?? [])];
    // Recorded so the operator is told WHY a batch is not on offer. A candidate
    // that hard-conflicts with a busy batch is always pushed past wave 1, since
    // every busy batch sits in wave 1 — so this list is exactly the reason.
    const heldUp = neighbours.filter((o) => busySet.has(o));
    b.blockedBy = heldUp.length ? heldUp : null;
    let w = 0;
    while (
      (sizes[w] ?? 0) >= cap ||
      neighbours.some((o) => waveOf.get(o) === w) // a hard conflict already in this wave
    )
      w++;
    waveOf.set(b.batch, w);
    sizes[w] = (sizes[w] ?? 0) + 1;
  }
  const waves = [];
  for (const b of ranked) {
    const w = waveOf.get(b.batch);
    (waves[w] ??= []).push(b);
  }
  // When busy batches alone fill wave 1, index 0 is never assigned above and
  // `waves` is a SPARSE array — `Array.prototype.map` skips holes rather than
  // visiting them, so a `w ?? []` map here never runs and the hole survives
  // into `JSON.stringify` as `null`. Fill holes in place instead.
  for (let i = 0; i < waves.length; i++) waves[i] ??= [];
  return waves;
}

// The one selector both `next` and `waves` run on, so they can never disagree
// about which batch is next — the review found `next` proposing F11 while
// `deps` reported F11 hard-conflicting with three other open batches.
function selectBatches(args) {
  const hubThresholdRaw = flag(args, "hub-threshold", HUB_DEFAULT);
  const hubThreshold = Number(hubThresholdRaw);
  if (!Number.isFinite(hubThreshold) || hubThreshold < 1)
    fail(`--hub-threshold must be a positive integer (got "${hubThresholdRaw}")`);
  const capRaw = flag(args, "cap", AGENT_CAP);
  const cap = Number(capRaw);
  if (!Number.isInteger(cap) || cap < 1) fail(`--cap must be a positive integer (got "${capRaw}")`);

  const { batches } = batchIndex();
  const skipped = [];
  const parked = [];
  const candidates = [];

  // Batches parked by the carve-out that still need their LEASE checked. The
  // carve-out is a LABEL on a batch, never a reason to drop it out of the
  // scheduling problem: parking used to `continue` before the busy tests ran,
  // so a parked batch that was in flight — or held under a live team.mjs lease
  // — never got `busy: true`. It then occupied no slot of the agent cap and
  // every hard conflict it carried was dropped from the colouring, and `next`
  // offered a batch editing the same non-hub file to a second agent.
  const parkedPendingClaim = [];
  for (const b of rankBatches(batches.values())) {
    const parkedByCarveOut = b.sensitive.length > 0;
    if (parkedByCarveOut) parked.push(b);
    // `busy` marks a skip that means "someone is working this", as opposed to
    // "there is nothing here". It is set explicitly rather than re-derived by
    // regex from the prose below, because the prose is for humans and a
    // scheduling invariant must not depend on its wording.
    if (!b.bugs.length) {
      skipped.push({
        ...b,
        busy: b.inFlight.length > 0,
        busyWhy: b.inFlight.length > 0 ? "in-flight" : null,
        why: `no workable rows (${b.inFlight.length} in-flight)`,
      });
      continue;
    }
    if (b.inFlight.length) {
      skipped.push({
        ...b,
        busy: true,
        busyWhy: "in-flight",
        why: `${b.inFlight.length} row(s) in-flight: ${b.inFlight.join(", ")}`,
      });
      continue;
    }
    // A parked batch is never a candidate — but it IS still checked for a
    // lease below, because a lease is what makes it busy.
    (parkedByCarveOut ? parkedPendingClaim : candidates).push(b);
  }

  // The claim read is per candidate and network-bound, so it runs LAST and only
  // over batches that survived every free check.
  if (!args.includes("--no-claims")) {
    const still = [];
    const parkedSet = new Set(parkedPendingClaim);
    for (const b of [...candidates, ...parkedPendingClaim]) {
      // A parked batch that survives the check goes nowhere: it stays parked.
      // A parked batch that is LEASED goes into `skipped` as busy, which is the
      // whole point — it must keep its slot and its conflicts.
      const keep = parkedSet.has(b) ? () => {} : (x) => still.push(x);
      const c = liveClaim(b.issue);
      if (c?.unknown) {
        // Unreadable is not free: keep the batch, but say the check did not
        // run. A missing board.json issue is a distinct, sharper case than a
        // transient read failure — the check will NEVER run for this batch
        // until one exists, not just this once.
        b.claimCheck = b.issue
          ? `claim check unavailable (${c.why}) — relying on in-flight rows only`
          : `no board card for ${b.batch} — no lease could be checked; add its issue number to ` +
            `${shownRoot()}/board.json once one exists, or rely on in-flight rows only`;
        keep(b);
      } else if (c?.informal) {
        b.claimCheck = `issue #${b.issue} carries an informal claim (no team.mjs lease) — VERIFY before taking it: "${c.why}"`;
        keep(b);
      } else if (c) {
        skipped.push({
          ...b,
          busy: true,
          busyWhy: "leased",
          why: `claimed by ${c.id} until ${c.leaseUntil.toISOString()}`,
        });
      } else {
        keep(b);
      }
    }
    candidates.length = 0;
    candidates.push(...still);
  }

  // The batches that are already being worked are NOT deleted from the problem:
  // they occupy wave 1 and keep their hard conflicts, so a candidate that shares
  // a non-hub file with one of them is pushed past wave 1 instead of being
  // handed to a second agent.
  const conflicts = batchConflicts(hubThreshold);
  const busy = skipped.filter((s) => s.busy).map((s) => s.batch);
  // Which KIND of busy each holder is — a local in-flight row, or a remote
  // team.mjs lease — so the blocked reason below can say which, instead of
  // hardcoding "in-flight" for a holder that may not have one at all.
  const busyKind = new Map(skipped.filter((s) => s.busy).map((s) => [s.batch, s.busyWhy]));
  const waves = computeWaves(candidates, conflicts, cap, busy);
  const blocked = candidates
    .filter((b) => b.blockedBy?.length)
    .map((b) => {
      const files = [
        ...new Set(b.blockedBy.flatMap((o) => [...(conflicts.get(b.batch)?.get(o) ?? [])])),
      ];
      const holders = b.blockedBy
        .map((o) => `${busyKind.get(o) === "leased" ? "leased" : "in-flight"} ${o}`)
        .join(", ");
      return {
        batch: b.batch,
        blockedBy: b.blockedBy,
        files,
        why:
          `blocked by ${holders} — shares ` +
          `${files.slice(0, 2).join(", ")}${files.length > 2 ? ` (+${files.length - 2} more)` : ""}`,
      };
    });
  return { waves, parked, skipped, blocked, busy, cap, hubThreshold };
}

const claimHint = (b) => `node scripts/team/team.mjs claim ${b.issue ?? "<issue#>"}`;

// The dispatcher's selector. Returns the next BATCH an agent may take, because a
// batch — not a single bug — is what the board card, the pipeline folder and the
// PR are all scoped to. It returns the head of WAVE 1, not the head of a
// severity sort: the top of a severity sort routinely hard-conflicts with the
// batch someone else is already in.
cmds.next = (args) => {
  const { waves, parked, skipped, blocked, busy, cap, hubThreshold } = selectBatches(args);
  const wave1 = waves[0] ?? [];

  if (args.includes("--json")) {
    // `next` is the ONE place that names a head at all — the text path
    // treats wave1[0] as "the next batch" and the rest as "safe to run
    // alongside it", but --json used to hand back only `eligible` (the
    // WHOLE wave, un-headed) with no `cap`/`hubThreshold` a consumer could
    // use to tell what schedule produced it. Now self-describing, matching
    // `waves --json`'s shape plus the named head.
    console.log(
      JSON.stringify(
        {
          next: wave1[0] ?? null,
          alongside: wave1.slice(1),
          eligible: wave1,
          waves,
          parked,
          skipped,
          // Candidates a batch already being worked pushed past wave 1, and the
          // batches doing the pushing. Without these a consumer sees a shorter
          // wave 1 and no reason for it.
          blocked,
          busy,
          cap,
          hubThreshold,
        },
        null,
        2,
      ),
    );
    return;
  }

  if (!wave1.length) {
    console.log(
      "No batch is available right now — every batch with workable rows is parked by the " +
        `carve-out, claimed, in-flight, or held out of wave 1 by one of the ${busy.length} ` +
        `batch(es) already being worked (agent cap ${cap}).`,
    );
  } else {
    const top = wave1[0];
    console.log(`next agent-safe batch: ${top.batch}${top.issue ? ` (issue #${top.issue})` : ""}`);
    console.log(`  ${top.bugs.length} workable bug(s), worst severity ${worstSeverity(top)}`);
    for (const b of top.bugs)
      console.log(`    ${b.id.padEnd(5)} ${String(b.severity).padEnd(8)} ${b.title.slice(0, 76)}`);
    if (top.claimCheck) console.log(`  ⚠ ${top.claimCheck}`);
    if (wave1.length > 1) {
      // Each alongside batch gets its OWN claimCheck line — this used to be
      // consulted for `top` alone, so a batch whose claim check failed
      // identically to the head's was still listed as "safe to run
      // alongside it" with no warning at all (`waves` already does this
      // per-batch; `next`'s text path did not).
      console.log(`  safe to run alongside it (same wave, no shared non-hub file):`);
      for (const b of wave1.slice(1)) {
        console.log(`    ${b.batch}`);
        if (b.claimCheck) console.log(`      ⚠ ${b.claimCheck}`);
      }
    }
    console.log(`\n  claim it:  ${claimHint(top)}`);
  }

  // `blocked` belongs in THIS list: `next` only ever offers wave 1, so a batch a
  // busy neighbour pushed to a later wave is skipped as far as this command is
  // concerned — and saying nothing about it is what let `next` propose F11 while
  // a live lease on F12 was editing the same two web files.
  if (skipped.length || blocked.length) {
    console.log(`\nskipped (${skipped.length + blocked.length}):`);
    for (const b of skipped) console.log(`    ${String(b.batch).padEnd(4)}  ${b.why}`);
    for (const b of blocked) console.log(`    ${String(b.batch).padEnd(4)}  ${b.why}`);
  }

  if (parked.length) {
    console.log(`\nparked for owner review (${parked.length} batch(es) trip the carve-out):`);
    for (const b of parked) {
      const why = [
        ...new Set(b.sensitive.flatMap((x) => x.sensitiveFor ?? classify(x).reasons)),
      ].join(", ");
      console.log(
        `    ${b.batch}  ${String(b.sensitive.length).padStart(2)}/${b.bugs.length} sensitive  (${why})`,
      );
    }
  }
};

// The schedule `deps` stopped one step short of. `deps` reports which batches
// conflict; this answers the question that was actually being asked — what can
// four agents run RIGHT NOW, and what has to wait for them.
cmds.waves = (args) => {
  const { waves, parked, skipped, blocked, busy, cap, hubThreshold } = selectBatches(args);
  const blockedBy = new Map(blocked.map((b) => [b.batch, b]));
  if (args.includes("--json")) {
    console.log(
      JSON.stringify({ waves, parked, skipped, blocked, busy, cap, hubThreshold }, null, 2),
    );
    return;
  }
  console.log(
    `Waves — greedy colouring of the batch hard-conflict graph (hub threshold ${hubThreshold}), ` +
      `capped at ${cap} concurrent batches, worst severity first.\n`,
  );
  // Batches already being worked are not listed as picks, but they hold a slot
  // of the cap and their hard conflicts still push candidates into later waves.
  // Saying so is the difference between a short wave 1 and an unexplained one.
  if (busy.length)
    console.log(
      `  wave 1 already holds ${busy.length} batch(es) being worked (${busy.join(" ")}) — ` +
        `they occupy the cap and keep their conflicts.\n`,
    );
  if (!waves.length) console.log("  nothing available to schedule.");
  waves.forEach((w, i) => {
    console.log(`wave ${i + 1}`);
    for (const b of w) {
      console.log(
        `    ${b.batch.padEnd(4)} ${String(b.bugs.length).padStart(2)} bug(s)  ` +
          `worst ${worstSeverity(b).padEnd(8)} ${b.issue ? `#${b.issue}` : "  —  "}  ${claimHint(b)}`,
      );
      if (b.claimCheck) console.log(`         ⚠ ${b.claimCheck}`);
      // A later wave is a CONSEQUENCE, not an explanation. Name the batch
      // already being worked that holds this one back.
      const held = blockedBy.get(b.batch);
      if (held) console.log(`         ⚠ ${held.why}`);
    }
  });
  if (skipped.length) {
    console.log(`\nnot scheduled (${skipped.length}):`);
    for (const b of skipped) console.log(`    ${String(b.batch).padEnd(4)}  ${b.why}`);
  }
  if (parked.length)
    console.log(
      `\nparked by the carve-out (plan only, never fixed unattended): ` +
        parked.map((b) => b.batch).join(" "),
    );
};

cmds.list = (args) => {
  const state = readState();
  let rows = readCatalogue();
  if (args.includes("--open"))
    rows = rows.filter((r) => (state.get(r.id)?.state ?? "queued") === "queued");
  if (args.includes("--sensitive")) rows = rows.filter((r) => r.sensitive ?? classify(r).sensitive);
  const batch = normBatch(flag(args, "batch"), { optional: true });
  if (batch) rows = rows.filter((r) => r.batch === batch);
  // AND-filter, same as --open/--sensitive/--batch above — a row must carry
  // EVERY tag named on the command line, not merely one of them (there is
  // only ever one --tag value here in practice, but the AND semantics still
  // apply if more than one is given).
  const tagFilter = normalizeTags(flags(args, "tag"));
  if (tagFilter.length)
    rows = rows.filter((r) => tagFilter.every((t) => (r.tags ?? []).includes(t)));
  rows.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 4) - (SEVERITY_RANK[b.severity] ?? 4));
  for (const r of rows) {
    const st = state.get(r.id)?.state ?? "—";
    const mark = r.sensitive ? "!" : " ";
    const tagSuffix = r.tags?.length ? ` [${r.tags.join(",")}]` : "";
    console.log(
      `${r.id.padEnd(5)} ${String(r.severity).padEnd(8)} ${String(r.batch ?? "—").padEnd(5)} ${st.padEnd(10)} ${mark} ${r.title.slice(0, 70)}${tagSuffix}`,
    );
  }
  console.log(`\n${rows.length} row(s).`);
};

cmds.stats = () => {
  const catalogue = readCatalogue();
  const state = readState();
  const bySeverity = {};
  const byState = {};
  const byTag = {};
  let sensitive = 0;
  for (const r of catalogue) {
    bySeverity[r.severity] = (bySeverity[r.severity] || 0) + 1;
    const st = state.get(r.id)?.state ?? "uncampaigned";
    byState[st] = (byState[st] || 0) + 1;
    if (r.sensitive ?? classify(r).sensitive) sensitive++;
    for (const t of r.tags ?? []) byTag[t] = (byTag[t] || 0) + 1;
  }
  console.log(`catalogue : ${catalogue.length} bug(s)`);
  console.log(`severity  : ${JSON.stringify(bySeverity)}`);
  console.log(`state     : ${JSON.stringify(byState)}`);
  console.log(`tags      : ${JSON.stringify(byTag)}`);
  console.log(`carve-out : ${sensitive} sensitive / ${catalogue.length - sensitive} agent-safe`);
};

// ── the per-bug record ────────────────────────────────────────────────────
// One markdown file per bug, at `<register>/bugs/B###.md`. This is the
// Jira-card equivalent and it is deliberately a FILE, not a row:
//   * an agent tackling B129 reads ~1 KB, not a 200-row catalogue or a 614 KB
//     HTML — the single biggest token lever in the whole loop;
//   * `git log -p` on one file IS that bug's audit trail, for free;
//   * a human can open, read and edit exactly one bug.
// The narrative sections are written by the analysis pass; the front matter and
// the History log are DERIVED and refreshed by `sync`, so the record cannot
// drift from the proof ledger the way the board did.
const RECORD_DIR = () => join(rootDir(), "bugs");
const recordPath = (id) => join(RECORD_DIR(), `${id}.md`);
const SECTIONS = [
  "Summary",
  "What this feature is for",
  "Root cause",
  "User impact",
  "Fix approach and UX",
  "Test plan",
];
const UNANALYSED = "_Not yet analysed._";

function parseRecord(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(text);
  if (!m) {
    // A file that opens with the delimiter but doesn't match at all (was: any
    // CRLF-terminated record, since the old regex was LF-only) used to be
    // returned whole as the body, and a subsequent write baked a SECOND
    // front-matter block on top of the first rather than reporting anything.
    if (/^---\r?\n/.test(text))
      fail(
        "record opens with '---' but does not parse as front matter + body — inspect it by hand",
      );
    return { front: {}, body: text };
  }
  const front = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z][\w]*):\s*(.*)$/.exec(line);
    if (!kv) continue;
    let v = kv[2] === "" ? null : kv[2];
    // A field whose value is a JSON array (`tags: ["a","b"]`, written by
    // renderFront below) round-trips back to a real array here — every other
    // field stays a plain string, this is the only shape front matter uses
    // for a list-valued field.
    if (typeof v === "string" && v.startsWith("[") && v.endsWith("]")) {
      try {
        v = JSON.parse(v);
      } catch {
        /* not actually JSON — keep it as the literal string */
      }
    }
    front[kv[1]] = v;
  }
  return { front, body: m[2] };
}

// B453: the committed convention for a list-valued field is JSON with a
// space after each comma (`["audit-2026-06", "security"]`) — every hand-
// filed record and #704's original writer used it. Plain `JSON.stringify(v)`
// omits that space, so every `sync`/`tag`/`file --tag` touching an existing
// record silently rewrote its tags to the no-space form, and the NEXT run
// (by a different session, or the same one) saw that as drift and rewrote it
// back — phantom churn with no real change either way (#780 had to hand-
// normalise five records back to the space form after exactly this).
// Stringifying each element separately and joining with ", " (rather than
// `JSON.stringify(v).replace(/,/g, ", ")`) keeps this correct even if an
// element's own string content ever contained a comma.
const renderArray = (v) => `[${v.map((x) => JSON.stringify(x)).join(", ")}]`;

const renderFront = (front) =>
  "---\n" +
  Object.entries(front)
    .map(([k, v]) =>
      v === null || v === undefined || v === ""
        ? `${k}:`
        : Array.isArray(v)
          ? `${k}: ${renderArray(v)}`
          : `${k}: ${v}`,
    )
    .join("\n") +
  "\n---\n";

// B1559: on Windows, opening a record in the instant another writer renames over it fails with
// EPERM (the old file is delete-pending). That is a wait, not an error: retry briefly.
const WIN_BUSY = ["EPERM", "EACCES", "EBUSY"];
function readFileRetry(p, enc) {
  for (let attempt = 1; ; attempt++) {
    try {
      return readFileSync(p, enc);
    } catch (e) {
      if (attempt < 6 && WIN_BUSY.includes(e.code)) sleepSync(25 * attempt);
      else throw e;
    }
  }
}

/** B1559: replace <p> whole: write a temp file beside it, rename it over <p> (retried while busy). */
function writeFileAtomic(p, text) {
  const tmp = `${p}.${process.pid}.${createHash("sha1").update(`${Math.random()}`).digest("hex").slice(0, 8)}.tmp`;
  writeFileSync(tmp, text);
  for (let attempt = 1; ; attempt++) {
    try {
      return renameSync(tmp, p);
    } catch (e) {
      // Windows: a scanner or another reader briefly holding the file refuses the rename.
      if (attempt < 6 && WIN_BUSY.includes(e.code)) sleepSync(25 * attempt);
      else {
        rmSync(tmp, { force: true });
        throw e;
      }
    }
  }
}

// B1559: writeFileAtomic's temp files are `<file>.<pid>.<8 hex>.tmp` beside their target. A writer
// killed between the temp write and the rename leaves one behind, untracked under the register
// prefix, where clone mode's dirty guard would refuse every later register write. Each run removes
// the ones whose writer is gone; a live writer's (mid-rename right now) is never touched, and an
// unreadable directory or a failed delete is left for the next run.
const STRAY_TMP_RE = /\.(\d+)\.[0-9a-f]{8}\.tmp$/;
function sweepStrayTemps() {
  for (const dir of new Set([rootDir(), RECORD_DIR(), STATUS_DIR(), dirname(syncStatePath())])) {
    let names = [];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const n of names) {
      const m = STRAY_TMP_RE.exec(n);
      if (!m || pidAlive(Number(m[1])) !== false) continue;
      try {
        rmSync(join(dir, n), { force: true });
      } catch {
        /* the next run retries */
      }
    }
  }
}

const readRecord = (id) =>
  existsSync(recordPath(id)) ? parseRecord(readFileRetry(recordPath(id), "utf8")) : null;

// Every writer refreshes the body's baked-in header line itself, from the
// SAME front matter it is writing — a caller cannot forget it. Before this,
// only `sync` ever called refreshHeaderLine, so `reopen`/`prove`/`discharge`/
// `claim`/`release`/`tier` left the visible "**Location** ... **State** ..."
// line stale until the next Gate-4 sync happened to touch the same bug —
// `show`/`brief` render the body, so an agent reading between the write and
// that sync saw a superseded state.
//
// B1559: a record is replaced whole or not at all. The text goes to a temp file beside it and is
// renamed over the record, so a concurrent reader sees the old text or the new, never a truncated or
// zero-filled one (truncate-then-write let one Gate 4 sync read another's record as empty, and on
// Windows left zero-filled bodies). Text identical to the disk is not written at all, so a no-op sync
// touches nothing. Returns true when it wrote.
function writeRecord(id, front, body) {
  mkdirSync(RECORD_DIR(), { recursive: true });
  const p = recordPath(id);
  const text = renderFront(front) + refreshHeaderLine(body, front);
  if (existsSync(p) && readFileRetry(p, "utf8") === text) return false;
  writeFileAtomic(p, text);
  return true;
}

/** Every `<!--key-->` History anchor present in a body — its identity set. */
const historyAnchors = (body) => new Set([...body.matchAll(/<!--([^>]+)-->/g)].map((m) => m[1]));

// B470: a record's body was found re-rendered from scratch and its History
// wiped (2,891B -> 351B) by a `sync` run against unknown local
// registry/ledger state in a lane worktree — stop.mjs now keeps `sync` out
// of lane worktrees entirely (the root-cause fix), but the write path itself
// stays a second, independent line of defence: it re-reads the file fresh
// right here rather than trusting a `before` a caller captured earlier in
// its own run (which could itself already be stale/racing), and refuses the
// WHOLE write — front matter included — if the new body is shorter than
// what is actually on disk, or drops any History anchor the disk currently
// carries. A refusal is always loud, on stderr, regardless of `--quiet` —
// masking a would-be data-loss write as a quiet no-op is worse than noise.
function safeWriteRecord(id, front, body) {
  // B1559: a record that is on disk but empty or zero-filled is a torn write (another writer
  // mid-truncate, or a crash), never a real record: writing over it would stamp fresh front matter on
  // a lost body and hide the damage. Refuse and name it; git holds the real text.
  if (existsSync(recordPath(id))) {
    const raw = readFileRetry(recordPath(id));
    if (raw.includes(0) || raw.toString("utf8").trim() === "") {
      process.stderr.write(
        `sync: REFUSED to write ${id} — the record on disk is ${raw.length ? "zero-filled" : "empty"} ` +
          `(a torn write); restore it from git. Record left untouched.\n`,
      );
      return false;
    }
  }
  const onDisk = readRecord(id);
  if (onDisk) {
    if (body.length < onDisk.body.length) {
      process.stderr.write(
        `sync: REFUSED to write ${id} — new body (${body.length}B) is shorter than the ` +
          `${onDisk.body.length}B on disk. Record left untouched.\n`,
      );
      return false;
    }
    const diskAnchors = historyAnchors(onDisk.body);
    const newAnchors = historyAnchors(body);
    for (const a of diskAnchors) {
      if (!newAnchors.has(a)) {
        process.stderr.write(
          `sync: REFUSED to write ${id} — new body drops History anchor <!--${a}-->. ` +
            `Record left untouched.\n`,
        );
        return false;
      }
    }
  }
  writeRecord(id, front, body);
  return true;
}

// History is append-only and deduped on `key` — so sync is idempotent and can
// run from a hook on every turn without growing the file.
//
// ⚠️ Dedupe-on-key is correct ONLY for events whose key already identifies the
// occurrence (a commit sha). For a STATE event it silently swallows a repeat:
// a bug that goes done → queued → done carries `<!--state-done-->` from the
// first pass, so the second `done` is a no-op — and sync reported it as
// recorded anyway. Use `appendEvent` for anything that can legitimately recur.
function appendHistory(body, key, event, detail) {
  if (body.includes(`<!--${key}-->`)) return body;
  // Strip HTML comment delimiters from arbitrary caller text — most often a
  // raw commit subject. Left in, a literal `<!--...-->` lands in the body
  // and pre-occupies a dedupe marker, silently swallowing a later GENUINE
  // event that happens to share that marker; a subject carrying a bare
  // `-->` corrupts the marker beside it too. Done AFTER whitespace is
  // collapsed, so a marker split across a line break is still caught.
  const cleanDetail = String(detail)
    .replace(/\s+/g, " ")
    .trim()
    .replace(/<!--|-->/g, "");
  const core = `**${event}** · ${cleanDetail}`;
  // A hand-stripped marker leaves the visible line behind with no trailing
  // `<!--...-->` at all. If that line — by its stable event+detail text, not
  // the DATE prefix, since a healing --rescan can run on a different day
  // than the original write — is already present without a marker, this is
  // a heal, not a new occurrence: appending would duplicate the visible line.
  const hasMarkerlessLine = body
    .split("\n")
    .some(
      (l) => l.trim().startsWith("- ") && l.includes(core) && !/<!--[^>]*-->\s*$/.test(l.trim()),
    );
  if (hasMarkerlessLine) return body;
  const line = `- ${new Date().toISOString().slice(0, 10)} · ${core} <!--${key}-->`;
  return body.includes("## History")
    ? `${body.replace(/\s*$/, "")}\n${line}\n`
    : `${body}\n## History\n\n${line}\n`;
}

// The occurrence discriminator. `base` identifies the KIND of event (plus its
// natural discriminator — a PR number, a date, a from→to pair); this appends
// `#2`, `#3`, … when that base has already been logged, so a revisited state
// always produces a new line instead of vanishing.
function uniqueHistoryKey(body, base) {
  if (!body.includes(`<!--${base}-->`)) return base;
  let n = 2;
  while (body.includes(`<!--${base}#${n}-->`)) n++;
  return `${base}#${n}`;
}

// Append an event that MAY legitimately recur, and assert it landed. Callers
// of this are all guarded by a real comparison (the ledger state differs from
// the record's, `move` refuses from===to, `tier` refuses a no-op), so a
// no-change return here is a defect, never a benign dedupe — fail loudly
// rather than report an event the record does not carry (L-067).
function appendEvent(body, base, event, detail) {
  const next = appendHistory(body, uniqueHistoryKey(body, base), event, detail);
  if (next === body)
    fail(
      `history append for "${base}" produced no change — refusing to report an event the record does not carry`,
    );
  return next;
}

const today = () => new Date().toISOString().slice(0, 10);

// The single helper for replacing one named "## Section" block's content.
// `cmds.note` and the self-test both call this — never two copies of the
// regex, which is exactly how a regression in the shipped writer went
// uncaught (the self-test asserted against its own hand-built copy).
// Bounded by the next heading OF ANY KIND (or end of string), never a specific
// heading name — an anchor bound to one fixed next-heading deletes every
// section in between when a different heading actually comes next.
function replaceSection(body, sectionName, text) {
  const rx = new RegExp(`(## ${sectionName}\\n\\n)([\\s\\S]*?)(?=\\n## |$)`);
  if (!rx.test(body)) return null;
  // Function replacement, never a string one: a string replacement expands
  // $1 / $& / $` / $' inside the CALLER's text, and analysis prose in a
  // delivery product says "$100" constantly (proved: it shredded B32).
  return body.replace(rx, (_m, heading) => `${heading}${text}\n`);
}

// B840: the default way `note --section` writes — APPEND under what is already there (blank line
// between), so a second analyst never destroys the first one's text. A section that is still the
// placeholder (or empty) has nothing to keep, so it is replaced. Built on replaceSection so the
// heading-bounded regex and the $-safe replacement live in exactly one place.
function appendToSection(body, sectionName, text) {
  const rx = new RegExp(`## ${sectionName}\\n\\n([\\s\\S]*?)(?=\\n## |$)`);
  const m = rx.exec(body);
  if (!m) return null;
  const existing = m[1].replace(/\s+$/, "");
  if (existing === "" || existing === UNANALYSED) return replaceSection(body, sectionName, text);
  return replaceSection(body, sectionName, `${existing}\n\n${text}`);
}

const frontFor = (bug, st) => ({
  id: bug.id,
  title: bug.title,
  location: bug.location,
  severity: bug.severity,
  batch: st?.batch ?? bug.batch ?? null,
  tier: st?.tier ?? null,
  state: st?.state ?? "uncampaigned",
  // Only a state that actually carries a proof shows one. `reopen` CLEARS the
  // ledger's proof, and a state-only rule (`!== "queued"`) would have let the
  // very next `sync` resurrect the token it had just erased — the record would
  // claim a proof its own ledger row does not have.
  proof: st?.proof ? `REG-${bug.id}` : null,
  sensitive: bug.sensitive ?? classify(bug).sensitive,
  sensitiveFor: (bug.sensitiveFor ?? classify(bug).reasons).join(",") || null,
  closed: st && ["done", "already-fixed"].includes(st.state) ? "yes" : null,
});

// The single machine-generated summary line under the H1 title. Rendered from
// front matter so it can be REGENERATED on every refresh instead of drifting
// forever — a record's body used to bake this in once at creation and never
// touch it again, so B32 still read "Batch F11" and B211 still read "State
// uncampaigned" long after their ledger rows moved on.
const renderHeaderLine = (front) =>
  `**Location** \`${front.location}\` · **Severity** ${front.severity}` +
  `${front.batch ? ` · **Batch** ${front.batch}` : ""} · **State** ${front.state}`;

// Delimited and machine-generated: find the line by its fixed "**Location**"
// prefix (never by matching the surrounding title, which can contain anything)
// and rewrite it wholesale. A record with no such line yet is left alone.
function refreshHeaderLine(body, front) {
  if (!/^\*\*Location\*\*.*$/m.test(body)) return body;
  return body.replace(/^\*\*Location\*\*.*$/m, () => renderHeaderLine(front));
}

// Create records that do not exist yet; refresh derived front matter on ones
// that do. NEVER touches a narrative section — analysis is expensive and a
// refresh must not be able to destroy it.
cmds.expand = () => {
  const catalogue = readCatalogue();
  if (!catalogue.length) fail("catalogue is empty — run `import` first");
  const state = readState();
  let created = 0;
  let refreshed = 0;

  for (const bug of catalogue) {
    const st = state.get(bug.id);
    const front = frontFor(bug, st);
    const existing = readRecord(bug.id);

    if (!existing) {
      let body =
        `\n# ${bug.id} · ${bug.title}\n\n` +
        `${renderHeaderLine(front)}\n\n` +
        SECTIONS.map((s) => `## ${s}\n\n${UNANALYSED}\n`).join("\n") +
        // A filed bug's own description is the only substantive text about it
        // until analysis lands — carry it into the body, the same section name
        // `enrich` uses for register imports, so it is never stranded in the
        // catalogue alone (a documented `index` run used to destroy it).
        (bug.source === "filed" && bug.symptom
          ? `\n## Reported evidence\n\n${bug.symptom}\n`
          : "") +
        `\n## History\n`;
      // Provenance must say what actually happened — a bug created via
      // `bugs.mjs file` was never "imported from the register", and that false
      // line was baked into every filed bug's History (B211 onward).
      body = appendHistory(
        body,
        `filed`,
        "filed",
        bug.source === "filed"
          ? "filed directly via `bugs.mjs file`"
          : `imported from the register (${bug.register})`,
      );
      if (st) body = appendHistory(body, `batch-${st.batch}`, "batched", `assigned to ${st.batch}`);
      if (st && st.state !== "queued")
        body = appendHistory(
          body,
          `state-${st.state}`,
          st.state,
          st.pr ? `PR #${st.pr}` : "recorded in the proof ledger",
        );
      writeRecord(bug.id, front, body);
      created++;
    } else {
      // writeRecord refreshes the header line itself now — no need to do it
      // here first.
      writeRecord(bug.id, { ...existing.front, ...front }, existing.body);
      refreshed++;
    }
  }
  console.log(`records: ${created} created, ${refreshed} refreshed, in ${RECORD_DIR()}/`);
};

// ── the commit scanner: a deliberately WEAK signal ────────────────────────
// ⚠️ Automatic tracking is NOT delivered by commit archaeology, and this file
// should never be read as claiming it is. Measured on this repo: of 101 `fix:`
// commits, 4 name a B-id, 12 name a batch, and 85 name neither. What makes
// tracking automatic is that `prove` / `discharge` are the non-negotiable LAST
// STEP of a fix — the ledger moves, and `sync` derives the record from it. The
// scanner only catches commits that happen to describe themselves, so:
//   * it matches a bare `B###` token (normalised, so "B4" finds "B04"), which
//     also matches unrelated tokens — a weak signal, recorded as one;
//   * it matches the house convention `fix(area): … (F10)` and fans that event
//     out to every id in F10's shard, because the batch is what commits name;
//   * it is ANCHORED, not windowed. `--max-count=400` was a rolling window: an
//     event that scrolled past 400 commits before a sync ran was unrecoverable.
//     The last-synced sha is persisted instead, so nothing can scroll away.
//
// The anchor file is machine-local and gitignored (`.campaign/`), NOT tracked:
// HEAD moves on every commit, and Gate 4 runs `sync` every turn, so a tracked
// anchor would leave the tree permanently dirty and conflict across the eight
// live worktrees. A fresh clone therefore has no anchor — and the FIRST run
// only anchors, it does not re-derive history, because the records committed in
// git already carry theirs. `--rescan` forces the bounded first-run window.
//
// Branch scope is intentional: `git log` walks this worktree's HEAD, which is
// the branch whose records are being written.
//
// It is anchored on REPO_ROOT, never on the register or the cwd: the register may live outside
// this tree (B1-c) and BUGS_ROOT is only a fixture seam, so neither may decide where machine-local
// state is written. A fixture that runs `sync` sets BUGS_SYNC_STATE itself.
const SYNC_STATE = syncStatePath;

const git = (cmd, extra = {}) =>
  execSync(cmd, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    env: scrubbedGitEnv(),
    ...extra,
  });
// The sync scan only (claimId and resolveCloseSha keep the process cwd). Clone mode scans routeflow's
// origin/master in REPO_ROOT, capped like every register git call; tracked mode scans HEAD with no
// timeout. No sync git call ever prompts (GCM_INTERACTIVE: a credential-manager GUI ignores
// GIT_TERMINAL_PROMPT).
const syncRef = () => (registryMode() === "clone" ? "refs/remotes/origin/master" : "HEAD");
const syncGit = (cmd, extra = {}) =>
  git(cmd, {
    cwd: syncRepoOverride() || (registryMode() === "clone" ? REPO_ROOT : undefined),
    env: { ...scrubbedGitEnv(), GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" },
    ...(registryMode() === "clone" ? { timeout: REGISTRY_GIT_TIMEOUT_MS } : {}),
    ...extra,
  });

function readSyncState() {
  const p = SYNC_STATE();
  if (!existsSync(p)) return {};
  try {
    return JSON.parse(readFileRetry(p, "utf8"));
  } catch (e) {
    return fail(`malformed sync anchor at ${p} — ${e.message} (delete it to re-anchor)`);
  }
}

// Reads back and asserts, like every other write path here (L-067): an anchor
// that silently fails to advance re-scans the same range forever. Written whole (B1559): Gate 4 syncs
// in one tree share this anchor, and a truncate-then-write made a concurrent reader fail "malformed".
function writeSyncState(lastSha) {
  const p = SYNC_STATE();
  mkdirSync(dirname(p), { recursive: true });
  writeFileAtomic(p, JSON.stringify({ lastSha, at: new Date().toISOString() }, null, 2) + "\n");
  if (readSyncState().lastSha !== lastSha) fail(`sync anchor write did not land at ${p}`);
}

// One git pass for every bug, not one per bug: 210 `git log --grep` calls would
// dominate the runtime of a hook that fires on every turn.
function commitMentions(state, args, known = new Set(state.keys())) {
  const mentions = new Map();
  const rescan = args.includes("--rescan");
  let head;
  try {
    if (registryMode() === "clone")
      try {
        syncGit("git fetch origin master");
      } catch (e) {
        console.error(`sync: fetch failed, scanning the local origin/master — ${firstLine(e)}`);
      }
    head = syncGit(`git rev-parse ${syncRef()}`).trim();
  } catch (e) {
    // No git (a tarball, a broken PATH) is not a reason to lose the ledger half
    // of the sync — say so and carry on. Nothing to anchor either.
    return { mentions, head: null, note: `git unavailable, commit scan skipped — ${firstLine(e)}` };
  }

  const prev = readSyncState().lastSha;
  // A sha that git no longer knows (rebased away, a different clone) must not
  // abort the scan — fall back to the bounded window.
  const anchored = prev && !rescan && isCommit(prev, syncGit) ? prev : null;
  if (!anchored && !rescan) {
    // Nothing is scanned in THIS branch — there is no per-record loop for the
    // anchor to race against, so it is safe (and necessary: a first run must
    // not silently re-derive the same unbounded window forever) to persist
    // it right here, synchronously.
    writeSyncState(head);
    return {
      mentions,
      head,
      // These two notes mean "a commit range was NEVER scanned" — the one
      // case a quiet hook must not go silent on. `unscanned` lets cmds.sync
      // route them to stderr unconditionally, regardless of --quiet.
      unscanned: true,
      note: prev
        ? `anchor ${prev.slice(0, 8)} is unknown to git — re-anchored at ${head.slice(0, 8)}, no scan`
        : `first run — anchored at ${head.slice(0, 8)}; commit history is not re-derived (use --rescan to force)`,
    };
  }
  const spec = anchored
    ? `${anchored}..${syncRef()}`
    : `--max-count=${FIRST_RUN_WINDOW} ${syncRef()}`;

  let log;
  try {
    log = syncGit(`git log --format=%H%x09%s ${spec}`);
  } catch (e) {
    // The scan itself failed — nothing was derived for this range, so the
    // anchor must not move either, or the range is silently skipped forever.
    return { mentions, head: null, note: `commit scan failed (${spec}) — ${firstLine(e)}` };
  }

  const { mentions: scanned, commits } = parseMentions(log, state, known);
  // The anchor is RETURNED, not persisted here. A mid-run failure in the
  // per-record loop that consumes `mentions` (cmds.sync, below) must not have
  // already moved past events that loop never got to write — the anchor used
  // to advance right here, before a single record was touched, so a bug that
  // crashed the loop lost every event destined for a bug processed AFTER it,
  // permanently (the next run's anchor already sat past them). Only
  // `cmds.sync`, once every record has actually been written, persists it.
  return {
    mentions: scanned,
    head,
    note: commits
      ? // Only a REAL sha gets truncated to 8 chars — the literal fallback
        // "the window" is not a sha, and `.slice(0, 8)`'d it into the
        // unreadable "the wind".
        `scanned ${commits} commit(s) since ${anchored ? anchored.slice(0, 8) : "the window"}`
      : null,
  };
}

// B1599: a subject token counts only when it IS a register id as written ("B3" is not "B03": the
// "UX guide B3" commits named a guide's own numbering and attached to the old B03 record), and never
// inside a "guide B3, B12" list or as a part label ("B1-b1a"). A typo or a future id is not in
// `known`, so it attaches nowhere.
const GUIDE_LIST_RE = /\bguide\s+B\d{1,4}(?:\s*(?:,|and|&)\s*B\d{1,4})*/gi;
const BUG_TOKEN_RE = /\bB\d{1,4}\b(?!-[a-z])/g;
function mentionTokens(subject, known) {
  const tokens = subject.replace(GUIDE_LIST_RE, " ").match(BUG_TOKEN_RE) ?? [];
  return new Set(tokens.filter((t) => known.has(t)));
}

// Pure, so the self-test can drive the fan-out from a fixture log instead of
// whatever this worktree's history happens to contain. `known`: the register's ids as written.
function parseMentions(log, state, known = new Set(state.keys())) {
  const mentions = new Map();
  const idsInShard = new Map();
  for (const [id, row] of state) {
    if (!row.batch) continue;
    if (!idsInShard.has(row.batch)) idsInShard.set(row.batch, []);
    idsInShard.get(row.batch).push(id);
  }

  const add = (id, hit) => {
    if (!mentions.has(id)) mentions.set(id, []);
    mentions.get(id).push(hit);
  };

  let commits = 0;
  for (const line of log.split("\n").filter(Boolean)) {
    // Split on the FIRST tab only — a subject containing its own tab
    // character used to truncate the scanned subject there, losing every id
    // that came after it.
    const tabAt = line.indexOf("\t");
    const sha = tabAt === -1 ? line : line.slice(0, tabAt);
    const subject = tabAt === -1 ? "" : line.slice(tabAt + 1);
    commits++;
    const short = sha.slice(0, 8);
    // Bug ids first: when a commit names both, the bug-id detail is the one
    // that lands (both share the `commit-<sha>` marker, first write wins).
    for (const id of mentionTokens(subject, known))
      add(id, { sha: short, detail: `\`${short}\` ${subject}` });
    for (const m of new Set([...subject.matchAll(/\(F(\d{2})\)/g)].map((x) => `F${x[1]}`)))
      for (const id of idsInShard.get(m) ?? [])
        add(id, { sha: short, detail: `\`${short}\` ${subject} — matched via batch ${m}` });
  }
  return { mentions, commits };
}

const firstLine = (e) => String(e.message ?? e).split("\n")[0];
const isCommit = (sha, run = git) => {
  try {
    return run(`git cat-file -t ${sha}`).trim() === "commit";
  } catch {
    return false;
  }
};

// The automatic half. Derives history events from the two sources that already
// move on their own — the proof ledger and git — and appends any the record has
// not recorded yet. Idempotent, so it is safe to run from a hook every turn.
cmds.sync = (args) => {
  // Unknown flags used to fall through silently to the writing path below
  // (`sync --check` typo'd as `--chek` ran a full sync and exited 0) — now a
  // load-bearing hazard for `--check`, which is the pre-push gate: refuse
  // before any read rather than let a typo masquerade as a clean guard.
  const known = new Set(["--quiet", "--rescan", "--check"]);
  const unknown = args.filter((a) => a.startsWith("--") && !known.has(a));
  if (unknown.length)
    fail(
      `sync: unknown flag(s) ${unknown.join(", ")} — usage: sync [--quiet] [--rescan] [--check]`,
    );

  const { catalogue, state } = readSnapshotLocked();
  const quiet = args.includes("--quiet");
  const check = args.includes("--check");
  const events = [];

  // Read-only mirror guard (R9): derive the same front matter the write path
  // below derives for every record — but never write it, and never touch the
  // commit scan or the sync anchor (commitMentions' first-run/re-anchor branch
  // persists the anchor itself, which a "read-only" check must not trigger
  // either). Any record whose derived front matter disagrees with what is on
  // disk means a ledger edit landed without a `sync` to reconcile it — the
  // pre-push self-test runs this against the real tree so that can never reach
  // master silently (L-067's read-back discipline, applied to the whole
  // registry rather than one write).
  if (check) {
    const stale = [];
    let seen = 0;
    for (const bug of catalogue) {
      const rec = readRecord(bug.id);
      if (!rec) continue;
      seen++;
      const st = state.get(bug.id);
      const nextFront = { ...rec.front, ...frontFor(bug, st) };
      // Compare the RENDERED text, not the raw objects: `rec.front` came from
      // parsing front-matter text, so every value on it is a string (or null),
      // while `frontFor` returns typed values (`sensitive` is a real boolean).
      // A raw JSON.stringify comparison flags that type difference as drift on
      // every record, always — `renderFront` is the same serialisation the
      // write path uses, so this asks the only question that matters: would a
      // real `sync` change what is on disk.
      if (renderFront(nextFront) !== renderFront(rec.front)) stale.push(bug.id);
    }
    if (stale.length)
      fail(`sync --check: ${stale.length} record(s) out of date — run sync: ${stale.join(", ")}`);
    console.log(`sync --check: ${seen} record(s) mirror the ledger`);
    return;
  }

  const registerIds = new Set([...catalogue.map((b) => b.id), ...state.keys()]);
  const { mentions, head, note, unscanned } = commitMentions(state, args, registerIds);
  if (note) {
    if (unscanned)
      // Gate 4 (the ONLY place this ever runs unattended) invokes `sync
      // --quiet` — a lost or unknown anchor used to drop the whole
      // unscanned range with ZERO output there. Route it to stderr
      // unconditionally so a quiet caller still sees it.
      process.stderr.write(`sync: ${note}\n`);
    else if (!quiet) console.log(`sync: ${note}`);
  }

  for (const bug of catalogue) {
    const rec = readRecord(bug.id);
    if (!rec) continue;
    const st = state.get(bug.id);
    let body = rec.body;
    const before = body;

    if (st && st.state !== rec.front.state) {
      // Discriminated by the PR when there is one and the date otherwise, then
      // by occurrence — a bug that RETURNS to a state it has held before must
      // log a second line. done → queued → done is a regression and a refix,
      // which is the single most important thing a history can record, and the
      // bare `state-<state>` key swallowed it while sync reported it recorded.
      body = appendEvent(
        body,
        `state-${st.state}-${st.pr ?? today()}`,
        st.state,
        st.pr ? `PR #${st.pr}` : "recorded in the proof ledger",
      );
      events.push(`${bug.id} ${rec.front.state} → ${st.state}`);
    }
    for (const c of mentions.get(bug.id) ?? []) {
      // Compare THIS append's return, not the whole-iteration `before`: `before`
      // is captured once per bug, so as soon as anything in the iteration
      // changed the body every later append reported as new whether it landed
      // or not (the same defect as the state event above, one line down).
      const withCommit = appendHistory(body, `commit-${c.sha}`, "commit", c.detail);
      if (withCommit !== body) events.push(`${bug.id} commit ${c.sha}`);
      body = withCommit;
    }

    const front = frontFor(bug, st);
    const nextFront = { ...rec.front, ...front };
    // Write whenever the DERIVED front matter differs from what the record
    // currently carries — not only when the body text changed. `tier` (and
    // any other ledger-only field with no representation in the header line
    // or History) never touches `body` at all, so gating the write on
    // `body !== before` alone meant a tier move (or any such field) reached
    // the ledger but never the record — this file's own docstring claims the
    // record cannot drift from the ledger, and that was false for exactly
    // this case. writeRecord regenerates the header line itself regardless.
    if (body !== before || JSON.stringify(nextFront) !== JSON.stringify(rec.front))
      safeWriteRecord(bug.id, nextFront, body);
  }

  // Persist the scan anchor LAST, only after every record above has actually
  // been written — a crash partway through the loop must leave the anchor at
  // its PRE-scan position, so the next run re-scans (and this time records)
  // the same range instead of silently skipping it forever. `head` is null
  // when commitMentions already persisted it itself (the first-run/re-anchor
  // branch, which scans nothing so there is nothing to race) or when the
  // scan itself failed outright.
  if (head) writeSyncState(head);

  if (!quiet || events.length) console.log(`sync: recorded ${events.length} new event(s).`);
  for (const e of events.slice(0, 20)) console.log(`  ${e}`);
};

cmds.show = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  if (!BUG_ID_RE.test(typed)) fail("usage: show <B###>");
  const id = resolveId(typed);
  if (!existsSync(recordPath(id))) fail(`no record for ${id} — run \`expand\``);
  process.stdout.write(readFileSync(recordPath(id), "utf8"));
};

// How an analysis agent writes its findings back. `--section` APPENDS to one narrative section
// (a placeholder section is replaced; `--replace` overwrites on purpose); without `--section` the
// text lands as a history note.
cmds.note = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const text = args[1];
  if (!BUG_ID_RE.test(typed) || !text || text.startsWith("--"))
    fail('usage: note <B###> "<text>" [--section "Root cause" [--replace]]');
  const id = resolveId(typed);
  const rec = readRecord(id);
  if (!rec) fail(`no record for ${id} — run \`expand\``);
  const section = flag(args, "section");
  const replace = args.includes("--replace");
  if (replace && !section)
    fail("--replace only applies together with --section (there is no section to replace)");

  if (section) {
    const match = SECTIONS.find((s) => s.toLowerCase() === section.toLowerCase());
    if (!match) fail(`--section must be one of: ${SECTIONS.join(" | ")}`);
    const body = replace
      ? replaceSection(rec.body, match, text)
      : appendToSection(rec.body, match, text);
    if (body === null) fail(`section "${match}" not found in ${id}`);
    writeRecord(id, rec.front, body);
    console.log(`${id}: ${replace ? "replaced" : "appended to"} "${match}".`);
  } else {
    const key = `note-${Date.now()}`;
    writeRecord(id, rec.front, appendHistory(rec.body, key, "note", text));
    console.log(`${id}: history note added.`);
  }
};

// bugs.jsonl is a DERIVED index over the records — regenerate, never hand-edit.
cmds.index = () => {
  if (!existsSync(RECORD_DIR())) fail("no records yet — run `expand`");
  // The read, the rebuild and the write are ONE critical section — this used
  // to rewrite bugs.jsonl wholesale with no lock at all, so a concurrent
  // `file` landing between the read and this write had its brand-new row
  // silently dropped when this rebuild landed second. `index` takes no shard
  // lock, so the ordering rule (catalogue, then shard) is trivially satisfied.
  withCatalogueLock(() => {
    // Preserve every catalogue field this command does not derive from the record
    // front matter (symptom, filedAt, register, source, …) by reading the EXISTING
    // row and spreading the derived keys on top of it, never the other way round.
    // A prior `index` rebuilt a fixed 9-key shape from scratch and silently
    // destroyed the filed symptom, filedAt, and 61 register PR links.
    const priorById = new Map(readCatalogue().map((r) => [r.id, r]));
    const rows = readdirSync(RECORD_DIR())
      .filter((f) => f.endsWith(".md"))
      .map((f) => parseRecord(readFileSync(join(RECORD_DIR(), f), "utf8")).front)
      .map((fm) => ({
        ...(priorById.get(fm.id) ?? {}),
        id: fm.id,
        title: fm.title,
        location: fm.location,
        severity: fm.severity,
        batch: fm.batch,
        // `register` is NOT recomputed here — it means what the register said at
        // import time (or "open" for a bug that never had a prior row at all),
        // and `closed` is a ledger-derived front-matter field, not a register verdict.
        register: priorById.get(fm.id)?.register ?? "open",
        sensitive: fm.sensitive === "true",
        sensitiveFor: fm.sensitiveFor ? fm.sensitiveFor.split(",") : [],
      }));
    writeCatalogue(rows);
    const preserved = rows.filter((r) => priorById.has(r.id)).length;
    console.log(
      `index: rebuilt bugs.jsonl from ${rows.length} record(s) (${preserved} row(s) carried forward prior catalogue fields).`,
    );
  });
};

// ── ledger writes ─────────────────────────────────────────────────────────
// The proof ledger is REPLACE-IN-PLACE, one row per bug id across all shards —
// campaign-check rejects a duplicate id, and appending a second row for the same
// bug is the first thing anyone tries (it cost a full redo during the F07/F10
// discharge). Every ledger write in this file goes through upsertLedgerRow, so
// that mistake is unrepresentable rather than merely documented.
const shardPath = (batch) => join(STATUS_DIR(), `${batch}.jsonl`);

// ── the shard lock ────────────────────────────────────────────────────────
// `mkdir` is the filesystem primitive that is atomic and fails loudly on BOTH
// NTFS and POSIX (an O_EXCL file is too; a directory survives a crash more
// legibly and a human can remove it with one command). A lockfile library is
// deliberately not introduced for this — the repo's dependency rules are
// narrow and this is 40 lines.
//
// Rules, all of them load-bearing:
//   * the READ belongs inside the lock, not just the write — a caller that
//     read the row outside it computes its patch from a stale snapshot;
//   * re-entrant per process, so a command may hold the lock across a loop of
//     `upsertLedgerRow` calls that each take it again (`discharge`, `claim`);
//   * a lock is broken on its owner being DEAD, never on its AGE. Each lockdir
//     carries `owner.json` = {pid, token, at}; a waiter breaks the lock only
//     when `process.kill(pid, 0)` reports ESRCH (which works on win32 too), or
//     — a loud last resort, for a lock whose owner cannot be read at all —
//     when it is older than LOCK_ABANDON_MS. Age is NOT liveness: breaking a
//     live holder's lock put two writers inside the critical section, and the
//     stolen-from writer then wrote its stale snapshot back over two proven,
//     evidence-backed rows with every process exiting 0;
//   * release is identity-checked against that token. A process whose lock was
//     broken must NOT delete the lock its successor now holds — doing so
//     admitted a THIRD writer to the same shard;
//   * multi-shard holds (only `move`) are taken in sorted order, so two
//     processes moving rows in opposite directions cannot deadlock;
//   * `fail()` calls `process.exit`, which does NOT run `finally`, so held
//     locks are also dropped from an `exit` handler — and SIGINT/SIGTERM/SIGHUP
//     are routed through `process.exit` so that handler runs for them too
//     (Node's default action for those signals skips it entirely).
// The spin has to outlast a legitimate critical section, so it is now far
// longer than any single write: a waiter that gives up while a LIVE holder is
// still writing is the same lost work by another route.
const lockPath = (batch) => `${shardPath(batch)}.lock`;

// Runs `fn` with an exclusive hold on `batch`'s shard.
function withShardLock(batch, fn) {
  return withLock(lockPath(batch), `${batch}.jsonl`, shardPath(batch), fn);
}

// The catalogue needs the same protection as a shard and did not have it: `file`
// allocated an id from the catalogue ∪ the shards and wrote the catalogue with
// no lock at all, so two simultaneous `file --batch F01` calls both allocated
// B2, both exited 0 printing `filed B2`, and one whole bug — catalogue row,
// ledger row and record — vanished with no warning and both gates green.
// Held from the id allocation through the catalogue write, so allocation and
// commit are ONE critical section rather than two racing reads.
//
// Lock ORDER, and it is one-way: `file` takes the catalogue lock and then a
// shard lock inside it. Nothing takes them the other way round, so there is no
// cycle to deadlock on — keep it that way.
function withCatalogueLock(fn) {
  return withLock(`${CATALOGUE()}.lock`, "bugs.jsonl", CATALOGUE(), fn);
}

// Sorted, so two processes taking the same pair in opposite orders cannot
// deadlock. `move` holds two; `sync`'s snapshot below holds every shard.
const withShardLocks = (batches, fn) =>
  [...new Set(batches)].sort().reduceRight((next, b) => () => withShardLock(b, next), fn)();

// B1559: the catalogue and every ledger shard, read while their locks are held (catalogue first,
// then the shards sorted: the one lock order above), so `sync` never reads a file in the middle of
// another process's read-modify-write. The locks are released before sync writes any record.
function readSnapshotLocked() {
  const batches = existsSync(STATUS_DIR())
    ? readdirSync(STATUS_DIR())
        .filter((n) => n.endsWith(".jsonl"))
        .map((n) => n.slice(0, -".jsonl".length))
    : [];
  return withCatalogueLock(() =>
    withShardLocks(batches, () => ({ catalogue: readCatalogue(), state: readState() })),
  );
}

function readShard(batch) {
  const p = shardPath(batch);
  if (!existsSync(p)) return { rows: [], eol: "\n" };
  const raw = readFileRetry(p, "utf8");
  const lines = raw.split(/\r?\n/).filter(Boolean);
  return {
    // Same failure mode as readState's per-line parse: a crash here used to
    // take down every ledger-reading command with no indication of which
    // shard/line was at fault.
    rows: lines.map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (e) {
        return fail(
          `malformed JSON in ${batch}.jsonl:${i + 1} — ${e.message}\n  line: ${l.slice(0, 200)}`,
        );
      }
    }),
    eol: raw.includes("\r\n") ? "\r\n" : "\n",
  };
}

// Returns { what: "added"|"updated", row: <the RE-READ row> } so a caller can
// assert its write actually landed instead of trusting the in-memory object it
// built — proved necessary: `prove --pr not-a-number` wrote `"pr":null` to the
// shard while the in-memory `row` it printed from still said `pr: NaN`.
//
// `opts.allowExistingIn` names ONE shard where this id is allowed to already
// have a row without tripping the cross-shard duplicate guard — used only by
// `move`, which writes the destination shard additively WHILE the row still
// lives in the source shard (so the drop can happen only after this write is
// verified to have landed). Nothing else should ever pass it.
//
// The whole body runs under `withShardLock` — the re-read at the top is what
// makes the lock worth having, so a row written by another process between a
// caller's read and this call survives instead of being clobbered.
function upsertLedgerRow(batch, row, opts = {}) {
  return withShardLock(batch, () => upsertLedgerRowLocked(batch, row, opts));
}

function upsertLedgerRowLocked(batch, row, opts = {}) {
  const { rows, eol } = readShard(batch);
  // TEST SEAM. A lost update needs the two writers to interleave between this
  // read and the write below, and two freshly spawned node processes usually
  // do not — so the concurrency self-test widens the window deliberately
  // rather than hoping for it. Never set outside that test.
  // Gated on BUGS_SELF_TEST so a stray env var cannot slow — or, at a value
  // above the old age-based stale threshold, actively corrupt — a production
  // write, and capped so the seam can never wedge a run either.
  const stallMs =
    process.env.BUGS_SELF_TEST === "1"
      ? Math.min(Number(process.env.BUGS_TEST_STALL_MS) || 0, 30000)
      : 0;
  if (stallMs > 0) sleepSync(stallMs);
  // TEST SEAM (B588): the EVENT-DRIVEN replacement for a fixed stall. Blocks inside the critical
  // section until the named file exists, so a test drives lock state directly (steal, wait,
  // release) instead of hoping a wall-clock window survives host load. Same gate as the stall,
  // and capped so a test that never releases cannot wedge a run.
  const holdFile = process.env.BUGS_SELF_TEST === "1" ? process.env.BUGS_TEST_HOLD_FILE : "";
  if (holdFile) {
    const cap = Date.now() + 120000;
    while (!existsSync(holdFile) && Date.now() < cap) sleepSync(10);
  }
  const i = rows.findIndex((r) => r.id === row.id);
  // `mustBeNew` makes an id COLLISION unrepresentable rather than merely
  // unlikely: `file` allocates a fresh id and must never silently take the
  // update branch, which is how one session's freshly filed bug was overwritten
  // by another session that had allocated the same id from the same snapshot.
  if (i !== -1 && opts.mustBeNew)
    fail(
      `refusing to write ${batch}: ${row.id} already has a row in ${batch}.jsonl — this id was ` +
        `taken by another process between this one's read and its write`,
    );
  if (i === -1) {
    // Widen the duplicate guard to ALL shards, not just this one — the
    // same-shard check below cannot catch a row for this id already living in
    // a DIFFERENT shard, which is precisely the duplicate campaign-check
    // rejects and the invariant the surrounding comments already claim holds.
    const elsewhere = findShardOf(row.id);
    if (elsewhere && elsewhere !== batch && elsewhere !== opts.allowExistingIn)
      fail(`refusing to write ${batch}: ${row.id} already has a row in ${elsewhere}.jsonl`);
    rows.push(row);
  } else {
    rows[i] = { ...rows[i], ...row };
  }
  const ids = rows.map((r) => r.id);
  if (new Set(ids).size !== ids.length) fail(`refusing to write ${batch}: duplicate id in shard`);
  mkdirSync(STATUS_DIR(), { recursive: true });
  writeFileAtomic(shardPath(batch), rows.map((r) => JSON.stringify(r)).join(eol) + eol);
  const after = readShard(batch).rows.find((r) => r.id === row.id);
  return { what: i === -1 ? "added" : "updated", row: after };
}

// The other half of `upsertLedgerRow` — removes a row this process just
// added, under the same lock. Used ONLY to roll back a ledger write whose
// batch commit later failed: `file` used to restore the catalogue on a late
// failure but never touch the ledger row it had just added, leaving an
// ORPHAN row (no catalogue entry, no record) that no gate and no command
// could see.
function dropLedgerRowLocked(batch, id) {
  const { rows, eol } = readShard(batch);
  const next = rows.filter((r) => r.id !== id);
  if (next.length === rows.length) return false;
  mkdirSync(STATUS_DIR(), { recursive: true });
  writeFileAtomic(shardPath(batch), next.map((r) => JSON.stringify(r)).join(eol) + eol);
  return true;
}
function dropLedgerRow(batch, id) {
  return withShardLock(batch, () => dropLedgerRowLocked(batch, id));
}

const findShardOf = (id) => {
  if (!existsSync(STATUS_DIR())) return null;
  for (const f of readdirSync(STATUS_DIR()).filter((n) => n.endsWith(".jsonl"))) {
    const batch = f.replace(/\.jsonl$/, "");
    if (readShard(batch).rows.some((r) => r.id === id)) return batch;
  }
  return null;
};

// ── brief: everything an agent needs to start, in one output ───────────────
// The point of the registry is that an agent picking up work reads ONE thing.
// Before this, starting a batch meant assembling the board card, the ledger,
// four record files and the pipeline discovery by hand — which is how an agent
// ends up fixing the right bug the wrong way.
cmds.brief = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  // A compound of the batch grammar and BUG_ID_RE's own pattern (stated here
  // as literal digits rather than composed from BUG_ID_RE.source, since a
  // regex source string embedded inside a bigger pattern is far easier to
  // get subtly wrong than it is to keep readable).
  if (!/^(F\d{2}|B\d{1,4})$/.test(typed)) fail("usage: brief <F##|B###>");
  const target = /^B/.test(typed) ? resolveId(typed) : typed;

  const board = existsSync(BOARD()) ? JSON.parse(readFileSync(BOARD(), "utf8")) : { batches: {} };
  // A B-id with no ledger row used to slip past the length guard below (`ids`
  // is a length-1 array by construction for a B-target) and print `# null`.
  const batch = /^B/.test(target) ? findShardOf(target) : target;
  if (/^B/.test(target) && !batch)
    fail(`${target} is in no ledger shard — file it with a --batch first`);
  const ids = /^B/.test(target) ? [target] : readShard(target).rows.map((r) => r.id);
  if (!ids.length) fail(`no ledger rows for ${target}`);

  const state = readState();
  const out = [];
  // Validated at the boundary, same as `next`'s `issue` field — a raw board
  // value printed a non-scalar as `(issue #[object Object])`, a claim
  // instruction nobody could run.
  const briefIssue = boardIssue(board.batches?.[batch]);
  out.push(`# ${batch}${briefIssue ? ` · board issue #${briefIssue}` : ""}`);

  const pipelineDir = existsSync(PIPELINE_DIR())
    ? readdirSync(PIPELINE_DIR()).find((d) => d.toUpperCase().includes(`-${batch}-`))
    : null;
  const discovery = pipelineDir ? join(PIPELINE_DIR(), pipelineDir, "discovery.md") : null;

  const rows = ids.map((id) => ({ id, st: state.get(id), rec: readRecord(id) }));
  const analysed = rows.filter((r) => r.rec && !r.rec.body.includes(UNANALYSED));
  // WORKABLE (queued + regressed), not just queued — a batch holding only
  // regressed rows used to read "0 queued", hiding real open work behind a
  // number that looked like none was left.
  const workable = rows.filter((r) => WORKABLE.has(r.st?.state));
  const regressed = rows.filter((r) => r.st?.state === "regressed");
  out.push(
    `\n${rows.length} bug(s) · ${workable.length} workable (${regressed.length} regressed) · ` +
      `${analysed.length}/${rows.length} analysed` +
      (rows.some((r) => r.rec?.front.sensitive === "true")
        ? " · ⚠ CONTAINS CARVE-OUT BUGS — plan only, do not fix unattended"
        : ""),
  );
  const contested = rows.filter((r) => r.rec?.front.contestedBy || r.rec?.front.supersededBy);
  if (contested.length)
    out.push(
      `\n⚠️ **${contested.length} record(s) in this batch are CONTESTED or SUPERSEDED** ` +
        `(${contested.map((r) => r.id).join(", ")}) — their fix approach is disputed by another ` +
        `record. Each is flagged again in its own block below; do not build from one alone.`,
    );
  if (regressed.length)
    out.push(
      `\n⚠️ **${regressed.length} record(s) in this batch REGRESSED** ` +
        `(${regressed.map((r) => r.id).join(", ")}) — closed once, proof came back false. Each ` +
        `carries its reopen citation in its own block below; read it before re-fixing.`,
    );

  let orderSequence = null;
  if (discovery && existsSync(discovery)) {
    out.push(
      `\n## Batch plan\n\nRead this FIRST — it carries the ordering, the file conflicts and the risks:\n\n    ${discovery}`,
    );
    const txt = readFileSync(discovery, "utf8");
    const verdict = /## Verdict\n\n([\s\S]*?)(?=\n## )/.exec(txt);
    if (verdict) out.push(`\n${verdict[1].trim()}`);
    const order = /## Ordering\n\n([\s\S]*?)(?=\n## )/.exec(txt);
    if (order) out.push(`\n## Ordering\n\n${order[1].trim()}`);
    // The Ordering section's own backtick sequence (e.g.
    // `B129 + B211 -> B146 -> B34`) is a deliberate build sequence — "+"
    // groups land in one PR, "->" means strictly after. Parsed here so the
    // "## Bugs" blocks below can be printed in THAT order, not ledger
    // (id-ascending) order, which has no relationship to it.
    const orderingLine = /## Ordering\n\n`([^`]+)`/.exec(txt);
    if (orderingLine)
      orderSequence = orderingLine[1]
        .split("->")
        .flatMap((g) => g.split("+"))
        .map((s) => s.trim().toUpperCase())
        .filter((s) => BUG_ID_RE.test(s));
  } else {
    out.push(
      `\n## Batch plan\n\n⚠ none yet — run the analysis pass before fixing (see the bug-registry skill).`,
    );
  }

  // Ids the sequence doesn't mention (or when there is no sequence at all)
  // keep their relative ledger order — Array#sort is stable, so this only
  // ever REORDERS what the sequence actually names.
  if (orderSequence) {
    const pos = new Map(orderSequence.map((id, i) => [id, i]));
    rows.sort((a, b) => (pos.get(a.id) ?? Infinity) - (pos.get(b.id) ?? Infinity));
  }

  out.push(`\n## Bugs`);
  for (const { id, st, rec } of rows) {
    const f = rec?.front ?? {};
    out.push(
      `\n### ${id} · ${f.severity ?? "?"} · ${st?.state ?? "—"} · tier ${st?.tier ?? f.tier ?? "?"}` +
        `${f.sensitive === "true" ? ` · ⚠ carve-out (${f.sensitiveFor})` : ""}`,
    );
    out.push(`${f.title ?? ""}`);
    out.push(`\`${f.location ?? ""}\``);
    // ⚠️ LOUD, and above the analysis: a record whose conclusions another
    // record disputes is the one way this registry can hand a builder a
    // confident, well-cited plan that is WRONG. B34 prescribed an order-unpin
    // that its own batch's discovery refutes; anyone reading B34 alone ships
    // the regression and writes a green test for it.
    if (f.contestedBy)
      out.push(
        `\n> ⚠️ **CONTESTED BY ${f.contestedBy}** — that record disputes this one's conclusions. ` +
          `Read it BEFORE writing any code for ${id}, and do not follow this fix approach until they agree.`,
      );
    if (f.supersededBy)
      out.push(
        `\n> ⚠️ **SUPERSEDED BY ${f.supersededBy}** — work that record instead; this one is kept for its history.`,
      );
    // A regressed row's `evidence` is the citation `reopen --why` demanded —
    // the failing REG-B### token or the run/deploy/report that showed the
    // regression. Print it here, not just buried in the History log, so a
    // builder re-fixing it starts from what actually broke.
    if (st?.state === "regressed" && st.evidence) out.push(`\n> ⚠️ **REGRESSED** — ${st.evidence}`);
    if (!rec) {
      out.push(`_no record — run \`bugs expand\`_`);
      continue;
    }
    for (const s of ["Summary", "Fix approach and UX", "Test plan"]) {
      const m = new RegExp(`## ${s}\\n\\n([\\s\\S]*?)(?=\\n## |$)`).exec(rec.body);
      if (m) out.push(`\n**${s}**\n\n${m[1].trim()}`);
    }
    out.push(`\nFull record: \`${shownRoot()}/bugs/${id}.md\``);
  }

  out.push(`\n## When you finish`);
  out.push(
    `    npm run bugs -- prove <B###> --pr <n> --proof "REG-B### <what the passing test asserts>"\n` +
      `    npm run bugs -- discharge ${batch} --evidence "<post-deploy proof>"   # only AFTER a green deploy\n` +
      `      … plus --evidence-B### "<the run that exercised THAT row>" for every T2 row, or the discharge is refused`,
  );
  process.stdout.write(out.join("\n") + "\n");
};

// ── prove / discharge: the two ledger transitions ──────────────────────────
// proven = merged with a passing REG-B### test. done = live after a green
// deploy. Keeping them separate is the whole reason campaign-check can be
// trusted, so neither command will invent the other's evidence.

// The ledger is SHARED (git-tracked, cloned onto every machine and CI
// runner), so a `--build-plan` value is only useful stored as a path relative
// to the repo root. An absolute path persists verbatim — leaking a local
// username/drive letter into a repo that goes public for CI — and resolves
// to nothing on any other checkout; a `../`-escaping relative path is the
// same problem one step removed. Reject both here, before the value ever
// reaches a shard, and persist the normalised, forward-slash form so the
// field reads the same on every OS.
function repoRelativeBuildPlan(raw) {
  if (isAbsolute(raw))
    fail(
      `--build-plan must be a path inside the repo, not absolute (got "${raw}") — the ledger is ` +
        `shared, and an absolute path resolves to nothing on any other machine`,
    );
  const resolved = resolve(REPO_ROOT, raw);
  const rel = relative(REPO_ROOT, resolved);
  if (rel === "" || rel.startsWith("..") || isAbsolute(rel))
    fail(
      `--build-plan ${raw} escapes the repo root — the ledger is shared, and a path outside the ` +
        `repo resolves to nothing on any other machine`,
    );
  // Containment checked on the TEXT of the path alone is not containment — a
  // symlink or (on win32) a junction living inside the repo can point
  // anywhere, and a path that reads as repo-relative on its face can still
  // resolve somewhere else entirely. realpathSync.native follows those,
  // platform junctions included. A target that does not exist YET cannot be
  // resolved at all — fall back to the unresolved path in that case and let
  // the caller's own existsSync check fire with its own clearer message,
  // rather than this one misreporting "escapes the repo" for a typo.
  let realTarget;
  try {
    realTarget = realpathSync.native(resolved);
  } catch {
    realTarget = resolved;
  }
  let realRoot;
  try {
    realRoot = realpathSync.native(REPO_ROOT);
  } catch {
    realRoot = REPO_ROOT;
  }
  const realRel = relative(realRoot, realTarget);
  if (realRel === "" || realRel.startsWith("..") || isAbsolute(realRel))
    fail(
      `--build-plan ${raw} resolves outside the repo root once symlinks/junctions are followed ` +
        `(${realTarget}) — the ledger is shared, and a path outside the repo resolves to nothing ` +
        `on any other machine`,
    );
  return { resolved, rel: rel.split(sep).join("/") };
}

cmds.prove = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const prRaw = flag(args, "pr");
  const proof = flag(args, "proof");
  const buildPlanRaw = flag(args, "build-plan");
  if (!BUG_ID_RE.test(typed) || !prRaw || !proof)
    fail(
      'usage: prove <B###> --pr <number> --proof "REG-B### <what the passing test asserts>" ' +
        "[--build-plan <path/to/build-plan.md>]   # required for a T3 row",
    );
  const id = resolveId(typed);
  // Validate BEFORE writing — `Number("not-a-number")` is NaN, and
  // `JSON.stringify({pr:NaN})` silently emits `"pr":null` while the command
  // still printed that the PR was recorded.
  const pr = Number(prRaw);
  if (!Number.isInteger(pr) || pr <= 0) fail(`--pr must be a positive integer (got "${prRaw}")`);
  if (!new RegExp(`REG-${id}(?![0-9])`).test(proof))
    fail(
      `--proof must cite the exact token REG-${id} — campaign-check matches that token and nothing else`,
    );

  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — file it with a --batch first`);

  // The row read, the tier/build-plan ruling that depends on it, and the write
  // are ONE critical section: reading the row outside the lock is how a
  // concurrent prove of a sibling row used to be erased by this one's
  // `{ ...row }` spread of a stale shard.
  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row) fail(`${id} vanished from ${batch}.jsonl while this prove waited for the lock`);
    const pending = args.includes("--pending-deploy");
    const state = pending ? "proven-pending-deploy" : "proven";
    if (pending && row.tier !== "T2")
      fail("--pending-deploy is for T2 rows only (their proof cannot run pre-merge)");

    // campaign-check REQUIRES a `buildPlan` field on every T3 row before it can
    // discharge one (its proof is a manual-verification ROW in the batch's own
    // build-plan.md, never a test artifact) — and nothing wrote that field, so
    // a T3 prove used to land a claim campaign-check could never verify and no
    // command could repair. Refuse it here instead.
    let buildPlan = row.buildPlan ?? null;
    if (row.tier === "T3") {
      if (!buildPlanRaw)
        fail(
          `${id} is tier T3 — --build-plan <path/to/build-plan.md> is required, or campaign-check ` +
            `has no way to find its manual-verification row and this prove can never be discharged`,
        );
      const { resolved, rel } = repoRelativeBuildPlan(buildPlanRaw);
      if (!existsSync(resolved))
        fail(`--build-plan ${buildPlanRaw} does not exist (resolved to ${resolved})`);
      const text = readFileSync(resolved, "utf8");
      if (!hasManualVerificationRow(text, id))
        fail(
          `--build-plan ${buildPlanRaw} has no REG-${id} row in its "## Manual verification" ` +
            `section — campaign-check will look there and find nothing`,
        );
      buildPlan = rel;
    } else if (buildPlanRaw) {
      buildPlan = repoRelativeBuildPlan(buildPlanRaw).rel;
    }

    const reproving =
      ["proven", "proven-pending-deploy"].includes(row.state) &&
      (row.pr !== pr || row.proof !== proof);
    if (reproving)
      console.warn(
        `${id}: WARNING — overwriting an existing proof (was PR #${row.pr} · "${row.proof}") with PR #${pr}. The old proof is not otherwise kept.`,
      );

    const { what, row: after } = upsertLedgerRow(batch, { ...row, state, pr, proof, buildPlan });
    if (
      after?.state !== state ||
      after?.pr !== pr ||
      after?.proof !== proof ||
      (row.tier === "T3" && after?.buildPlan !== buildPlan)
    )
      fail(
        `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
      );

    const rec = readRecord(id);
    if (rec) {
      // Key the History marker on the PR number too — a bare `state-${state}`
      // key deduped a SECOND prove into a no-op History write, so `show`/the
      // record kept displaying the FIRST proof forever after the ledger moved on.
      // `appendEvent` adds the occurrence discriminator on top, so re-proving the
      // same PR after a `reopen` logs a second line rather than vanishing; the
      // guard below is what keeps a byte-identical re-run from duplicating one.
      const changed = row.state !== state || row.pr !== pr || row.proof !== proof;
      writeRecord(
        id,
        { ...rec.front, state, proof: `REG-${id}` },
        changed ? appendEvent(rec.body, `state-${state}-${pr}`, state, `PR #${pr}`) : rec.body,
      );
    }
    console.log(`${id}: ${batch} row ${what} → ${state} (PR #${pr})`);
    console.log(
      `  discharge to done only after a green deploy: npm run bugs -- discharge ${batch} --evidence "..."`,
    );
  });
};

// A finding that turns out to have been fixed by an EARLIER PR, discovered
// while filing or re-verifying a batch (the F49 security backfill's whole
// reason for existing) — not a fix made in THIS run, so `prove`/`discharge`'s
// own proof shape (a passing test, a build-plan row) does not apply. This is
// a terminal, evidence-gated state of its own, locked the same way `prove`
// locks a single row: read, validate, write, re-read to confirm the write
// landed — all under one hold on the row's shard.
cmds["already-fixed"] = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const prRaw = flag(args, "pr");
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed) || !prRaw || !why)
    fail(
      'usage: already-fixed <B###> --pr <number> --why "<how/where this was verified fixed>" ' +
        '[--was-proven "<why the proof was wrong>"]   # the flag lets a mis-proven row through',
    );
  const id = resolveId(typed);
  const pr = Number(prRaw);
  if (!Number.isInteger(pr) || pr <= 0) fail(`--pr must be a positive integer (got "${prRaw}")`);
  // A one-line "yes" is not evidence — campaign-check's own `--why`-shaped
  // gates already draw this line at 20 chars; this is the same bar, not a
  // stricter or looser one invented for this one command.
  if (why.length < 20)
    fail(
      `--why must be at least 20 characters citing where/how this was verified fixed (got ${why.length})`,
    );
  // A row `prove`n by mistake (mis-tiered, wrong proof) has no other lawful way here: `reopen`
  // forces `regressed`. The flag is the one explicit opt-in, and it costs a real reason.
  const wasProven = flag(args, "was-proven");
  if (wasProven !== null && wasProven.length < 20)
    fail(
      `--was-proven must be at least 20 characters saying why the proof was wrong (got ${wasProven.length})`,
    );

  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — file it with a --batch first`);

  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row)
      fail(`${id} vanished from ${batch}.jsonl while this already-fixed waited for the lock`);
    // Only from queued/in-flight — a row already proven, discharged, done, or
    // itself already-fixed does not get silently re-stamped by a second call.
    const misProven = wasProven !== null && row.state === "proven";
    if (wasProven !== null && !misProven)
      fail(`--was-proven only applies to a proven row (${id} is "${row.state}")`);
    if (!misProven && !["queued", "in-flight"].includes(row.state))
      fail(
        `${id} is "${row.state}" — already-fixed only applies to a queued or in-flight row (it is not a replacement for reopen)`,
      );

    // The mistaken proof is erased with the transition (the same way `reopen` clears it); the
    // History line below is the only place it is kept.
    const { what, row: after } = upsertLedgerRow(batch, {
      ...row,
      state: "already-fixed",
      pr,
      evidence: why,
      ...(misProven ? { proof: null } : {}),
    });
    if (
      after?.state !== "already-fixed" ||
      after?.pr !== pr ||
      after?.evidence !== why ||
      (misProven && (after?.proof ?? null) !== null)
    )
      fail(
        `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
      );

    const rec = readRecord(id);
    if (rec) {
      writeRecord(
        id,
        // `closed` is derived (frontFor) for an already-fixed row; leaving it off made the record
        // lag the ledger until the next `sync`, which `sync --check` reports as out of date.
        {
          ...rec.front,
          state: "already-fixed",
          closed: "yes",
          ...(misProven ? { proof: null } : {}),
        },
        appendEvent(
          rec.body,
          `state-already-fixed-${pr}`,
          "already-fixed",
          misProven
            ? `PR #${pr} (was proven in PR #${row.pr ?? "—"}; proof withdrawn: ${wasProven})`
            : `PR #${pr}`,
        ),
      );
    }
    console.log(`${id}: ${batch} row ${what} → already-fixed (PR #${pr})`);
  });
};

// B1193: withdraw a row that should never have been minted (a fixture error, a repro that never
// existed). Before this it could only be noted, so it sat in `next`/`waves` forever. The terminal
// state is the EXISTING evidence-only `refuted` (campaign-check holds it to a non-empty evidence
// field, plane-sync maps it to Cancelled) — no new state value. Same lock/read-back shape as
// `already-fixed`, and queued/in-flight only: a row that is already closed is not re-stamped.
// `closed` is left to `sync`'s derivation (frontFor), exactly as for the existing refuted rows.
cmds.invalid = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed) || !why)
    fail('usage: invalid <B###> --why "<why this row should never have been filed>"');
  const id = resolveId(typed);
  if (why.length < 20)
    fail(`--why must be at least 20 characters saying why ${id} is invalid (got ${why.length})`);

  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — there is no row to withdraw`);

  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row) fail(`${id} vanished from ${batch}.jsonl while this invalid waited for the lock`);
    if (!["queued", "in-flight"].includes(row.state))
      fail(
        `${id} is "${row.state}" — invalid only applies to a queued or in-flight row (it is already closed or claimed as proven)`,
      );

    const { what, row: after } = upsertLedgerRow(batch, {
      ...row,
      state: "refuted",
      evidence: why,
    });
    if (after?.state !== "refuted" || after?.evidence !== why)
      fail(
        `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
      );

    const rec = readRecord(id);
    if (rec) {
      writeRecord(
        id,
        { ...rec.front, state: "refuted" },
        appendEvent(rec.body, "state-refuted-invalid", "refuted", `withdrawn as invalid: ${why}`),
      );
    }
    console.log(`${id}: ${batch} row ${what} → refuted (withdrawn as invalid)`);
  });
};

// The proof sha for `close`: a real commit (resolved to its full 40-hex form) that is reachable from
// origin/master. Returns the full sha or throws with the reason; `close` turns that into a refusal.
function resolveCloseSha(sha) {
  if (!/^[0-9a-f]{7,40}$/i.test(sha))
    throw new Error(`--sha must be 7-40 hex characters (got "${sha}")`);
  if (!isCommit(sha)) throw new Error(`--sha ${sha} is not a commit in this repository`);
  const full = git(`git rev-parse --verify ${sha}`).trim().toLowerCase();
  try {
    git("git rev-parse --verify --quiet refs/remotes/origin/master");
  } catch {
    throw new Error("origin/master is not available here — `git fetch origin master` first");
  }
  try {
    git(`git merge-base --is-ancestor ${full} refs/remotes/origin/master`);
  } catch {
    throw new Error(`--sha ${sha} is not reachable from origin/master (merge the fix first)`);
  }
  return full;
}

// A bug closed OUTSIDE the ledger (a History note, a fix that landed without `prove`) has no
// ledger row, so `show`/`stats`/`sync` read "uncampaigned" forever (item 642). `close` writes the
// registry state: the row becomes `already-fixed` (the evidence-only terminal state) carrying the
// fixing commit's full sha, which must be a real commit reachable from origin/master. A bug with no
// row yet needs `--batch` + `--tier` to get its first one (reusing `move`'s triage path, rolled back
// if the close then fails); a queued/in-flight row closes in place; closing again with the same sha
// is a no-op; anything else is refused (it is not a replacement for `reopen`).
cmds.close = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const sha = flag(args, "sha");
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed) || !sha || !why)
    fail(
      'usage: close <B###> --sha <commit sha> --why "<how this was verified fixed>" [--batch F## --tier T1|T2|T3]',
    );
  if (why.length < 20)
    fail(`--why must be at least 20 characters (got ${why.length}) — cite where it was verified`);
  const id = resolveId(typed);
  let proof;
  try {
    proof = resolveCloseSha(sha);
  } catch (e) {
    return fail(e.message);
  }

  // Every refusal that does not need a write happens BEFORE the triage-move.
  const existing = findShardOf(id);
  const bug = readCatalogue().find((r) => r.id === id);
  if (!existing && !bug) fail(`${id}: unknown id`);
  let triage = null;
  if (!existing) {
    const batchArg = flag(args, "batch");
    const tierArg = flag(args, "tier");
    if (!batchArg || !tierArg)
      fail(`${id} has no ledger row yet — pass --batch F## and --tier T1|T2|T3 to create it`);
    if (!/^T[123]$/i.test(tierArg)) fail("--tier must be one of T1|T2|T3");
    triage = { batch: normBatch(batchArg), tier: tierArg };
  }

  let created = null; // the pre-move catalogue/record, kept so a late failure can restore it
  if (triage) {
    created = { catalogue: readCatalogue(), rec: readRecord(id), batch: triage.batch };
    cmds.move([
      id,
      "--to",
      triage.batch,
      "--tier",
      triage.tier,
      "--why",
      `triage for close (${proof})`,
    ]);
  }
  const batch = findShardOf(id);
  try {
    if (!batch) throw new Error(`${id} is in no ledger shard after the triage-move`);
    if (
      created &&
      process.env.BUGS_SELF_TEST === "1" &&
      process.env.BUGS_TEST_CLOSE_FAIL_AFTER_MOVE === "1"
    )
      throw new Error("BUGS_TEST_CLOSE_FAIL_AFTER_MOVE fixture");
    const outcome = withShardLock(batch, () => {
      const row = readShard(batch).rows.find((r) => r.id === id);
      if (!row)
        throw new Error(`${id} vanished from ${batch}.jsonl while this close waited for the lock`);
      if (row.state === "already-fixed" && row.sha === proof) return { same: true };
      if (!["queued", "in-flight"].includes(row.state))
        throw new Error(
          `${id} is "${row.state}" — close only applies to a queued or in-flight row (it is not a replacement for reopen)`,
        );
      const evidence = `${why} (fixed in ${proof})`;
      const { what, row: after } = upsertLedgerRow(batch, {
        ...row,
        state: "already-fixed",
        sha: proof,
        evidence,
      });
      if (after?.state !== "already-fixed" || after?.sha !== proof || after?.evidence !== evidence)
        throw new Error(
          `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
        );
      const rec = readRecord(id);
      if (rec) {
        writeRecord(
          id,
          { ...rec.front, state: "already-fixed", closed: "yes" },
          appendEvent(rec.body, `state-closed-${proof}`, "already-fixed", `closed at ${proof}`),
        );
      }
      return { what };
    });
    console.log(
      outcome.same
        ? `${id}: ${batch} already closed at ${proof}`
        : `${id}: ${batch} row ${outcome.what} → already-fixed (${proof})`,
    );
  } catch (e) {
    if (created) {
      // Undo the triage-move this call made: drop the row it added and restore the catalogue and
      // record, so a failed close never leaves a queued row behind.
      withCatalogueLock(() => {
        dropLedgerRow(created.batch, id);
        writeCatalogue(created.catalogue);
        if (created.rec) writeRecord(id, created.rec.front, created.rec.body);
      });
      fail(`close: ${id} failed after the triage-move (${e.message}) — rolled back`);
    }
    fail(e.message);
  }
};

// B1615: the audited correction of a wrong close sha. `close` refuses a second, different sha (it
// is not a correction path) and `reopen` marks a regression, which a mis-attributed close is not.
// `correct-close` applies only to an already-fixed row that carries a sha: the new sha passes the same
// check as `close` (a real commit reachable from origin/master), the row keeps already-fixed and takes
// the new sha, and `closeCorrections` keeps every correction (from, to, reason, by, at) so the old sha
// is never lost. The record gains one History event; its front matter (state, closed) is unchanged,
// so `sync --check` reads it as in step. The catalogue's free-text `register` cell is not touched.
cmds["correct-close"] = (args) => {
  const typed = (flag(args, "id") ?? "").toUpperCase();
  const sha = flag(args, "sha");
  const reason = flag(args, "reason");
  if (!BUG_ID_RE.test(typed) || !sha || !reason)
    fail(
      'usage: correct-close --id <B###> --sha <commit sha> --reason "<why the old sha was wrong>"',
    );
  if (reason.length < 20)
    fail(
      `--reason must be at least 20 characters (got ${reason.length}) — say why the old sha was wrong`,
    );
  const id = resolveId(typed);
  let next;
  try {
    next = resolveCloseSha(sha);
  } catch (e) {
    return fail(e.message);
  }
  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — there is no close to correct (use close)`);
  const by = claimId();
  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row)
      fail(`${id} vanished from ${batch}.jsonl while this correct-close waited for the lock`);
    if (row.state !== "already-fixed" || !row.sha)
      fail(
        `${id} is "${row.state}"${row.sha ? "" : " with no close sha"} — correct-close only corrects a closed (already-fixed) row's sha; use close`,
      );
    if (row.sha === next) fail(`${id} is already closed at ${next} — nothing to correct`);
    const prev = row.sha;
    const entry = { from: prev, to: next, reason, by, at: new Date().toISOString() };
    const closeCorrections = [
      ...(Array.isArray(row.closeCorrections) ? row.closeCorrections : []),
      entry,
    ];
    const evidence = `${reason} (fixed in ${next}; close corrected from ${prev})`;
    const { row: after } = upsertLedgerRow(batch, {
      ...row,
      sha: next,
      evidence,
      closeCorrections,
    });
    if (
      after?.state !== "already-fixed" ||
      after?.sha !== next ||
      after?.evidence !== evidence ||
      after?.closeCorrections?.length !== closeCorrections.length
    )
      fail(
        `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
      );
    const rec = readRecord(id);
    if (rec)
      writeRecord(
        id,
        rec.front,
        appendEvent(
          rec.body,
          `close-corrected-${next}`,
          "close-corrected",
          `${prev} → ${next}: ${reason} (by ${by})`,
        ),
      );
    console.log(`${id}: ${batch} close corrected ${prev} → ${next} (by ${by})`);
  });
};

// ⚠️ THE T2 EVIDENCE RULE. campaign-check accepts a non-empty
// `dischargeEvidence` INSTEAD of a Playwright artifact for a T2 `done` row (a
// verify runner never has one — Playwright runs post-deploy). That makes the
// field the softest spot in the whole gate, and this command used to stamp ONE
// batch-wide sentence onto every proven row in the batch: a single 40-character
// string could discharge an arbitrary number of T2 rows past the strongest
// control the campaign has. So:
//   * T2 rows require their OWN `--evidence-B### "…"`, or the discharge is
//     refused outright — nothing partial is written;
//   * the batch-wide `--evidence` is fine for T1/T3 and is written to
//     `evidence` (matching the convention B96/B101 already carry), never to the
//     field only T2 is read from.
// Rows discharged before this rule (B24/B130/B154 share one string) are
// grandfathered; campaign-check warns about them rather than turning master red.
cmds.discharge = (args) => {
  const evidence = flag(args, "evidence");
  if (!evidence)
    fail(
      'usage: discharge <F##> --evidence "<post-deploy proof: deploy id + the CI run that exercised it>"' +
        '\n       [--evidence-B### "<that row\'s own post-deploy proof>"]   # REQUIRED for every T2 row',
    );
  const batch = normBatch(args[0]);
  const thin = (what, text) =>
    text.length < 40 &&
    fail(
      `${what} must actually cite the deploy and the run that proved it — this is the claim campaign-check cannot check for you`,
    );
  thin("--evidence", evidence);

  // The proven-row read, the per-row evidence checks and every write are ONE
  // critical section — a concurrent `prove` landing between the read and the
  // loop below would otherwise be spread back over by the stale `{ ...row }`.
  //
  // The catalogue lock wraps the shard lock (same one-way order as `file` and
  // `move`) for a reason that has nothing to do with the catalogue file
  // itself: the `seen` scan just below reads EVERY OTHER shard's
  // dischargeEvidence while holding only THIS batch's shard lock, so two
  // `discharge` calls on different batches never serialised against each
  // other — each could scan before the other's write landed, and both could
  // admit the same evidence string. The catalogue lock is the one mutex every
  // writer already takes, so holding it here makes discharge exclusive
  // repo-wide for the length of its own critical section too.
  withCatalogueLock(() =>
    withShardLock(batch, () => {
      const { rows } = readShard(batch);
      const ready = rows.filter((r) => r.state === "proven" || r.state === "proven-pending-deploy");
      if (!ready.length)
        fail(
          `${batch} has no proven row to discharge (states: ${[...new Set(rows.map((r) => r.state))].join(", ")})`,
        );

      // --evidence-B### <text>, collected before ANY write so a missing one refuses
      // the whole discharge rather than leaving half the batch done.
      const perRow = new Map();
      for (let i = 0; i < args.length; i++) {
        const m = /^--evidence-(B\d+)$/i.exec(args[i]);
        if (!m) continue;
        const id = resolveId(m[1].toUpperCase());
        const text = args[i + 1];
        if (text === undefined || text.startsWith("--")) fail(`${args[i]} requires a value`);
        if (!ready.some((r) => r.id === id))
          fail(`${args[i]}: ${id} is not a proven row in ${batch} — nothing to discharge for it`);
        thin(args[i], text);
        perRow.set(id, text);
      }

      const missing = ready.filter((r) => r.tier === "T2" && !perRow.has(r.id));
      if (missing.length)
        fail(
          `T2 row(s) ${missing.map((r) => r.id).join(", ")} need their OWN evidence — ` +
            `pass --evidence-${missing[0].id} "<the run that exercised THIS bug against the deployed build>". ` +
            `campaign-check accepts dischargeEvidence in place of a Playwright artifact, so one batch-wide ` +
            `string would discharge every T2 row in the batch past the only control that reads it.`,
        );
      // Normalized (trim, collapse whitespace, lowercase) with the SAME helper
      // campaign-check.mjs uses for its own byte-identical-evidence warning — a
      // trailing space or a case difference must not let this guard admit what
      // the gate would still flag.
      //
      // Scoped to the WHOLE ledger, not just this call: `discharge` is
      // per-batch, so seeding `seen` from only this invocation's rows let the
      // exact same string reused across TWO SEPARATE `discharge` calls (each
      // exit 0, neither refusing the other) sail straight through — and
      // campaign-check then had to call the second one "grandfathered" rather
      // than refuse it, because nothing here had ever seen it.
      const seen = new Map();
      if (existsSync(STATUS_DIR()))
        for (const f of readdirSync(STATUS_DIR()).filter((n) => n.endsWith(".jsonl")))
          for (const r of readShard(f.replace(/\.jsonl$/, "")).rows)
            if (r.dischargeEvidence) seen.set(normalizeEvidence(r.dischargeEvidence), r.id);
      for (const [id, text] of perRow) {
        const key = normalizeEvidence(text);
        const prior = seen.get(key);
        if (prior && prior !== id)
          fail(`${id} and ${prior} were given byte-identical evidence — cite each row's own run`);
        seen.set(key, id);
      }

      // Snapshot the shard as it stands right now — every refusal above has
      // already run, so nothing below this point is a validation failure —
      // and restore it whole on any throw. Without this, an IO failure
      // part-way through the loop (a record path replaced by a directory, a
      // full disk) left the batch HALF discharged: some rows `done`, the rest
      // still `proven`, with no rollback and a raw Node stack trace instead of
      // a `bugs:` message.
      const shardFile = shardPath(batch);
      const snapshot = readFileSync(shardFile, "utf8");
      // Records already WRITTEN before the failure are not this rollback's to
      // leave behind either — a record left at `state: done`/`closed: yes`,
      // with a permanent, self-deduplicating History line, for a discharge
      // that never happened is a fiction the shard rollback alone cannot
      // undo (readRecord/writeRecord never consult the shard). Captured
      // BEFORE each write, so a failure on THIS row's own writeRecord call
      // still has its pre-write snapshot to restore.
      const recordRestores = [];
      try {
        for (const row of ready) {
          const own = perRow.get(row.id);
          // T2 is the only tier campaign-check reads dischargeEvidence for; every
          // other tier records the batch string as plain `evidence`.
          const patch = own
            ? { state: "done", dischargeEvidence: own, evidence: own }
            : { state: "done", evidence };
          const { row: after } = upsertLedgerRow(batch, { ...row, ...patch });
          for (const [k, v] of Object.entries(patch))
            if (after?.[k] !== v)
              fail(
                `ledger write for ${row.id} did not land as intended (${k}) — re-read row is ${JSON.stringify(after)}`,
              );
          const rp = recordPath(row.id);
          recordRestores.push({
            path: rp,
            before: existsSync(rp) ? readFileSync(rp, "utf8") : null,
          });
          const rec = readRecord(row.id);
          if (rec)
            writeRecord(
              row.id,
              { ...rec.front, state: "done", closed: "yes" },
              appendEvent(
                rec.body,
                `state-done-${today()}`,
                "done",
                (own ?? evidence).slice(0, 200),
              ),
            );
        }
      } catch (e) {
        // Records BEFORE the shard: a caller reading a record mid-rollback
        // (an interleaved `show`) must never see a `done` record backed by a
        // shard that has already reverted to `proven` — the record is the
        // more visible artifact, so it goes back first.
        for (const { path: rp, before } of recordRestores) {
          try {
            if (before === null) rmSync(rp, { force: true });
            else writeFileAtomic(rp, before);
          } catch {
            /* best effort — the shard restore and the loud fail() below still fire */
          }
        }
        writeFileAtomic(shardFile, snapshot);
        fail(
          `discharge: ${batch} failed mid-batch and was rolled back to its pre-discharge state (${e.message})`,
        );
      }
      console.log(
        `${batch}: discharged ${ready.length} row(s) → done — ${ready.map((r) => r.id).join(", ")}`,
      );
      if (perRow.size)
        console.log(`  per-row evidence recorded for: ${[...perRow.keys()].join(", ")}`);
      console.log(`  verify: node scripts/campaign-check.mjs`);
    }),
  );
};

// ── reopen: the state the ledger had no way to express ────────────────────
// Before this, a bug that regressed after `done` could only be re-filed under a
// FRESH id — which severs it from the analysis, the proof and the history that
// made it closable in the first place. `prove` and `discharge` only ever
// advanced, and `move` refuses any non-queued row. `regressed` is a CLAIM
// state: campaign-check holds it to its evidence exactly like `already-fixed`,
// because "it came back" is an assertion about production, not a mood.
cmds.reopen = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed) || !why)
    fail(
      'usage: reopen <B###> --why "<the failing REG-B### token, or the run/report that showed it>"',
    );
  const id = resolveId(typed);
  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — nothing to reopen`);
  // Read the row, judge it, and erase its proof inside ONE hold — a proof is
  // exactly the thing a concurrent writer must not restore underneath us.
  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row) fail(`${id} vanished from ${batch}.jsonl while this reopen waited for the lock`);
    if (WORKABLE.has(row.state))
      fail(`${id} is already ${row.state} — it is open work, there is nothing to reopen`);

    // A regression claim with no artifact behind it is a rumour, and this command
    // ERASES a proof — so it costs a citation, the same way `prove` costs a token.
    const citesToken = new RegExp(`REG-${id}(?![0-9])`).test(why);
    const citesRun = /#\d+|https?:\/\/|\brun \d+|\bdeploy\b/i.test(why);
    if (why.length < 40 || !(citesToken || citesRun))
      fail(
        `--why must cite the failing REG-${id} token or the run/deploy/report that showed the ` +
          `regression — reopening clears ${id}'s proof (PR #${row.pr ?? "—"}), which is not recoverable from here`,
      );

    const patch = {
      state: "regressed",
      pr: null,
      proof: null,
      evidence: why,
      dischargeEvidence: null,
    };
    const { row: after } = upsertLedgerRow(batch, { ...row, ...patch });
    for (const [k, v] of Object.entries(patch))
      if (after?.[k] !== v)
        fail(
          `ledger write for ${id} did not land as intended (${k}) — re-read row is ${JSON.stringify(after)}`,
        );

    const rec = readRecord(id);
    if (rec)
      writeRecord(
        id,
        { ...rec.front, state: "regressed", proof: null, closed: null },
        appendEvent(rec.body, `regressed-${today()}`, "regressed", why),
      );
    console.log(`${id}: ${batch} row → regressed (was ${row.state}, PR #${row.pr ?? "—"} cleared)`);
    console.log(`  it is workable again — \`next\`/\`waves\` will offer ${batch} once more.`);
  });
};

// ── claim / release: the offline half of the dispatcher's exclusion ────────
// `in-flight` was already a valid ledger state that NOTHING ever wrote, so the
// only signal that a batch was taken lived in a GitHub comment — unreadable
// offline, and a network hiccup away from handing one batch to two agents.
// team.mjs's lease stays authoritative for the BOARD; this is the ledger's own
// record of the same fact, and `next`/`waves` honour it with no network at all.
const claimId = () => {
  if (process.env.RF_CLAIM_ID) return process.env.RF_CLAIM_ID;
  try {
    return git("git rev-parse --show-toplevel").trim().split(/[/\\]/).pop();
  } catch {
    return "unknown";
  }
};

cmds.claim = (args) => {
  const batch = normBatch(args[0]);
  // One hold over the read AND the loop, so two agents racing to claim the
  // same batch cannot both see it free and both write in-flight rows.
  withShardLock(batch, () => {
    const { rows } = readShard(batch);
    const take = rows.filter((r) => WORKABLE.has(r.state));
    if (!take.length)
      fail(
        `${batch} has no workable row to claim (states: ${[...new Set(rows.map((r) => r.state))].join(", ")})`,
      );
    const held = rows.filter((r) => r.state === "in-flight");
    if (held.length)
      fail(
        `${batch} already has ${held.length} in-flight row(s) (${held.map((r) => r.id).join(", ")}) — ` +
          `release it first, or take another batch`,
      );

    const who = claimId();
    for (const row of take) {
      const { row: after } = upsertLedgerRow(batch, {
        ...row,
        state: "in-flight",
        claimedFrom: row.state,
        claimedBy: who,
      });
      if (after?.state !== "in-flight" || after?.claimedFrom !== row.state)
        fail(
          `ledger write for ${row.id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
        );
      // Front matter only, no History line: a claim is transient bookkeeping, and
      // a record's history is for what happened TO THE BUG.
      const rec = readRecord(row.id);
      if (rec) writeRecord(row.id, { ...rec.front, state: "in-flight" }, rec.body);
    }
    console.log(`${batch}: ${take.length} row(s) → in-flight, held by ${who}`);
    console.log(`  \`next\`/\`waves\` will skip ${batch} until: npm run bugs -- release ${batch}`);
  });
};

cmds.release = (args) => {
  const batch = normBatch(args[0]);
  // One hold over the read AND the loop: a release that read a stale shard
  // would hand back rows a concurrent claim had just taken.
  withShardLock(batch, () => {
    const { rows } = readShard(batch);
    const held = rows.filter((r) => r.state === "in-flight");
    if (!held.length) fail(`${batch} holds no in-flight row`);
    for (const row of held) {
      // Restore what the row WAS: releasing a regressed batch must not quietly
      // launder it into a plain queued one.
      const back = WORKABLE.has(row.claimedFrom) ? row.claimedFrom : "queued";
      const { row: after } = upsertLedgerRow(batch, {
        ...row,
        state: back,
        claimedFrom: null,
        claimedBy: null,
      });
      if (after?.state !== back)
        fail(
          `ledger write for ${row.id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
        );
      const rec = readRecord(row.id);
      if (rec) writeRecord(row.id, { ...rec.front, state: back }, rec.body);
    }
    console.log(`${batch}: released ${held.length} row(s) — ${held.map((r) => r.id).join(", ")}`);
  });
};

// A record's own analysis routinely concludes a different tier than the
// ledger row it lives under (B32 designed 9 T1 jest cases while its ledger
// row still said T3, so that conclusion had no path into the gate). `tier`
// is that path — a first-class reconciliation, not a hand edit of the shard.
cmds.tier = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const tier = (args[1] ?? "").toUpperCase();
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed) || !["T1", "T2", "T3"].includes(tier) || !why)
    fail('usage: tier <B###> <T1|T2|T3> --why "<reason the analysis changed>"');
  const id = resolveId(typed);

  const batch = findShardOf(id);
  if (!batch) fail(`${id} is in no ledger shard — file it with a --batch first`);
  // The standing-tier comparison and the write are one critical section — an
  // early `return` below leaves the callback, and the lock, cleanly.
  withShardLock(batch, () => {
    const row = readShard(batch).rows.find((r) => r.id === id);
    if (!row) fail(`${id} vanished from ${batch}.jsonl while this re-tier waited for the lock`);
    // A ruling that CONFIRMS the standing tier is a real conclusion — B211's
    // analysis ruled T1 over a defaulted T1 and had to be filed as a plain note
    // because this refused a no-op. Record it; just don't pretend it moved.
    if (row.tier === tier) {
      const rec = readRecord(id);
      if (rec)
        writeRecord(
          id,
          rec.front,
          appendEvent(rec.body, `tier-confirmed-${tier}`, "tier confirmed", `${tier} — ${why}`),
        );
      console.log(
        `${id}: already tier ${tier} — recorded the ruling that confirms it (ledger unchanged).`,
      );
      return;
    }

    const { row: after } = upsertLedgerRow(batch, { ...row, tier });
    if (after?.tier !== tier)
      fail(
        `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(after)}`,
      );

    const rec = readRecord(id);
    if (rec)
      writeRecord(
        id,
        { ...rec.front, tier },
        appendEvent(rec.body, `tier-${tier}`, "re-tiered", `${row.tier} → ${tier} — ${why}`),
      );
    console.log(`${id}: ${batch} row updated → tier ${tier} (was ${row.tier})`);
  });
};

cmds.status = (args) => {
  const only = normBatch(args[0], { optional: true });
  const board = existsSync(BOARD()) ? JSON.parse(readFileSync(BOARD(), "utf8")) : { batches: {} };
  const batches = readdirSync(STATUS_DIR())
    .filter((f) => f.endsWith(".jsonl"))
    .map((f) => f.replace(/\.jsonl$/, ""))
    .filter((b) => !only || b === only)
    .sort();
  for (const b of batches) {
    const { rows } = readShard(b);
    if (!rows.length) continue;
    const by = {};
    for (const r of rows) by[r.state] = (by[r.state] || 0) + 1;
    const analysed = rows.filter((r) => {
      const rec = readRecord(r.id);
      return rec && !rec.body.includes(UNANALYSED);
    }).length;
    const done = (by.done || 0) + (by["already-fixed"] || 0) + (by.refuted || 0);
    const statusIssue = boardIssue(board.batches?.[b]);
    console.log(
      `${b.padEnd(4)} ${String(done + "/" + rows.length).padStart(6)} done · ${String(analysed).padStart(2)} analysed · ` +
        `${statusIssue ? "#" + statusIssue : "  —  "}  ${Object.entries(by)
          .map(([k, v]) => `${k}:${v}`)
          .join(" ")}`,
    );
  }
};

// readState() only ever reads status/*.jsonl, so a catalogue bug with no
// ledger row is invisible to `next`, `status`, `deps` and campaign-check —
// today that's exactly the most recently hunted bugs (B202-B210 at the time
// this command was added). `triage` is the one place that set is visible.
cmds.triage = () => {
  const catalogue = readCatalogue();
  const state = readState();
  const untriaged = catalogue.filter((b) => !state.has(b.id));
  if (!untriaged.length) {
    console.log("triage: every catalogue bug has a ledger row.");
    return;
  }
  untriaged.sort((a, b) => (SEVERITY_RANK[a.severity] ?? 4) - (SEVERITY_RANK[b.severity] ?? 4));
  console.log(
    `triage: ${untriaged.length} catalogue bug(s) have no ledger row — invisible to ` +
      `\`next\`/\`status\`/\`deps\`/campaign-check:`,
  );
  for (const b of untriaged)
    console.log(`  ${b.id.padEnd(5)} ${String(b.severity).padEnd(8)} ${b.title.slice(0, 70)}`);
  console.log(
    `\n  give one a ledger row: node scripts/campaign/bugs.mjs file "<title>" --location "..." ` +
      `--severity <s> --batch F## (creates a NEW id)`,
  );
  console.log(
    `  or, once it has a row in some shard, re-home it: node scripts/campaign/bugs.mjs move <B###> --to F##`,
  );
};

// ── self-test ─────────────────────────────────────────────────────────────
// Three defects shipped from this file in one session — trailing-space churn,
// silent no-op edits, and $-expansion in note() — all the same family: a write
// path that reports success without checking what it wrote. These assert the
// round-trips rather than trusting them.
// Runs the REAL CLI in a child process. The only way to exercise a REFUSAL:
// `fail` exits the process, so an in-process call would take the self-test with
// it — and "it refused" is exactly the assertion a guard needs.
// Resolved from this file's own location (not process.argv[1], which is
// whatever relative/absolute form this process happened to be invoked with)
// so a self-test that temporarily process.chdir()s elsewhere — to drive a
// throwaway fixture git repo — still spawns the right script.
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const runCli = (argv, root, cwd, extraEnv) => {
  const cmd = [SCRIPT_PATH, ...argv].map((a) => JSON.stringify(a)).join(" ");
  try {
    return {
      code: 0,
      // `2>&1`: execSync's return value on a SUCCESSFUL exit is stdout only —
      // stderr is silently discarded even though it is piped — but some
      // writers (the sync anchor's --quiet-unconditional notes) deliberately
      // write to stderr on a clean exit, and a caller here needs to see it.
      // On failure both streams are already merged below (e.stdout+e.stderr).
      out: execSync(`node ${cmd} 2>&1`, {
        encoding: "utf8",
        // BUGS_SELF_TEST is what un-gates the stall seam in
        // upsertLedgerRowLocked; production runs never carry it.
        env: { ...process.env, BUGS_ROOT: root, BUGS_SELF_TEST: "1", ...extraEnv },
        stdio: ["ignore", "pipe", "pipe"],
        // A real-tree run (`root` undefined — T13b, the pre-push guard) must
        // depend on the INVOKER's cwd. (`registryRoot()` is anchored on the repo
        // root now, so the cwd no longer decides which register is read; it is
        // pinned here anyway for the other cwd-relative paths.) A fixture run
        // (`root` given) keeps the inherited cwd — irrelevant there since
        // BUGS_ROOT already points every path helper at the tmp fixture.
        ...(root === undefined ? { cwd: REPO_ROOT } : cwd ? { cwd } : {}),
      }),
    };
  } catch (e) {
    return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
  }
};

// `brief` writes to stdout rather than returning a string (it is a report, not
// a value), so asserting what it SAYS means capturing what it wrote.
const capture = (fn) => {
  const orig = process.stdout.write.bind(process.stdout);
  let buf = "";
  process.stdout.write = (chunk) => ((buf += chunk), true);
  try {
    fn();
  } finally {
    process.stdout.write = orig;
  }
  return buf;
};

// B588 — a two-process race driven by EVENTS, never by wall-clock windows. `first` takes the
// catalogue lock and HOLDS it (BUGS_TEST_HOLD_FILE) until released; the harness waits for that hold
// to be visible on disk (owner.json), starts `second`, waits until `second` has announced it is
// blocked behind a LIVE holder (BUGS_TEST_WAIT_MARKER), and only then releases `first`. So the
// overlap under test is guaranteed to have happened however loaded the host is; load can only make
// it slower. Returns the `node <orchestrator> …` argv string and the marker path (overlap proof).
// `opts.lock` is the lock DIRECTORY the race is over (default: the catalogue's); `opts.tag` keeps the
// scratch files of a second race in one tmp dir apart from the first's; `opts.minHoldMs` is a FLOOR on
// how long the holder keeps the lock after the waiter is provably blocked (for a check that needs the
// hold to outlast a fixed threshold): load can only lengthen it, never cut it short.
function gatedRaceArgv(tmp, first, second, opts = {}) {
  const lock = opts.lock ?? `${CATALOGUE()}.lock`;
  const tag = opts.tag ?? "";
  const orchestrator = join(tmp, `gated-race${tag}.mjs`);
  const specFile = join(tmp, `gated-race${tag}.json`);
  const marker = join(tmp, `race-waiting${tag}.marker`);
  writeFileSync(specFile, JSON.stringify({ first, second, minHoldMs: opts.minHoldMs ?? 0 }));
  writeFileSync(
    orchestrator,
    [
      'import { spawn } from "node:child_process";',
      'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
      "const [script, root, ownerFile, marker, release, specFile] = process.argv.slice(2);",
      'const { first, second, minHoldMs } = JSON.parse(readFileSync(specFile, "utf8"));',
      "const sleep = (ms) => new Promise((r) => setTimeout(r, ms));",
      "const until = async (fn) => {",
      "  const end = Date.now() + 60000;",
      "  while (!fn() && Date.now() < end) await sleep(10);",
      "  return fn();",
      "};",
      "const run = (job, env) =>",
      "  new Promise((res) => {",
      "    const p = spawn(process.execPath, [script, ...job.args], {",
      "      env: { ...process.env, BUGS_ROOT: root, BUGS_SELF_TEST: '1', ...job.env, ...env },",
      '      stdio: ["ignore", "pipe", "pipe"],',
      "    });",
      '    let out = "";',
      '    p.stdout.on("data", (d) => (out += d));',
      '    p.stderr.on("data", (d) => (out += d));',
      '    p.on("close", (code) => res({ code, out }));',
      "  });",
      "const one = run(first, { BUGS_TEST_HOLD_FILE: release });",
      "if (!(await until(() => existsSync(ownerFile)))) console.error('gated-race: the first process never took the lock');",
      "const two = run(second, { BUGS_TEST_WAIT_MARKER: marker });",
      "if (!(await until(() => existsSync(marker)))) console.error('gated-race: the second process was never blocked behind the first');",
      "else if (minHoldMs > 0) await sleep(minHoldMs); // a floor, only once the waiter is provably blocked",
      'writeFileSync(release, "go"); // always release, even if a wait above timed out',
      "console.log(JSON.stringify(await Promise.all([one, two])));",
    ].join("\n"),
  );
  const argv = [
    orchestrator,
    SCRIPT_PATH,
    tmp,
    ownerPath(lock),
    marker,
    join(tmp, `race-release${tag}`),
    specFile,
  ]
    .map((a) => JSON.stringify(a))
    .join(" ");
  return { argv, marker, lockPath: lock };
}

// Which lock the waiter announced it was blocked behind (null = it never blocked).
const blockedBehind = (race) =>
  existsSync(race.marker) ? readFileSync(race.marker, "utf8") : null;

cmds["self-test"] = () => {
  // Git EXPORTS repo-scoped variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE,
  // GIT_COMMON_DIR, GIT_QUARANTINE_PATH …) into every hook it runs, and every
  // child process inherits them. This self-test drives THROWAWAY git repos
  // (mkdtemp + `git init`) and spawns CLI children that scan commits, so under
  // the pre-push hook those inherited variables silently re-point all of them at
  // the REAL repository: `git add` inside the temp repo dies with "this
  // operation must be run in a work tree", and a commit scan that did NOT die
  // would have quietly read the wrong repository's history. Scrub them once,
  // here — every check below (the real-repo ones included) discovers the
  // repository from the process cwd, which is what they meant all along.
  // Deliberately not restored: `self-test` is a terminal command.
  const cleanGit = scrubbedGitEnv();
  for (const k of Object.keys(process.env)) if (!(k in cleanGit)) delete process.env[k];
  // The sync anchor now lives under the repo root (`.campaign/`), not in BUGS_ROOT, so a fixture
  // that syncs with only BUGS_ROOT set would write the REAL anchor. Point it at a throwaway.
  if (!process.env.BUGS_SYNC_STATE)
    process.env.BUGS_SYNC_STATE = join(
      mkdtempSync(join(tmpdir(), "bugs-selftest-sync-")),
      "sync-state.json",
    );

  let failures = 0;
  const check = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) failures++;
    console.log(
      `${ok ? "  ok  " : "  FAIL"} ${name}${ok ? "" : `\n        got  ${JSON.stringify(got)}\n        want ${JSON.stringify(want)}`}`,
    );
  };

  // front matter must round-trip, and an empty field must NOT gain a trailing
  // space — prettier strips it, so a space makes every refresh dirty the tree.
  const front = { id: "B1", title: "x", batch: null, closed: null };
  const rendered = renderFront(front);
  check("renderFront: no trailing space on empty field", /: $/m.test(rendered), false);
  check("renderFront/parseRecord round-trip", parseRecord(rendered + "body").front, {
    id: "B1",
    title: "x",
    batch: null,
    closed: null,
  });

  // B453: an array field must render with a space after each comma — the
  // committed convention (`["audit-2026-06", "security"]`), not bare
  // `JSON.stringify`'s no-space form. Getting this wrong is what caused the
  // churn: every write flips the file to one form, the next session's write
  // (or the same session's next `sync`) sees that as drift and flips it back.
  check(
    "renderFront: array field uses committed ', ' separator, not bare JSON.stringify",
    renderFront({ tags: ["audit-2026-06", "security"] }),
    '---\ntags: ["audit-2026-06", "security"]\n---\n',
  );

  // B453 round-trip: writing a record that already has the committed-form
  // tags AND an existing multi-line History section must be byte-identical
  // on a no-op rewrite (same front, same body) — proving the array format is
  // now stable AND that existing History lines are neither dropped nor
  // reordered by passing through write. A prior History line's own `sync`
  // pass (e.g. `appendHistory`) is a SEPARATE concern already covered below;
  // this isolates renderFront/writeRecord's contribution to the churn.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-b453-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      const body =
        "\n# B1 · fixture\n\n## History\n\n" +
        "- 2026-09-12 · **filed** · filed directly via `bugs.mjs file` <!--filed-->\n" +
        "- 2026-09-12 · **batched** · assigned to F48 <!--batch-F48-->\n" +
        "- 2026-09-16 · **commit** · `2d353752` fixture commit <!--commit-2d353752-->\n";
      const front = { id: "B1", tags: ["audit-2026-06", "security"], closed: null };
      writeRecord("B1", front, body);
      const before = readFileSync(recordPath("B1"), "utf8");
      const reread = readRecord("B1");
      writeRecord("B1", reread.front, reread.body);
      const after = readFileSync(recordPath("B1"), "utf8");
      check(
        "B453: no-op rewrite of committed-form tags is byte-identical (no churn)",
        after,
        before,
      );
      check(
        "B453: History lines survive the rewrite unchanged, in order (none dropped/reordered)",
        after.match(/^- 2026-.*<!--.*-->$/gm),
        [
          "- 2026-09-12 · **filed** · filed directly via `bugs.mjs file` <!--filed-->",
          "- 2026-09-12 · **batched** · assigned to F48 <!--batch-F48-->",
          "- 2026-09-16 · **commit** · `2d353752` fixture commit <!--commit-2d353752-->",
        ],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
    }
  }

  // A CRLF-terminated record must parse the same as an LF one, not get its
  // whole front-matter block silently swallowed into the body.
  const crlf = "---\r\nid: B9\r\ntitle: x\r\n---\r\n\r\n# B9\r\n\r\n## History\r\n";
  check(
    "parseRecord: CRLF front matter parses (not swallowed into body)",
    parseRecord(crlf).front,
    {
      id: "B9",
      title: "x",
    },
  );

  // note() and enrich() text must survive $-patterns verbatim, verified by
  // reading the file back after calling the REAL commands (against a
  // throwaway BUGS_ROOT/BUGS_REGISTER) — never a hand copy of their regex.
  // A copy is exactly what let a regression in the shipped writer go uncaught.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    const prevRegister = process.env.BUGS_REGISTER;
    process.env.BUGS_ROOT = tmp;
    const registerPath = join(tmp, "register.html");
    process.env.BUGS_REGISTER = registerPath;
    try {
      // -- cmds.note --
      const noteBody = "## Summary\n\nOLD\n\n## Root cause\n\nx\n";
      writeRecord("B900", { id: "B900", title: "note fixture" }, noteBody);
      const dollarText = "Driver loses $100; also $& and $` and $'.";
      cmds.note(["B900", dollarText, "--section", "Summary"]);
      const afterNote = readRecord("B900").body;
      check(
        "note: $-patterns survive verbatim (real cmds.note)",
        afterNote.includes(dollarText),
        true,
      );
      check(
        "note: an unrelated section is left alone",
        afterNote.includes("## Root cause\n\nx"),
        true,
      );

      // -- cmds.enrich --
      writeCatalogue([
        {
          id: "B901",
          title: "enrich fixture",
          location: "apps/api/src/self-test.ts",
          severity: "low",
          register: "open",
          batch: null,
          source: "filed",
          filedAt: null,
          sensitive: false,
          sensitiveFor: [],
        },
      ]);
      writeRecord(
        "B901",
        { id: "B901", title: "enrich fixture" },
        "\n# B901 · enrich fixture\n\n## History\n",
      );
      // B902 has NO "## History" heading at all — both the "already has the
      // section" and "insert before History" branches used to fall through as
      // a silent no-op here.
      writeCatalogue([
        ...readCatalogue(),
        {
          id: "B902",
          title: "enrich fixture no history",
          location: "apps/api/src/self-test.ts",
          severity: "low",
          register: "open",
          batch: null,
          source: "filed",
          filedAt: null,
          sensitive: false,
          sensitiveFor: [],
        },
      ]);
      writeRecord(
        "B902",
        { id: "B902", title: "enrich fixture no history" },
        "\n# B902 · no history\n",
      );
      const html =
        '<span class="bug-id">B901</span>' +
        "<dt>Meant to do</dt><dd>Ship correct totals</dd>" +
        "<dt>Actually does</dt><dd>Off by $100 due to a $&amp; glitch</dd>" +
        '<div class="evidence">apps/api/src/self-test.ts:1 — $1 broke it</div>' +
        '<span class="bug-id">B902</span>' +
        "<dt>Meant to do</dt><dd>Ship correct totals</dd>" +
        "<dt>Actually does</dt><dd>Also broken, no History heading</dd>" +
        '<span class="bug-id">ZZZ</span>';
      writeFileSync(registerPath, html);
      cmds.enrich();
      const afterEnrich = readRecord("B901").body;
      const afterEnrichNoHistory = readRecord("B902").body;
      check(
        "enrich: a record with no '## History' heading gets the section appended, not skipped",
        afterEnrichNoHistory.includes("## Reported evidence") &&
          afterEnrichNoHistory.includes("Also broken, no History heading"),
        true,
      );
      check(
        "enrich: register HTML with $-patterns survives verbatim (real cmds.enrich)",
        afterEnrich.includes("Off by $100 due to a $& glitch"),
        true,
      );
      check(
        "enrich: writes a '## Reported evidence' section",
        afterEnrich.includes("## Reported evidence"),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevRegister === undefined) delete process.env.BUGS_REGISTER;
      else process.env.BUGS_REGISTER = prevRegister;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // cmds.render must escape severity/id into HTML, and inline() must not
  // mangle a snake_case identifier inside a code span. Exercise the REAL
  // command against a throwaway BUGS_ROOT/BUGS_RENDER_OUT, never the real
  // 211-bug dashboard.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const renderOut = join(tmp, "render.html");
    const prevRoot = process.env.BUGS_ROOT;
    const prevRenderOut = process.env.BUGS_RENDER_OUT;
    process.env.BUGS_ROOT = tmp;
    process.env.BUGS_RENDER_OUT = renderOut;
    try {
      cmds.file([
        "Render fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.note([
        "B1",
        "see `order_items_tenant_id` and **bold text** here",
        "--section",
        "Summary",
      ]);
      cmds.render([]);
      const html = readFileSync(renderOut, "utf8");
      check(
        "render: inline() does not mangle snake_case inside a code span",
        html.includes("<code>order_items_tenant_id</code>"),
        true,
      );
      check("render: ** emphasis still renders", html.includes("<strong>bold text</strong>"), true);
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevRenderOut === undefined) delete process.env.BUGS_RENDER_OUT;
      else process.env.BUGS_RENDER_OUT = prevRenderOut;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // history must dedupe on its marker, or Gate 4 grows the file every turn.
  const once = appendHistory("## History\n", "k1", "e", "d");
  check("appendHistory: idempotent on the same key", appendHistory(once, "k1", "e", "d"), once);
  check(
    "uniqueHistoryKey: discriminates a repeat of the same base",
    uniqueHistoryKey(once, "k1"),
    "k1#2",
  );

  // Wave colouring: pure, so it is asserted directly rather than through a
  // network-bound `next`. Two batches sharing a non-hub file must NEVER be
  // scheduled together, and no wave may exceed the standing agent cap.
  {
    const mk = (batch, sev) => ({
      batch,
      bugs: [{ id: "B1", severity: sev, title: "x" }],
      sensitive: [],
      inFlight: [],
      issue: null,
    });
    const ranked = rankBatches([mk("F02", "low"), mk("F01", "critical"), mk("F03", "high")]);
    check(
      "waves: ranked worst-severity-first, deterministic",
      ranked.map((b) => b.batch),
      ["F01", "F03", "F02"],
    );
    const conflicts = new Map([
      ["F01", new Map([["F03", new Set(["apps/api/src/a.ts"])]])],
      ["F03", new Map([["F01", new Set(["apps/api/src/a.ts"])]])],
    ]);
    const waves = computeWaves(ranked, conflicts, 4);
    check(
      "waves: a hard conflict is pushed out of the wave, not into it",
      waves.map((w) => w.map((b) => b.batch)),
      [["F01", "F02"], ["F03"]],
    );
    const five = ["F01", "F02", "F03", "F04", "F05"].map((b) => mk(b, "high"));
    check(
      "waves: never schedules more than the agent cap at once",
      computeWaves(rankBatches(five), new Map(), 4).map((w) => w.length),
      [4, 1],
    );

    // When busy batches ALONE fill the cap, no candidate is ever assigned
    // wave 0 — `waves[0]` is a hole `Array.prototype.map` skips over, and
    // JSON.stringify then serialises it as `null` instead of `[]`.
    const busyFour = ["F10", "F11", "F12", "F13"];
    const wavesWithBusy = computeWaves(rankBatches(five), new Map(), 4, busyFour);
    check(
      "waves: wave 1 is [] (never a hole) when busy batches alone fill the cap",
      wavesWithBusy[0],
      [],
    );
    check(
      "waves: JSON.stringify agrees — no null where an empty wave belongs",
      JSON.parse(JSON.stringify({ waves: wavesWithBusy })).waves[0],
      [],
    );
  }

  // `next`'s text output only ever warned about the HEAD's claimCheck — the
  // rest of wave 1 was printed as "safe to run alongside it" with no warning
  // even when their own claim checks failed identically.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const realLiveClaim = liveClaim;
    try {
      cmds.file([
        "alongside fixture A",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "high",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.file([
        "alongside fixture B",
        "--location",
        "apps/web/src/self-test.ts",
        "--severity",
        "high",
        "--batch",
        "F02",
        "--tier",
        "T1",
      ]);
      writeFileSync(BOARD(), JSON.stringify({ batches: { F01: 501, F02: 502 } }));
      liveClaim = () => ({ unknown: true, why: "network unreachable" });
      const shown = capture(() => cmds.next([]));
      check(
        "next: the alongside batch's own claimCheck is shown, not silently dropped",
        /F02[\s\S]*?⚠ claim check unavailable/.test(shown),
        true,
      );
    } finally {
      liveClaim = realLiveClaim;
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // `blocked`'s reason hardcoded "in-flight" even when the blocking batch was
  // held only by a REMOTE team.mjs lease — an operator who grepped the
  // ledger for a local in-flight row on that batch found none.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const SHARED = "apps/web/app/(dashboard)/lease-occupancy/page.tsx";
    const realLiveClaim = liveClaim;
    try {
      for (const [title, batch] of [
        ["lease occupancy fixture A", "F01"],
        ["lease occupancy fixture B", "F02"],
      ])
        cmds.file([
          title,
          "--location",
          SHARED,
          "--severity",
          "high",
          "--batch",
          batch,
          "--tier",
          "T1",
          "--files",
          SHARED,
        ]);
      writeFileSync(BOARD(), JSON.stringify({ batches: { F01: 701, F02: 702 } }));
      liveClaim = (issue) =>
        issue === 701
          ? { id: "rf-remote", leaseUntil: new Date("2099-01-01T00:00:00.000Z") }
          : null;
      const { blocked, busy } = selectBatches([]);
      check("blocked reason: a remote lease is reported busy", busy, ["F01"]);
      check(
        "blocked reason: names the holder as LEASED, not in-flight, when held only by a remote lease",
        blocked.map((b) => b.why),
        [`blocked by leased F01 — shares ${SHARED}`],
      );
      const shown = capture(() => cmds.next([]));
      check(
        "blocked reason: `next` prints 'blocked by leased F01', not 'in-flight'",
        /F02\s+blocked by leased F01/.test(shown),
        true,
      );
    } finally {
      liveClaim = realLiveClaim;
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The shared REG token grammar (scripts/campaign/reg-token.mjs) is the ONE
  // place `prove` and campaign-check both read now — they used to keep what a
  // comment called "a literal duplicate" that had actually drifted: `prove`
  // accepted REG-<id> at ANY digit count while campaign-check required
  // exactly 2-3 digits, so a single-digit id (B1..B9) could be proven but
  // could never be discharged — an unrepairable claim.
  {
    check(
      "reg-token: hasRegToken agrees across digit counts (B1, B12, B120, B1234)",
      ["B1", "B12", "B120", "B1234"].map((id) => hasRegToken(`REG-${id} passed`, id)),
      [true, true, true, true],
    );
    check(
      "reg-token: a token is never satisfied by a longer id sharing its prefix",
      hasRegToken("REG-B120 passed", "B12"),
      false,
    );
    check(
      "reg-token: manualVerificationIds ignores a token inside a fenced code block",
      [...manualVerificationIds("## Manual verification\n\n```\nREG-B120 do not use this\n```\n")],
      [],
    );
    check(
      "reg-token: manualVerificationIds ignores a bare prose mention outside any table row",
      [...manualVerificationIds("## Manual verification\n\nREG-B120 was the old token.\n")],
      [],
    );
    check(
      "reg-token: manualVerificationIds accepts a real table row",
      [...manualVerificationIds("## Manual verification\n\n| REG-B120 | click the thing |\n")],
      ["B120"],
    );
  }

  // in-flight is the local, offline-safe half of the claim exclusion: a row
  // someone is on must not be offered to a second agent.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "in-flight fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      const before = batchIndex().batches.get("F01");
      check("selection: a queued row is workable", before.bugs.length, 1);
      upsertLedgerRow("F01", { ...readShard("F01").rows[0], state: "in-flight" });
      const after = batchIndex().batches.get("F01");
      check("selection: an in-flight row is not workable", after.bugs.length, 0);
      check(
        "selection: in-flight ids are named, so `next` can say WHY it skipped",
        after.inFlight,
        ["B1"],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // `next --json` must be self-describing: a named head (not the whole wave
  // left for the caller to infer "index 0 is the head" from), plus the
  // cap/hubThreshold that produced the schedule — `waves --json` already
  // carries the latter, `next --json` did not.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "next --json fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      const out = capture(() => cmds.next(["--json", "--no-claims"]));
      const parsed = JSON.parse(out);
      check(
        "next --json: shape names the head, the schedule, and why anything was held back",
        Object.keys(parsed).sort(),
        [
          "alongside",
          "blocked",
          "busy",
          "cap",
          "eligible",
          "hubThreshold",
          "next",
          "parked",
          "skipped",
          "waves",
        ].sort(),
      );
      check("next --json: `next` names the head of wave 1", parsed.next?.batch, "F01");
      check("next --json: `alongside` is wave 1 minus the head", parsed.alongside, []);
      check(
        "next --json: cap/hubThreshold match the defaults waves --json exposes",
        parsed.cap,
        AGENT_CAP,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // liveClaim: a batch with NO board.json issue at all must be treated as
  // "unknown", never silently as "checked, and free" — the two used to
  // share the same `null` return, so such a batch was proposed with an
  // uncompletable `claim <issue#>` instruction. No network involved: `!issue`
  // returns synchronously before any gh call.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "no-issue fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      // No board.json at all — b.issue is undefined for every batch.
      const { waves, skipped } = selectBatches([]);
      const top = waves[0]?.[0];
      check(
        "liveClaim: a batch with no board issue is still offered, not silently skipped",
        top?.batch,
        "F01",
      );
      check(
        "liveClaim: the claimCheck message names the missing board card, not a generic failure",
        top?.claimCheck?.includes("no board card for F01"),
        true,
      );
      check(
        "liveClaim: it is never mistaken for a live claim (skipped list stays empty)",
        skipped.length,
        0,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── liveClaim vs team.mjs: the same comments, the same verdict ───────────
  // This file re-implements team.mjs's claim grammar, and every point of
  // divergence went the DANGEROUS way. The three cases below are the ones the
  // verify pass constructed and drove against both readers; each asserts the
  // verdict team.mjs reaches, computed from the same fixture comments with no
  // network. `readClaims` is pure precisely so this can exist.
  {
    const LEASE = "2099-01-01T00:00:00.000Z";
    const marked = (body) => ({ body: `${TEAM_MARKER}\n${body}` });
    const unmarked = (body) => ({ body });
    const CLAIM = `claim: id=rf-F11 lease-until=${LEASE}`;

    // (5a) An UNMARKED protocol-looking comment. team.mjs filters it out before
    // parsing, so the issue is FREE — but one such comment used to read as a
    // live lease here and shut the whole dispatcher down for every batch.
    check(
      "liveClaim: an unmarked `claim:` comment is not a lease (team.mjs ignores it)",
      readClaims([unmarked(CLAIM)]),
      null,
    );

    // (5b-2a) A REAL marked lease, plus an UNMARKED release. team.mjs never
    // sees the release, so the lease still stands; this file used to free it and
    // hand out a batch `team.mjs claim` would refuse with "held by rf-F11".
    check(
      "liveClaim: an unmarked `release:` does NOT free a marked lease",
      readClaims([marked(CLAIM), unmarked("release: id=rf-F11")])?.id,
      "rf-F11",
    );

    // (5b-2b) The same lease, released by a marked comment whose release line is
    // INDENTED. team.mjs anchors `^release:` with /m and no `\s*`, so it does
    // not match; this file's `^\s*` did.
    check(
      "liveClaim: an INDENTED `release:` does NOT free a marked lease",
      readClaims([marked(CLAIM), marked("  release: id=rf-F11")])?.id,
      "rf-F11",
    );

    // The positive controls, so the three above cannot pass by refusing to read
    // anything at all.
    check(
      "liveClaim: a marked lease with no release IS live",
      readClaims([marked(CLAIM)])?.id,
      "rf-F11",
    );
    check(
      "liveClaim: a marked, unindented release DOES free it",
      readClaims([marked(CLAIM), marked("release: id=rf-F11")]),
      null,
    );
    check(
      "liveClaim: an expired lease is not live",
      readClaims([marked("claim: id=rf-F11 lease-until=2000-01-01T00:00:00.000Z")]),
      null,
    );
    // Prose is still surfaced for a human to judge — never treated as a lock.
    const informal = readClaims([unmarked("Claimed for planning, do not take F11")]);
    check("liveClaim: prose is reported as informal, not as a lease", informal?.informal, true);

    // PAGINATION. gh returns one page unless asked otherwise, and page 1 is the
    // OLDEST 100 comments — while a claim is by construction the NEWEST. A
    // lease posted as comment #101 was therefore invisible to BOTH readers, so
    // the batch was not busy, occupied no capacity, and every hard conflict it
    // carried was dropped. Fixture pages, no network.
    const page1 = Array.from({ length: 100 }, (_, i) => ({
      id: 1000 + i,
      body: `${TEAM_MARKER}\nnote: routine chatter ${i}`,
    }));
    const page2 = [
      { id: 1100, body: `${TEAM_MARKER}\nclaim: id=rf-LONGLIVED lease-until=${LEASE}` },
    ];
    check(
      "pagination: page 1 alone — the pre-fix read — cannot see the lease at all",
      readClaims(page1),
      null,
    );
    check("pagination: the gh argv actually asks for every page", ghCommentsArgs(501), [
      "api",
      "--paginate",
      "--slurp",
      "repos/{owner}/{repo}/issues/501/comments?per_page=100",
    ]);
    check(
      "pagination: --paginate --slurp hands back an array of PAGES, flattened here",
      flattenCommentPages([page1, page2]).length,
      101,
    );
    check(
      "pagination: the lease posted as comment #101 IS live once the pages are joined",
      readClaims(flattenCommentPages([page1, page2]))?.id,
      "rf-LONGLIVED",
    );
    check(
      "pagination: flattening tolerates an already-flat payload and an empty one",
      [
        flattenCommentPages(page2).length,
        flattenCommentPages([]).length,
        flattenCommentPages(null).length,
      ],
      [1, 0, 0],
    );

    // LOWEST LIVE COMMENT ID WINS — team.mjs's documented compare-and-swap.
    // Fed in API order with the HIGHER id first, this file used to name the
    // wrong holder while team.mjs named the right one.
    const two = [
      { id: 2222, body: `${TEAM_MARKER}\nclaim: id=rf-HIGH lease-until=${LEASE}` },
      { id: 1111, body: `${TEAM_MARKER}\nclaim: id=rf-LOW lease-until=${LEASE}` },
    ];
    check(
      "two live claims: the LOWEST comment id wins, whatever the API order",
      readClaims(two)?.id,
      "rf-LOW",
    );
    check(
      "two live claims: reversing the input does not change the winner",
      readClaims([...two].reverse())?.id,
      "rf-LOW",
    );

    // The shared grammar is only shared if BOTH files still say it. There is
    // nothing to import — team.mjs is a CLI — so team.mjs's half is a source
    // grep for the load-bearing fragment. THIS file's half is NOT: grepping our
    // own source for the fragment is satisfied by the fragment literal on the
    // line below it, so removing --paginate from the real argv would leave the
    // check green. The local half is derived from the live value instead — the
    // argv the reader actually builds, and the winner readClaims actually
    // picks — which is the only half that can regress without the grep noticing.
    const teamSrc = readFileSync(join(dirname(SCRIPT_PATH), "..", "team", "team.mjs"), "utf8");
    const localArgv = ghCommentsArgs(1);
    for (const [what, fragment, hereHolds] of [
      [
        // The WHOLE expression, not just the array literal — a fragment of
        // '"--paginate", "--slurp"' alone is satisfied by a partial line and
        // does not cover the `.flat()` half at all: removing ONLY `.flat()`
        // from team.mjs (real regression, real mutation-probe) left the
        // narrower fragment matching and this whole grammar guard green,
        // while every lease over 100 comments became invisible to it —
        // `--paginate --slurp` hands back an ARRAY OF PAGES, and skipping the
        // flatten step means `.find`/`.sort` over live claims silently see
        // nothing past the first page's shape.
        "paginate the comment list AND flatten the resulting pages",
        '["--paginate", "--slurp"]) ?? []).flat()',
        () => localArgv.includes("--paginate") && localArgv.includes("--slurp"),
      ],
      [
        "ask for full pages",
        "per_page=100",
        () => localArgv.some((a) => a.includes("per_page=100")),
      ],
      [
        "take the lowest live comment id",
        ".sort((a, b) => a.commentId - b.commentId)",
        () => readClaims(two)?.id === "rf-LOW",
      ],
    ])
      check(
        `shared grammar: BOTH readers still ${what}`,
        [teamSrc.includes(fragment), hereHolds()],
        [true, true],
      );

    // Behavioural half of the same guard, independent of the source-grep
    // above: THIS file's own flattenCommentPages must actually flatten an
    // array of pages, so a mutation that broke the WHOLE reading path
    // (not just team.mjs's copy) cannot hide behind a source match alone.
    check(
      "shared grammar: flattenCommentPages actually flattens two fixture pages",
      flattenCommentPages([[{ id: 1, body: "x" }], [{ id: 2, body: "y" }]]).length,
      2,
    );
  }

  // ── wave occupancy ──────────────────────────────────────────────────────
  // Claiming a batch used to DELETE the constraints it carried. `computeWaves`
  // coloured only the candidate list, from which every in-flight/claimed batch
  // had already been removed, and the conflict graph treated an in-flight row
  // as closed — so after claiming F11, `deps` no longer reported F11<->F12 and
  // `next` cheerfully offered F12 to a second agent editing the same files.
  // The busy batch is now a pre-coloured occupant of wave 1: it holds a slot of
  // the cap, keeps its conflicts, and is never returned as a pick.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const SHARED = "apps/web/app/(dashboard)/occupancy/page.tsx";
    try {
      for (const [title, batch] of [
        ["occupancy fixture A", "F01"],
        ["occupancy fixture B", "F02"],
      ])
        cmds.file([
          title,
          "--location",
          SHARED,
          "--severity",
          "high",
          "--batch",
          batch,
          "--tier",
          "T1",
          "--files",
          SHARED,
        ]);
      check(
        "occupancy fixture: the two batches hard-conflict before anything is claimed",
        [...(batchConflicts(HUB_DEFAULT).get("F01")?.keys() ?? [])],
        ["F02"],
      );

      cmds.claim(["F01"]);
      const { waves, skipped, blocked, busy } = selectBatches(["--no-claims"]);
      check(
        "occupancy: the claimed batch is reported busy, not merely skipped",
        [busy, skipped.map((s) => s.batch)],
        [["F01"], ["F01"]],
      );
      // THE assertion. Before the fix this was ["F02"] — the conflict F01
      // carried vanished with F01, and wave 1 offered F02 straight away.
      check(
        "occupancy: the conflicting batch is NOT in wave 1 while F01 is in flight",
        waves[0]?.map((b) => b.batch) ?? [],
        [],
      );
      check(
        "occupancy: it is scheduled for wave 2 instead of dropped",
        waves[1]?.map((b) => b.batch) ?? [],
        ["F02"],
      );
      check(
        "occupancy: the reason names the batch holding it back",
        blocked.map((b) => [b.batch, b.blockedBy, b.files]),
        [["F02", ["F01"], [SHARED]]],
      );
      const shown = capture(() => cmds.next(["--no-claims"]));
      check(
        "occupancy: `next` says 'blocked by in-flight F01' rather than staying silent",
        /F02\s+blocked by in-flight F01/.test(shown),
        true,
      );
      // The same defect from the reporting side: `deps` filtered to `queued`
      // only, so the pair disappeared from the conflict report at exactly the
      // moment someone needed to see it.
      const dep = capture(() => cmds.deps([]));
      check(
        "occupancy: `deps` still lists the F01 <-> F02 pair after the claim",
        dep.includes("F01 <-> F02"),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── a hostile board.json reaches neither a shell nor the operator ───────
  // board.json is a checked-in file, but it is DATA: its issue values were
  // interpolated straight into an execSync template string (cmd.exe on win32),
  // so a crafted value executed a command whose output came back as the "JSON"
  // this file then failed to parse. Non-scalars were just as bad in the other
  // direction — `next` printed `(issue #[object Object])` above a claim
  // instruction nobody could run.
  {
    const HOSTILE = '501" & echo INJECTED-BY-BOARD-JSON & rem ';
    check(
      "board.json: a shell-metacharacter issue value is not an issue number",
      boardIssue(HOSTILE),
      null,
    );
    check(
      "board.json: a non-scalar is not an issue number (no [object Object])",
      [boardIssue({ issue: 501 }), boardIssue(["501"]), boardIssue(null), boardIssue(0)],
      [null, null, null, null],
    );
    check(
      "board.json: a plain positive integer still reads, whitespace and all",
      [boardIssue(501), boardIssue("501"), boardIssue(" 501 ")],
      [501, 501, 501],
    );
    check(
      "board.json: a leading-zero or signed value is refused rather than coerced",
      [boardIssue("0501"), boardIssue("-501"), boardIssue("501x"), boardIssue("#501")],
      [null, null, null, null],
    );

    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "hostile board fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      writeFileSync(BOARD(), JSON.stringify({ batches: { F01: HOSTILE } }));
      // The REAL CLI in a REAL child process: if the value reached a shell at
      // all, the injected `echo` would run before gh could fail.
      const shown = runCli(["next"], tmp);
      check("hostile board: `next` still exits 0", shown.code, 0);
      check(
        "hostile board: nothing was executed — the injected marker never appears",
        /INJECTED-BY-BOARD-JSON/.test(shown.out),
        false,
      );
      check(
        "hostile board: it is reported as a missing board card, the honest branch",
        /no board card for F01/.test(shown.out),
        true,
      );
      check(
        "hostile board: the claim instruction is a placeholder, not the hostile value",
        /claim it:\s+node scripts\/team\/team\.mjs claim <issue#>/.test(shown.out),
        true,
      );

      writeFileSync(BOARD(), JSON.stringify({ batches: { F01: { issue: 501 } } }));
      const objish = runCli(["next"], tmp);
      check(
        "hostile board: a non-scalar never prints as '(issue #[object Object])'",
        /\[object Object\]/.test(objish.out),
        false,
      );

      // `status` and `brief` used to read board.json RAW rather than through
      // boardIssue() — the exact same regression `next` was already fixed
      // for, just at two different call sites nobody had re-checked.
      writeFileSync(BOARD(), JSON.stringify({ batches: { F01: { n: 1 } } }));
      const briefOut = capture(() => cmds.brief(["F01"]));
      check(
        "board.json non-scalar: `brief` never prints '[object Object]'",
        briefOut.includes("[object Object]"),
        false,
      );
      const statusOut = capture(() => cmds.status(["F01"]));
      check(
        "board.json non-scalar: `status` never prints '[object Object]'",
        statusOut.includes("[object Object]"),
        false,
      );
      check(
        "board.json non-scalar: `status` falls back to the honest placeholder",
        statusOut.includes("  —  "),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── the carve-out must not bypass occupancy ─────────────────────────────
  // The sensitive test used to run FIRST in selectBatches' loop and `continue`,
  // so a parked batch never reached the busy determination. A carve-out batch
  // that was in flight — or held under a live team.mjs lease — therefore
  // occupied no slot of the agent cap and had every hard conflict it carried
  // dropped from the colouring, and `next` handed the batch editing the SAME
  // non-hub file to a second agent. Parking is a LABEL now, not an exit.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const SHARED = "apps/api/src/shared/totals.ts";
    const realLiveClaim = liveClaim;
    try {
      // F08's title trips the money carve-out; F09's does not. Both edit the
      // same non-hub file, so they hard-conflict.
      for (const [title, batch] of [
        ["carve-out fixture: invoice rounding", "F08"],
        ["adjacent fixture: same file, agent-safe", "F09"],
      ])
        cmds.file([
          title,
          "--location",
          SHARED,
          "--severity",
          "high",
          "--batch",
          batch,
          "--tier",
          "T1",
          "--files",
          SHARED,
        ]);
      writeFileSync(BOARD(), JSON.stringify({ batches: { F08: 601, F09: 602 } }));
      check(
        "carve-out occupancy fixture: F08 is parked and F09 is not",
        selectBatches(["--no-claims"]).parked.map((b) => b.batch),
        ["F08"],
      );
      check(
        "carve-out occupancy fixture: the two batches hard-conflict",
        [...(batchConflicts(HUB_DEFAULT).get("F08")?.keys() ?? [])],
        ["F09"],
      );

      // (i) the LOCAL path. The bypass needs F08 to be BOTH parked and in
      // flight, which is the ordinary state of a batch someone is part-way
      // through: claim it, then file another carve-out bug into it. Pre-fix,
      // the sensitive test hit `continue` before the in-flight test ever ran,
      // so busy came back EMPTY and `next` offered F09 outright.
      cmds.claim(["F08"]);
      cmds.file([
        "carve-out fixture: invoice rounding, second finding",
        "--location",
        SHARED,
        "--severity",
        "high",
        "--batch",
        "F08",
        "--tier",
        "T1",
        "--files",
        SHARED,
      ]);
      {
        const { waves, skipped, blocked, busy, parked } = selectBatches(["--no-claims"]);
        check(
          "carve-out occupancy: a parked batch that is in flight is BOTH parked and busy",
          [busy, parked.map((b) => b.batch), skipped.map((s) => s.batch)],
          [["F08"], ["F08"], ["F08"]],
        );
        check(
          "carve-out occupancy: F09 is NOT in wave 1 while the parked batch is in flight",
          waves[0]?.map((b) => b.batch) ?? [],
          [],
        );
        check(
          "carve-out occupancy: F09 is scheduled behind it, not dropped",
          waves[1]?.map((b) => b.batch) ?? [],
          ["F09"],
        );
        check(
          "carve-out occupancy: the reason names the parked batch holding it back",
          blocked.map((b) => [b.batch, b.blockedBy, b.files]),
          [["F09", ["F08"], [SHARED]]],
        );
        const shown = capture(() => cmds.next(["--no-claims"]));
        check(
          "carve-out occupancy: `next` does not offer F09 while F08 is in flight",
          /next agent-safe batch: F09/.test(shown),
          false,
        );
      }

      // (ii) the AUTHORITATIVE path: no local in-flight row at all, F08 held
      // only by a live team.mjs lease on its board card. Same conclusion.
      cmds.release(["F08"]);
      liveClaim = (issue) =>
        issue === 601
          ? { id: "rf-F08-owner", leaseUntil: new Date("2099-01-01T00:00:00.000Z") }
          : null;
      {
        const { waves, blocked, busy, parked } = selectBatches([]);
        check(
          "carve-out lease: a LEASED parked batch is busy, and still parked",
          [busy, parked.map((b) => b.batch)],
          [["F08"], ["F08"]],
        );
        check(
          "carve-out lease: F09 is NOT in wave 1 while the lease is live",
          waves[0]?.map((b) => b.batch) ?? [],
          [],
        );
        check(
          "carve-out lease: F09 keeps the conflict it inherited from the parked batch",
          blocked.map((b) => [b.batch, b.blockedBy]),
          [["F09", ["F08"]]],
        );
        const shown = capture(() => cmds.next([]));
        check(
          "carve-out lease: `next` does not offer F09 under a live lease on F08",
          /next agent-safe batch: F09/.test(shown),
          false,
        );
      }
      // A parked batch that is NOT busy must still never be offered, and must
      // not invent a blocker for its neighbour.
      liveClaim = () => null;
      {
        const { waves, busy } = selectBatches([]);
        check(
          "carve-out: an idle parked batch occupies nothing and blocks nothing",
          [busy, waves[0]?.map((b) => b.batch) ?? []],
          [[], ["F09"]],
        );
      }
    } finally {
      liveClaim = realLiveClaim;
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // brief must order its "## Bugs" blocks by discovery.md's own Ordering
  // line when one exists, not by ledger (id-ascending) order — the whole
  // point of the sequence is to tell a builder what to do FIRST.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const pipelineTmp = join(tmp, "pipeline");
    const prevRoot = process.env.BUGS_ROOT;
    const prevPipeline = process.env.BUGS_PIPELINE_DIR;
    process.env.BUGS_ROOT = tmp;
    process.env.BUGS_PIPELINE_DIR = pipelineTmp;
    try {
      // Filed in id order B1, B2, B3 — the Ordering below reverses that.
      for (const title of [
        "ordering fixture first",
        "ordering fixture second",
        "ordering fixture third",
      ])
        cmds.file([
          title,
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ]);
      mkdirSync(join(pipelineTmp, "2026-01-01-F01-ordering-fixture"), { recursive: true });
      writeFileSync(
        join(pipelineTmp, "2026-01-01-F01-ordering-fixture", "discovery.md"),
        "## Verdict\n\nok\n\n## Ordering\n\n`B3 -> B2 + B1`\n\n## File conflicts\n\nnone\n",
      );
      const out = capture(() => cmds.brief(["F01"]));
      const positions = ["B1", "B2", "B3"].map((id) => out.indexOf(`### ${id} ·`));
      check(
        "brief: '## Bugs' blocks follow discovery.md's Ordering, not ledger id order",
        positions[2] < positions[1] && positions[1] < positions[0],
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevPipeline === undefined) delete process.env.BUGS_PIPELINE_DIR;
      else process.env.BUGS_PIPELINE_DIR = prevPipeline;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // file: id allocation must consider ledger shards too, not just the
  // catalogue — a stale catalogue snapshot (the two-sessions-filing-at-once
  // case) used to hand out an id a shard already held, silently colliding.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file(["first fixture", "--location", "apps/api/src/self-test.ts", "--severity", "low"]);
      // Simulate an id already reserved in a shard with NO catalogue row at
      // all — exactly the shape of a concurrent session's ledger write that
      // landed while this session's catalogue snapshot was already stale.
      upsertLedgerRow("F09", {
        id: "B2",
        batch: "F09",
        tier: "T1",
        state: "queued",
        pr: null,
        proof: null,
        evidence: null,
      });
      cmds.file(["second fixture", "--location", "apps/api/src/self-test.ts", "--severity", "low"]);
      check(
        "file: id allocation is the union of catalogue AND ledger shard ids",
        readCatalogue().find((r) => r.title === "second fixture")?.id,
        "B3",
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // file: a genuine failure AFTER the catalogue write (not a validation
  // fail()) must restore the catalogue to its pre-write state, not leave a
  // dangling row with no record and no way back.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      const beforeRows = readCatalogue();
      check("file: starts from an empty catalogue", beforeRows.length, 0);
      // Force expand()'s writeRecord to throw a real exception: pre-create
      // the record PATH the next filed bug (B1) will land at, as a directory
      // rather than a file, so writeFileSync fails with EISDIR.
      mkdirSync(join(tmp, "bugs"), { recursive: true });
      mkdirSync(join(tmp, "bugs", "B1.md"));
      const attempt = runCli(
        [
          "file",
          "restore fixture",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ],
        tmp,
      );
      check(
        "file: a genuine post-catalogue-write failure exits non-zero",
        attempt.code !== 0,
        true,
      );
      check(
        "file: the catalogue is restored to its pre-write state on that failure",
        readCatalogue(),
        beforeRows,
      );
      // THE assertion: the ledger row `file` had just added (with --batch, it
      // always is one — mustBeNew:true guarantees it) must not survive as an
      // orphan. Before the fix, F01.jsonl kept a `{"id":"B1", ..., "state":
      // "queued"}` row here with no catalogue entry and no record.
      check(
        "file: the ledger row it just added is dropped too, not left as an orphan",
        readShard("F01").rows,
        [],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The commit scanner: a `(F##)` subject must fan out to every id in that
  // shard (the house convention names the batch, not the bug), and a bare
  // B-token must still match a zero-padded id.
  {
    const fixtureState = new Map([
      ["B04", { id: "B04", batch: "F20" }],
      ["B41", { id: "B41", batch: "F10" }],
      ["B42", { id: "B42", batch: "F10" }],
    ]);
    const log =
      "aaaaaaaaaaaa\tfix(routes): guard reopenStop and the stop/run transitions (F10) (#591)\n" +
      "bbbbbbbbbbbb\tfix(api): unrelated work, names nothing\n" +
      "cccccccccccc\tfix: deep-dive backlog B4 only\n";
    const { mentions: m, commits } = parseMentions(log, fixtureState);
    check("commit scan: counts every commit in the range", commits, 3);
    check(
      "commit scan: a (F##) subject fans out to every id in that shard",
      [...(m.get("B41") ?? []), ...(m.get("B42") ?? [])].map((h) => h.sha),
      ["aaaaaaaa", "aaaaaaaa"],
    );
    check(
      "commit scan: the fan-out detail says it matched via the batch, not the id",
      (m.get("B41") ?? [])[0]?.detail.includes("matched via batch F10"),
      true,
    );
    check(
      "commit scan (B1599): a bare B4 is not the register's B04, so it attaches nowhere",
      [m.has("B4"), m.has("B04")],
      [false, false],
    );
    check("commit scan: a commit naming nothing produces no event", m.has("B99"), false);
  }

  // B1599: only a real register id as written counts; never inside a "guide B3, B12" list, never a
  // part label ("B1-b1a"), never a typo or a future id. A legit filing or range still attaches.
  {
    const state = new Map(
      ["B01", "B03", "B12", "B16", "B1343", "B1352", "B1590"].map((id) => [id, { id }]),
    );
    const known = new Set(state.keys());
    const log =
      "a1a1a1a1a1a1\tfix(settings): show shortcut chips only for pages the viewer can open (UX guide B16)\n" +
      "a2a2a2a2a2a2\tfix(buyer): keep Pay on one line (UX guide B3, B12)\n" +
      "a3a3a3a3a3a3\tfix(buyer-invoice): label the pay button with the amount (UX guide B3)\n" +
      "a4a4a4a4a4a4\tfeat(registry): clone command and clone-mode register root (B1-b1a)\n" +
      "a5a5a5a5a5a5\tdocs(bugs): file B1590\n" +
      "a6a6a6a6a6a6\tdocs(bugs): register rows B1343-B1352\n" +
      "a7a7a7a7a7a7\tfix(api): typo names B1599 and future B9999\n" +
      "a8a8a8a8a8a8\tfix(web): B16 has its own fix here\n";
    const { mentions: m } = parseMentions(log, state, known);
    const shas = (id) => (m.get(id) ?? []).map((h) => h.sha);
    check("B1599: 'UX guide B16' does not attach to the register's B16", shas("B16"), ["a8a8a8a8"]);
    check(
      "B1599: 'UX guide B3, B12' attaches to neither B03 nor B12",
      [shas("B03"), shas("B12")],
      [[], []],
    );
    check(
      "B1599: a part label 'B1-b1a' attaches to nothing",
      [m.has("B1"), m.has("B01")],
      [false, false],
    );
    check("B1599: 'file B1590' still attaches", shas("B1590"), ["a5a5a5a5"]);
    check(
      "B1599: both ends of 'rows B1343-B1352' attach",
      [shas("B1343"), shas("B1352")],
      [["a6a6a6a6"], ["a6a6a6a6"]],
    );
    check(
      "B1599: a typo or future id attaches nowhere",
      [m.has("B1599"), m.has("B9999")],
      [false, false],
    );
  }

  // B1599: a --rescan over master's last 6000 subjects (the 334 that carry a B-token, taken at
  // fc1d7d1724; the rest name nothing) attaches nothing to B03-B22, whose records the "UX guide Bn"
  // commits used to fill. Run against this tree's own register ids.
  {
    const log = readFileSync(
      join(REPO_ROOT, "scripts", "campaign", "fixtures", "b1599-master-subjects.tsv"),
      "utf8",
    );
    // The register through registry-root (readCatalogue), never a hard-coded path.
    const ids = readCatalogue().map((r) => r.id);
    check("B1599 rescan: the register's ids were read", ids.length > 1000, true);
    const state = new Map(ids.map((id) => [id, { id }]));
    const { mentions: m, commits } = parseMentions(log, state, new Set(ids));
    const low = ids.filter((id) => /^B(0[3-9]|1\d|2[0-2])$/.test(id) && m.has(id));
    check("B1599 rescan fixture: 334 subjects scanned", commits, 334);
    check("B1599 rescan: nothing attaches to B03-B22", low, []);
  }

  // A subject carrying its OWN tab character must not truncate the scan —
  // `git log --format=%H%x09%s` is split on the FIRST tab only, not every
  // tab, or every id after the embedded tab becomes invisible.
  {
    const fixtureState = new Map([["B120", { id: "B120", batch: "F10" }]]);
    const tabbedLog = "dddddddddddd\tfix(routes): tabbed\tB120 theta\n";
    const { mentions: tabbed } = parseMentions(tabbedLog, fixtureState);
    check(
      "commit scan: a subject containing its own tab is not truncated at it",
      (tabbed.get("B120") ?? []).map((h) => h.sha),
      ["dddddddd"],
    );
  }

  // A commit subject carrying a literal HTML comment must not pre-occupy (or
  // corrupt) a History dedupe marker — appendHistory strips `<!--`/`-->` from
  // caller text before it ever becomes part of the body.
  {
    const poisoned = appendHistory(
      "\n## History\n",
      "commit-deadbee1",
      "commit",
      "poison <!--commit-deadbee1--> here",
    );
    check(
      "appendHistory: strips comment delimiters from caller text (marker injection)",
      poisoned.includes("<!--commit-deadbee1-->") &&
        (poisoned.match(/<!--commit-deadbee1-->/g) ?? []).length === 1,
      true,
    );
    // A later, GENUINE event for that same sha must still be able to land —
    // proof the poisoned text did not pre-occupy the marker a second time.
    const genuine = appendHistory(
      poisoned,
      "commit-deadbee1",
      "commit",
      "the real deadbee1 commit",
    );
    check(
      "appendHistory: a poisoned subject does not swallow the genuine marker",
      genuine === poisoned,
      true, // same key, so this IS the dedupe firing correctly — not a false negative
    );
  }

  // --rescan after a hand-stripped marker (the visible line survives, only
  // its <!--marker--> comment is gone) must heal — recognise the identical
  // marker-less line and skip it — rather than append a visible duplicate.
  {
    const original = appendHistory(
      "\n## History\n",
      "commit-5ca25cbb",
      "commit",
      "`5ca25cbb` a fix",
    );
    const handStripped = original.replace(" <!--commit-5ca25cbb-->", "");
    const rescanned = appendHistory(handStripped, "commit-5ca25cbb", "commit", "`5ca25cbb` a fix");
    check(
      "appendHistory: a hand-stripped marker heals instead of doubling the visible line",
      (rescanned.match(/a fix/g) ?? []).length,
      1,
    );
  }

  // `commitMentions`'s "no scan" note truncates a REAL sha to 8 chars but
  // must NOT truncate its literal fallback "the window" into "the wind".
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevAnchor = process.env.BUGS_SYNC_STATE;
    process.env.BUGS_SYNC_STATE = join(tmp, "sync-state.json");
    try {
      // --rescan forces the bounded-window branch (anchored = null)
      // regardless of any prior anchor state.
      const { note } = commitMentions(new Map(), ["--rescan"]);
      check(
        'commit scan: the literal fallback reads "the window", never "the wind"',
        note?.includes("the window"),
        true,
      );
    } finally {
      if (prevAnchor === undefined) delete process.env.BUGS_SYNC_STATE;
      else process.env.BUGS_SYNC_STATE = prevAnchor;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The anchor: a first run must anchor without re-deriving history, and the
  // run after it must scan only what landed since — never a rolling window an
  // event can scroll out of.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevAnchor = process.env.BUGS_SYNC_STATE;
    process.env.BUGS_SYNC_STATE = join(tmp, "sync-state.json");
    try {
      const first = commitMentions(new Map(), []);
      check(
        "commit scan: the first run anchors and does not re-derive history",
        first.mentions.size === 0 && /first run — anchored at [0-9a-f]{8}/.test(first.note ?? ""),
        true,
      );
      const head = git("git rev-parse HEAD").trim();
      check("commit scan: the anchor is persisted at HEAD", readSyncState().lastSha, head);
      const second = commitMentions(new Map(), []);
      check(
        "commit scan: the next run scans only since the anchor (nothing new here)",
        second.mentions.size === 0 && second.note === null,
        true,
      );
    } finally {
      if (prevAnchor === undefined) delete process.env.BUGS_SYNC_STATE;
      else process.env.BUGS_SYNC_STATE = prevAnchor;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The anchor must not advance until every record in this run has actually
  // been written. A mid-run crash (a corrupted record dying partway through
  // the per-bug loop) must leave the anchor at its PRE-scan position, so the
  // next run re-scans — and this time records — the same range instead of
  // silently skipping it forever. Drives a THROWAWAY git repo (never the
  // real one) so this can create real commits without side effects.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const campaignRoot = join(tmp, "campaign-fixture");
    const prevCwd = process.cwd();
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = campaignRoot;
    try {
      execSync("git init -q", { cwd: tmp, env: scrubbedGitEnv() });
      execSync('git config user.email "self-test@routeflow.local"', {
        cwd: tmp,
        env: scrubbedGitEnv(),
      });
      execSync('git config user.name "Self Test"', { cwd: tmp, env: scrubbedGitEnv() });
      writeFileSync(join(tmp, "seed.txt"), "seed\n");
      execSync("git add seed.txt", { cwd: tmp, env: scrubbedGitEnv() });
      execSync('git commit -q -m "initial"', { cwd: tmp, env: scrubbedGitEnv() });

      writeCatalogue([
        {
          id: "B1",
          title: "anchor fixture — the one that gets corrupted",
          location: "apps/api/src/self-test.ts",
          severity: "low",
          register: "open",
          batch: "F01",
          source: "filed",
          filedAt: null,
          sensitive: false,
          sensitiveFor: [],
        },
        {
          id: "B2",
          title: "anchor fixture — carries the commit event",
          location: "apps/api/src/self-test.ts",
          severity: "low",
          register: "open",
          batch: "F01",
          source: "filed",
          filedAt: null,
          sensitive: false,
          sensitiveFor: [],
        },
      ]);
      cmds.expand();

      // commitMentions' own `git` calls use the PROCESS cwd — chdir for the
      // duration of the sync calls below, restored in `finally`.
      process.chdir(tmp);

      // First sync: no anchor exists yet, so the "first run" branch fires
      // and persists synchronously — nothing is scanned, so there is no loop
      // for it to race against.
      cmds.sync(["--quiet"]);
      const anchor0 = readSyncState().lastSha;
      check("anchor-after-success: the first run anchors at HEAD", typeof anchor0, "string");

      // A new commit lands mentioning B2 — the event that must survive a
      // crash later in the SAME sync run.
      writeFileSync(join(tmp, "seed.txt"), "seed 2\n");
      execSync("git add seed.txt", { cwd: tmp, env: scrubbedGitEnv() });
      execSync('git commit -q -m "fix(routes): B2 gamma event that must not be lost"', {
        cwd: tmp,
        env: scrubbedGitEnv(),
      });

      // Corrupt B1's record so the per-bug loop dies while processing it —
      // B1 sorts before B2, so B2's event is never reached this run.
      writeFileSync(recordPath("B1"), "---\nnot valid front matter at all\n");

      const dying = runCli(["sync", "--quiet"], campaignRoot);
      check(
        "anchor-after-success: a corrupted record makes sync die non-zero",
        dying.code !== 0,
        true,
      );
      check(
        "anchor-after-success: the anchor did NOT advance past the crash",
        readSyncState().lastSha,
        anchor0,
      );

      // Repair B1 and re-run — the anchor is unchanged, so the SAME range is
      // scanned again and B2's event is recovered, not lost.
      writeRecord(
        "B1",
        { id: "B1", title: "anchor fixture — the one that gets corrupted" },
        "\n## History\n",
      );
      cmds.sync(["--quiet"]);
      check(
        "anchor-after-success: the next run recovers the event the crash did not lose",
        readRecord("B2").body.includes("gamma event"),
        true,
      );
      check(
        "anchor-after-success: the anchor now advances, past the fully-completed run",
        readSyncState().lastSha !== anchor0,
        true,
      );
    } finally {
      process.chdir(prevCwd);
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // --quiet must not swallow the two "an unscanned range" notes — Gate 4 is
  // the ONLY place sync ever runs unattended, and it always passes --quiet,
  // so a lost/unknown anchor used to drop the whole range with ZERO output
  // there, looking perfectly healthy.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    const prevAnchor = process.env.BUGS_SYNC_STATE;
    process.env.BUGS_ROOT = tmp;
    writeFileSync(join(tmp, "bugs.jsonl"), ""); // a register exists once it has a ledger file
    // The anchor is no longer inside BUGS_ROOT; keep it beside the fixture register.
    process.env.BUGS_SYNC_STATE = join(tmp, "sync-state.json");
    try {
      // First run: no anchor exists yet — the "not re-derived" note.
      const first = runCli(["sync", "--quiet"], tmp);
      check(
        "sync --quiet: the first-run 'not re-derived' note still reaches stderr",
        /not re-derived/.test(first.out),
        true,
      );

      // An anchor git has never seen (rebased away, a foreign clone) — the
      // "re-anchored, no scan" note.
      mkdirSync(tmp, { recursive: true });
      writeFileSync(
        join(tmp, "sync-state.json"),
        JSON.stringify({ lastSha: "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef" }),
      );
      const unknownAnchor = runCli(["sync", "--quiet"], tmp);
      check(
        "sync --quiet: the 're-anchored, no scan' note still reaches stderr",
        /no scan/.test(unknownAnchor.out),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevAnchor === undefined) delete process.env.BUGS_SYNC_STATE;
      else process.env.BUGS_SYNC_STATE = prevAnchor;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B1559: ~20 sessions in the main checkout run Gate 4's `sync --quiet` at once. Every run rewrote
  // EVERY record (the front-matter compare never matched: `sensitive` is a boolean in frontFor and the
  // string "false" once parsed), each with a truncate-then-write, so one sync read another's record
  // mid-write as empty and stamped front matter over the lost body (1191B -> 246B), and on Windows a
  // concurrent truncate left zero-filled bodies (158 records, 12-02 08:15Z). Pins: a no-op sync
  // writes nothing; a record on disk that is empty or zero-filled is never written over; eight syncs
  // racing over records they all want to change leave every record whole.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-b1559-"));
    const prevRoot = process.env.BUGS_ROOT;
    const prevAnchor = process.env.BUGS_SYNC_STATE;
    process.env.BUGS_ROOT = tmp;
    process.env.BUGS_SYNC_STATE = join(tmp, "sync-state.json");
    writeFileSync(join(tmp, "bugs.jsonl"), "");
    const rec = (id) => join(tmp, "bugs", `${id}.md`);
    const fileOne = () =>
      runCli(["file", "Fixture", "--location", "apps/api/src/x.ts", "--severity", "high"], tmp);
    const whole = (id) => {
      const b = readFileSync(rec(id));
      const t = b.toString("utf8");
      return !b.includes(0) && /^---\n[\s\S]*?\n---\n[\s\S]*\n## History\n- /.test(t);
    };
    try {
      for (let i = 0; i < 12; i++) fileOne(); // B1..B12
      runCli(["sync", "--quiet"], tmp);

      // (1) A no-op sync writes nothing: back-date every record, sync again, nothing moves.
      const past = new Date("2020-01-01T00:00:00Z");
      for (let i = 1; i <= 12; i++) utimesSync(rec(`B${i}`), past, past);
      runCli(["sync", "--quiet"], tmp);
      const moved = [];
      for (let i = 1; i <= 12; i++)
        if (statSync(rec(`B${i}`)).mtimeMs !== past.getTime()) moved.push(`B${i}`);
      check("REG-B1559: a no-op sync rewrites no record", moved, []);

      // (2) A torn read: B1 caught at 0 bytes, B2 zero-filled. Sync must not write over either.
      const b2len = statSync(rec("B2")).size;
      writeFileSync(rec("B1"), "");
      writeFileSync(rec("B2"), Buffer.alloc(b2len));
      const torn = runCli(["sync", "--quiet"], tmp);
      check(
        "REG-B1559: sync never writes over an empty or zero-filled record, and says so",
        {
          b1: statSync(rec("B1")).size,
          b2: readFileSync(rec("B2")).equals(Buffer.alloc(b2len)),
          refusedB1: /REFUSED to write B1\b/.test(torn.out),
          refusedB2: /REFUSED to write B2\b/.test(torn.out),
        },
        { b1: 0, b2: true, refusedB1: true, refusedB2: true },
      );
      for (let i = 1; i <= 2; i++) rmSync(rec(`B${i}`), { force: true });

      // (3) Eight syncs at once over records every one of them wants to change (front matter made
      // stale by hand), three rounds: every record stays whole (front matter, body, History).
      const ids = Array.from({ length: 10 }, (_, k) => `B${k + 3}`);
      const orchestrator = join(tmp, "race.mjs");
      writeFileSync(
        orchestrator,
        [
          'import { spawn } from "node:child_process";',
          "const [script, n] = process.argv.slice(2);",
          "const one = () => new Promise((res) => {",
          '  const p = spawn(process.execPath, [script, "sync", "--quiet"], { stdio: "ignore" });',
          '  p.on("close", res);',
          "});",
          "await Promise.all(Array.from({ length: Number(n) }, one));",
        ].join("\n"),
      );
      const broken = new Set();
      for (let round = 0; round < 3; round++) {
        for (const id of ids)
          writeFileSync(
            rec(id),
            readFileSync(rec(id), "utf8").replace(/^severity: .*$/m, "severity: stale"),
          );
        spawnSync(process.execPath, [orchestrator, SCRIPT_PATH, "8"], {
          env: { ...process.env, BUGS_SELF_TEST: "1" },
          timeout: 120000,
        });
        for (const id of ids) if (!whole(id)) broken.add(id);
      }
      check("REG-B1559: eight concurrent syncs leave every record whole", [...broken], []);
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevAnchor === undefined) delete process.env.BUGS_SYNC_STATE;
      else process.env.BUGS_SYNC_STATE = prevAnchor;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B1559 follow-up: the catalogue and the ledger shards were still truncate-then-write, and `sync`
  // read them with no lock, so a sync landing mid-write could read a torn shard and stamp a wrong
  // state, or read a torn catalogue and move its anchor past mentions it never matched. And a writer
  // killed between writeFileAtomic's temp write and its rename left a `*.tmp` behind, untracked under
  // the register prefix, which in clone mode fails the next write's dirty guard. Pins: no in-place
  // write of the catalogue or a shard is left; sync waits for a held shard lock and reads what the
  // holder wrote; a dead writer's temp files are swept by the next run and a live writer's are kept.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-b1559b-"));
    const prevRoot = process.env.BUGS_ROOT;
    const prevAnchor = process.env.BUGS_SYNC_STATE;
    process.env.BUGS_ROOT = tmp;
    process.env.BUGS_SYNC_STATE = join(tmp, "sync-state.json");
    writeFileSync(join(tmp, "bugs.jsonl"), "");
    try {
      // (1) Every catalogue and shard write (and the discharge rollback's restores) goes through
      // writeFileAtomic. Scans the command code only: fixtures below write shards by hand on purpose.
      const src = readFileSync(SCRIPT_PATH, "utf8");
      const prod = src.slice(0, src.indexOf('cmds["self-test"] = () =>'));
      const inPlace = prod
        .split("\n")
        .flatMap((l, i) =>
          /(^|[\s;{])writeFileSync\((CATALOGUE\(\)|shardPath\(|shardFile\b|rp,)/.test(l)
            ? [i + 1]
            : [],
        );
      check("REG-B1559b: no in-place write of the catalogue or a ledger shard", inPlace, []);

      // (2) `tier` holds F01's lock mid-write; a sync started meanwhile must wait behind that lock and
      // then read the new tier, never the shard as it stood before (or mid-write).
      runCli(
        [
          "file",
          "Raced",
          "--location",
          "apps/api/src/raced.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ],
        tmp,
      );
      runCli(["sync", "--quiet"], tmp);
      const race = gatedRaceArgv(
        tmp,
        { args: ["tier", "B1", "T2", "--why", "re-analysed inside the B1559 race test"] },
        { args: ["sync", "--quiet"] },
        { lock: `${shardPath("F01")}.lock`, tag: "-b1559b" },
      );
      let raced = { code: 0, out: "" };
      try {
        raced = {
          code: 0,
          out: execSync("node " + race.argv, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      let exits = null;
      try {
        exits = JSON.parse(raced.out.trim().split("\n").pop()).map((c) => c.code);
      } catch {
        /* reported through the check below */
      }
      check(
        "REG-B1559b: sync waits for a held shard lock, then reads what the holder wrote",
        {
          blocked: blockedBehind(race),
          exits,
          ledger: readShard("F01").rows.find((r) => r.id === "B1")?.tier ?? null,
          record: readRecord("B1")?.front.tier ?? null,
        },
        { blocked: race.lockPath, exits: [0, 0], ledger: "T2", record: "T2" },
      );

      // (3) Temp files named the way writeFileAtomic names them: a dead writer's (the pid of a child
      // that has exited) beside a record, a shard and the catalogue, plus a live writer's (this pid).
      const dead = spawnSync(process.execPath, ["-e", ""]).pid;
      const strays = [
        join(tmp, "bugs", `B1.md.${dead}.0badc0de.tmp`),
        join(tmp, "status", `F01.jsonl.${dead}.0badc0de.tmp`),
        join(tmp, `bugs.jsonl.${dead}.0badc0de.tmp`),
      ];
      const live = join(tmp, "bugs", `B1.md.${process.pid}.0badc0de.tmp`);
      for (const f of [...strays, live]) writeFileSync(f, "torn");
      runCli(["list"], tmp);
      check(
        "REG-B1559b: the next run sweeps a dead writer's temp files and keeps a live writer's",
        {
          left: strays
            .filter((f) => existsSync(f))
            .map((f) => relative(tmp, f).split(sep).join("/")),
          live: existsSync(live),
        },
        { left: [], live: true },
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      if (prevAnchor === undefined) delete process.env.BUGS_SYNC_STATE;
      else process.env.BUGS_SYNC_STATE = prevAnchor;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // A bug that revisits a state (regressed then refixed) must log EVERY visit.
  // Exercised through the REAL cmds.sync against a throwaway BUGS_ROOT — the
  // defect was that sync PRINTED the second transition while the marker dedupe
  // silently dropped it, so only a read-back of the record can catch it.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      writeCatalogue([
        {
          id: "B950",
          title: "sync revisit fixture",
          location: "apps/api/src/self-test.ts",
          severity: "low",
          register: "open",
          batch: "F01",
          source: "filed",
          filedAt: null,
          sensitive: false,
          sensitiveFor: [],
        },
      ]);
      cmds.expand();
      const setState = (state) =>
        upsertLedgerRow("F01", {
          id: "B950",
          batch: "F01",
          tier: "T1",
          state,
          pr: null,
          proof: null,
          evidence: null,
        });
      for (const s of ["done", "queued", "done"]) {
        setState(s);
        cmds.sync(["--quiet"]);
      }
      const body = readRecord("B950").body;
      check(
        "sync: done -> queued -> done logs TWO done lines (revisited state is not swallowed)",
        (body.match(/\*\*done\*\*/g) || []).length,
        2,
      );
      check(
        "sync: the intervening queued transition is logged too",
        (body.match(/\*\*queued\*\*/g) || []).length,
        1,
      );
      const settled = readRecord("B950").body;
      cmds.sync(["--quiet"]);
      check("sync: a no-change re-run appends nothing", readRecord("B950").body, settled);
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // A ledger-only front-matter field with no representation in the header
  // line or History (tier) must still reach the record — sync used to gate
  // its write on `body !== before` alone, so a tier move landed in the
  // ledger and never in the record at all.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "tier drift fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      check("tier drift fixture: starts at T1", readRecord("B1").front.tier, "T1");
      upsertLedgerRow("F01", { ...readShard("F01").rows[0], tier: "T3" });
      cmds.sync(["--quiet"]);
      check(
        "sync: a tier-only ledger change reaches the record (front-matter drift, not body drift)",
        readRecord("B1").front.tier,
        "T3",
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B470: sync's write path must refuse a shrinking re-render outright — a
  // torn/racing read must never let it permanently replace a record's real
  // content with something smaller. Exercised in-process (no `runCli` spawn,
  // per L-182/B454 — the self-test already spawns enough) by calling
  // `safeWriteRecord` directly with the SAME record id the fixture already
  // wrote a full body+History for, the same function `cmds.sync` itself now
  // calls to write.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "shrink-guard fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      const before = readRecord("B1");
      const goodBody = before.body;

      const capturedStderr = [];
      const realWrite = process.stderr.write.bind(process.stderr);
      process.stderr.write = (chunk, ...rest) => {
        capturedStderr.push(String(chunk));
        return realWrite(chunk, ...rest);
      };
      let accepted;
      try {
        accepted = safeWriteRecord("B1", before.front, "way too short");
      } finally {
        process.stderr.write = realWrite;
      }

      check("safeWriteRecord: refuses a body shorter than what's on disk", accepted, false);
      check(
        "safeWriteRecord: the refusal is loud (reaches stderr)",
        capturedStderr.some((l) => /REFUSED/.test(l)),
        true,
      );
      check(
        "safeWriteRecord: a refused write leaves the on-disk record byte-identical",
        readRecord("B1").body,
        goodBody,
      );

      // The other half of the same guard: dropping a History anchor while
      // keeping (or growing) total length must refuse too — length alone
      // would miss a same-size or larger rewrite that still lost a line.
      const anchor = goodBody.match(/<!--([^>]+)-->/)?.[1];
      const bodyMinusAnchor = goodBody.replace(`<!--${anchor}-->`, "") + " ".repeat(64);
      const accepted2 = safeWriteRecord("B1", before.front, bodyMinusAnchor);
      check(
        "safeWriteRecord: refuses a same-size body that drops a History anchor",
        accepted2,
        false,
      );
      check(
        "safeWriteRecord: that refusal also leaves the record untouched",
        readRecord("B1").body,
        goodBody,
      );

      // A pure History append — the normal, expected case — must still be
      // allowed: longer, and it carries every anchor the disk already has.
      const appended = appendHistory(goodBody, "self-test-append", "note", "guard allows growth");
      const accepted3 = safeWriteRecord("B1", before.front, appended);
      check("safeWriteRecord: allows a pure History append", accepted3, true);
      check(
        "safeWriteRecord: the appended body actually reached disk",
        readRecord("B1").body,
        appended,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // replaceSection must be bounded by the NEXT heading of any kind, not one
  // fixed heading name — an anchor bound to "## History" specifically deleted
  // every section in between when a different heading came first.
  {
    const withGap = "\n## Reported evidence\n\nOLD\n\n## Summary\n\nKEEP ME\n\n## History\n\n- e\n";
    const replaced = replaceSection(withGap, "Reported evidence", "NEW");
    check(
      "replaceSection: bounded by the next heading, not a fixed one",
      replaced?.includes("KEEP ME") && replaced?.includes("NEW") && !replaced?.includes("OLD"),
      true,
    );
  }

  // "B04" and "B4" must compare equal — the nine zero-padded ids predate this
  // convention and are never migrated on disk, only normalised at comparison.
  check("normId: B04 and B4 are the same bug", normId("B04") === normId("B4"), true);
  check("normId: case-insensitive", normId("b4") === normId("B4"), true);

  // the ledger must hold exactly one row per id, repo-wide.
  const seen = new Map();
  let dupes = 0;
  for (const f of readdirSync(STATUS_DIR()).filter((n) => n.endsWith(".jsonl")))
    for (const r of readShard(f.replace(/\.jsonl$/, "")).rows) {
      if (seen.has(r.id)) dupes++;
      seen.set(r.id, true);
    }
  check("ledger: one row per bug id across all shards", dupes, 0);

  // A ledger row with no catalogue row at all is an ORPHAN — invisible to
  // `list`/`stats`/`next` and every gate — which is exactly what a
  // half-rolled-back `file` failure used to leave behind (the catalogue was
  // restored, the freshly-added ledger row was not).
  {
    const catalogueIds = new Set(readCatalogue().map((r) => r.id));
    const orphans = [];
    for (const f of readdirSync(STATUS_DIR()).filter((n) => n.endsWith(".jsonl")))
      for (const r of readShard(f.replace(/\.jsonl$/, "")).rows)
        if (!catalogueIds.has(r.id)) orphans.push(r.id);
    check("every ledger row has a matching catalogue row (no orphans)", orphans, []);
  }

  // The catalogue must never describe a different bug than its own ledger
  // row or record — `file` used to write the catalogue BEFORE the ledger
  // upsert that could fail(), so a refused concurrent write could leave a
  // catalogue row naming one session's title/batch while the ledger row (and
  // the record) belonged to another.
  {
    const state = readState();
    const drift = [];
    for (const b of readCatalogue()) {
      const st = state.get(b.id);
      if (st && st.batch !== b.batch)
        drift.push(`${b.id}: catalogue batch "${b.batch}" != ledger batch "${st.batch}"`);
      const rec = readRecord(b.id);
      if (rec && rec.front.title !== b.title)
        drift.push(`${b.id}: catalogue title "${b.title}" != record title "${rec.front.title}"`);
    }
    check("catalogue/ledger/record agree on batch and title for every row", drift, []);
  }

  // every catalogue row should have a record, or `brief` renders holes.
  const missing = readCatalogue()
    .filter((b) => !existsSync(recordPath(b.id)))
    .map((b) => b.id);
  check("every catalogue row has a record", missing, []);

  // The body's baked-in header line must match its own front matter — it used
  // to be written once at creation and never refreshed, so a re-batch or a
  // state change never touched it (B32 still said "Batch F11", B211 still
  // said "State uncampaigned" long after the ledger moved on).
  const headerDrift = [];
  for (const f of readdirSync(RECORD_DIR()).filter((n) => n.endsWith(".md"))) {
    const { front, body: b } = parseRecord(readFileSync(join(RECORD_DIR(), f), "utf8"));
    const m = /^\*\*Location\*\*.*$/m.exec(b);
    if (!m) continue; // no header line yet (shouldn't happen for an expanded record)
    if (m[0] !== renderHeaderLine(front)) headerDrift.push(f);
  }
  check("record header line matches its own front matter", headerDrift, []);

  // Every history entry must be exactly ONE line. A detail containing a newline
  // used to split the entry and leave loose prose floating in the section
  // (B32/B34/B129/B146 all carried one), which reads as a corrupted record.
  const strays = [];
  for (const f of readdirSync(RECORD_DIR()).filter((n) => n.endsWith(".md"))) {
    const t = readFileSync(join(RECORD_DIR(), f), "utf8");
    const i = t.indexOf("## History");
    if (i < 0) continue;
    for (const l of t.slice(i).split("\n"))
      if (l.trim() && !l.startsWith("- ") && !l.startsWith("#"))
        strays.push(`${f}: ${l.slice(0, 40)}`);
  }
  check("history: every entry is a single line", strays, []);

  // Exactly one History heading per record. A second one means a $-pattern in
  // caller text was expanded into the body by a string replacement — enrich hit
  // this on B109, whose evidence says "$235.00 vs PERCENT's $181.05", so `$1`
  // became the captured heading. Cheaper to diagnose than the stray-line check.
  const multiHistory = readdirSync(RECORD_DIR())
    .filter((n) => n.endsWith(".md"))
    .filter(
      (n) =>
        (readFileSync(join(RECORD_DIR(), n), "utf8").match(/^## History$/gm) || []).length !== 1,
    );
  check("exactly one '## History' heading per record", multiHistory, []);

  // `discharge` must be atomic across its row loop: an IO failure part-way
  // through used to leave half the batch `done` and half still `proven`,
  // with no rollback, and exit with a raw Node stack trace instead of a
  // `bugs:` message. Force the SECOND row's own record read to throw by
  // replacing its record path with a directory.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "atomic discharge fixture A",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.file([
        "atomic discharge fixture B",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B1", "--pr", "910", "--proof", "REG-B1 jest: fixture A"]);
      cmds.prove(["B2", "--pr", "910", "--proof", "REG-B2 jest: fixture B"]);
      const before = readShard("F01").rows.map((r) => ({ id: r.id, state: r.state }));

      rmSync(recordPath("B2"), { recursive: true, force: true });
      mkdirSync(recordPath("B2"));

      const attempt = runCli(
        [
          "discharge",
          "F01",
          "--evidence",
          "Railway deploy 1234abcd SUCCESS; Actions run 999 green against it",
        ],
        tmp,
      );
      check("discharge: an IO failure mid-batch exits non-zero", attempt.code !== 0, true);
      check(
        "discharge: the failure prints a bugs: message, never a raw stack trace",
        [/^bugs: /m.test(attempt.out), /\bat .*\.m?js:\d+:\d+/.test(attempt.out)],
        [true, false],
      );
      check(
        "discharge: the shard is rolled back whole, not left half-done",
        readShard("F01").rows.map((r) => ({ id: r.id, state: r.state })),
        before,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The CLI entry point must never let a genuinely UNANTICIPATED exception
  // (one `fail()` never saw coming) surface as a raw Node stack trace — this
  // is a CLI a hook shells out to. A malformed catalogue line throws a real
  // SyntaxError straight out of readCatalogue's unguarded JSON.parse, which
  // nothing downstream of it catches.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      mkdirSync(tmp, { recursive: true });
      writeFileSync(join(tmp, "bugs.jsonl"), "not json at all\n");
      const attempt = runCli(["list"], tmp);
      check(
        "unexpected failure: a genuinely unanticipated exception exits non-zero",
        attempt.code !== 0,
        true,
      );
      check(
        "unexpected failure: prints ONE 'bugs: unexpected failure in <cmd> —' line, never a stack trace",
        [
          /^bugs: unexpected failure in list —/m.test(attempt.out),
          /\bat .*\.m?js:\d+:\d+/.test(attempt.out),
        ],
        [true, false],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The T2 evidence rule. A refusal path cannot be exercised in-process
  // (`fail` exits), so the refusal runs the REAL CLI in a child process and
  // asserts BOTH the non-zero exit and that nothing was written.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const BATCH_EV = "Railway deploy 1234abcd SUCCESS; Actions run 999 E2E green against it";
    const ROW_EV = "Actions run 999 job 42: spec 28 REG-B1 passed against deploy 1234abcd";
    try {
      cmds.file([
        "T2 discharge fixture",
        "--location",
        "apps/web/e2e/self-test.spec.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T2",
      ]);
      cmds.file([
        "T1 discharge fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B1", "--pr", "601", "--proof", "REG-B1 e2e: the deployed build shows the fix"]);
      cmds.prove(["B2", "--pr", "601", "--proof", "REG-B2 jest: the total rounds to cents"]);

      const refused = runCli(["discharge", "F01", "--evidence", BATCH_EV], tmp);
      check("discharge: refuses a T2 row given only batch-wide evidence", refused.code !== 0, true);
      check(
        "discharge: refuses BEFORE writing anything (no partial discharge)",
        readShard("F01").rows.map((r) => r.state),
        ["proven", "proven"],
      );

      cmds.discharge(["F01", "--evidence", BATCH_EV, "--evidence-B1", ROW_EV]);
      const byId = new Map(readShard("F01").rows.map((r) => [r.id, r]));
      check(
        "discharge: the T2 row carries its OWN dischargeEvidence",
        byId.get("B1")?.dischargeEvidence,
        ROW_EV,
      );
      check(
        "discharge: the T1 row carries the batch string as `evidence`, never as dischargeEvidence",
        [byId.get("B2")?.evidence, byId.get("B2")?.dischargeEvidence],
        [BATCH_EV, undefined],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // discharge's rollback used to restore the SHARD only — a record already
  // written before a mid-batch failure kept `state: done`/`closed: yes` and a
  // permanent History line for a discharge that never happened, while the
  // shard (and the CLI's own message) claimed a full rollback. Replacing the
  // SECOND row's record with a DIRECTORY forces the loop to throw on that
  // row, after the first row's record has already been written — exactly the
  // ordering that used to leave one record correctly rolled back (never
  // touched) and the other permanently wrong (touched, then abandoned).
  //
  // B2065 — why a directory and not `chmod 0o444`: permission bits are
  // advisory for uid 0, which bypasses them, so the read-only fixture made
  // the write SUCCEED under root, the discharge complete, and all six
  // assertions below fail. CI containers and this repo's cloud lanes run as
  // root, so the one fixture that proved the rollback was also the one
  // fixture that could not run there. EISDIR is enforced by the kernel for
  // every uid — root included — so the failure this drives is now the same
  // failure for everyone, and nothing here is skipped or softened under root.
  // It is also the exact IO failure discharge's own rollback comment names
  // ("a record path replaced by a directory").
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    let blockedRecordPath = null;
    try {
      for (const title of ["rollback fixture A", "rollback fixture B", "rollback fixture C"])
        cmds.file([
          title,
          "--location",
          "apps/api/src/rollback-fixture.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ]);
      cmds.prove(["B1", "--pr", "970", "--proof", "REG-B1 jest: rollback fixture A"]);
      cmds.prove(["B2", "--pr", "971", "--proof", "REG-B2 jest: rollback fixture B"]);
      cmds.prove(["B3", "--pr", "972", "--proof", "REG-B3 jest: rollback fixture C"]);
      check(
        "rollback fixture: all three rows proven",
        readShard("F01").rows.map((r) => r.state),
        ["proven", "proven", "proven"],
      );

      const shardBefore = readFileSync(shardPath("F01"), "utf8");
      // B2's own bytes are deliberately NOT captured: it becomes a directory
      // below, so its assertion is structural (see the check for it).
      const recordsBefore = new Map(
        ["B1", "B3"].map((id) => [id, readFileSync(recordPath(id), "utf8")]),
      );

      // `ready` (built from readShard's row order, which is FILE order —
      // append order here) processes B1 before B2 — replace B2's record with
      // a directory so the failure lands strictly AFTER B1's record has
      // already been written, and strictly BEFORE B3's ever is. The throw
      // comes from the loop's own pre-write `readFileSync` of B2's path
      // (EISDIR), which is inside the same try/catch as the write, on the
      // same row, after B2's ledger row has already been mutated — so the
      // shard restore and the B1 record restore are both still exercised.
      blockedRecordPath = recordPath("B2");
      rmSync(blockedRecordPath, { force: true });
      mkdirSync(blockedRecordPath, { recursive: true });

      const result = runCli(
        ["discharge", "F01", "--evidence", "rolled-back discharge fixture run, well over 40 chars"],
        tmp,
      );
      check("rollback: discharge fails loudly on the unwritable record", result.code !== 0, true);
      check(
        "rollback: it fails for the IO reason, not a validation refusal",
        /rolled back to its pre-discharge state/.test(result.out),
        true,
      );

      const shardAfter = readFileSync(shardPath("F01"), "utf8");
      check("rollback: the shard is byte-identical to before the attempt", shardAfter, shardBefore);
      // B1 was WRITTEN before the failure, B3 never was — the pair is the
      // whole point: the first proves the record restore ran, the second
      // proves the abandoned rows were left alone.
      for (const id of ["B1", "B3"])
        check(
          `rollback: ${id}'s record is byte-identical to before the attempt`,
          readFileSync(recordPath(id), "utf8"),
          recordsBefore.get(id),
        );
      // B2's path is the blocker itself. It cannot be compared by bytes, so
      // assert the equivalent: still a directory, and still empty — nothing
      // was written into or through it, and the rollback did not replace it.
      check(
        "rollback: B2's blocked record path is still an empty directory",
        statSync(blockedRecordPath).isDirectory() && readdirSync(blockedRecordPath).length === 0,
        true,
      );
      check(
        "rollback: every row is still `proven`, none stuck at `done` from the abandoned attempt",
        readShard("F01").rows.map((r) => r.state),
        ["proven", "proven", "proven"],
      );
    } finally {
      // No permission bits to restore any more — the blocker is an ordinary
      // empty directory, which the recursive rmSync below removes outright.
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // discharge's identical-evidence guard must be normalized (trim, collapse
  // whitespace, lowercase) the SAME way campaign-check.mjs's own warning is —
  // a trailing space or a case difference must not let this guard admit two
  // rows' evidence as distinct when the gate would still see them as one.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "T2 normalisation fixture A",
        "--location",
        "apps/web/e2e/self-test.spec.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T2",
      ]);
      cmds.file([
        "T2 normalisation fixture B",
        "--location",
        "apps/web/e2e/self-test.spec.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T2",
      ]);
      cmds.prove(["B1", "--pr", "610", "--proof", "REG-B1 e2e: fixture A"]);
      cmds.prove(["B2", "--pr", "610", "--proof", "REG-B2 e2e: fixture B"]);

      const evA = "Actions run 999 job 42: spec 28 REG-B1 passed against deploy 1234abcd";
      const evB = `  ${evA.toUpperCase()}  `; // same text: differs only by case + surrounding space
      const attempt = runCli(
        [
          "discharge",
          "F01",
          "--evidence",
          "Railway deploy 1234abcd SUCCESS; Actions run 999 E2E green against it",
          "--evidence-B1",
          evA,
          "--evidence-B2",
          evB,
        ],
        tmp,
      );
      check(
        "discharge: refuses two rows given evidence differing only by case/whitespace",
        attempt.code !== 0,
        true,
      );
      check(
        "discharge: the refusal wrote nothing",
        readShard("F01").rows.map((r) => r.state),
        ["proven", "proven"],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The byte-identical-evidence guard must be scoped to the WHOLE ledger, not
  // just one call — `discharge` is per-batch, so a string reused across TWO
  // SEPARATE discharge calls (a second batch, a later session) used to sail
  // through both, and campaign-check then had to call the second one
  // "grandfathered" instead of refusing it outright.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const EV = "Actions run 999 job 42: spec 28 REG-B1 passed against deploy 1234abcd";
    try {
      cmds.file([
        "T2 cross-batch fixture A",
        "--location",
        "apps/web/e2e/self-test.spec.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T2",
      ]);
      cmds.file([
        "T2 cross-batch fixture B",
        "--location",
        "apps/web/e2e/self-test.spec.ts",
        "--severity",
        "low",
        "--batch",
        "F02",
        "--tier",
        "T2",
      ]);
      cmds.prove(["B1", "--pr", "620", "--proof", "REG-B1 e2e: fixture A"]);
      cmds.prove(["B2", "--pr", "620", "--proof", "REG-B2 e2e: fixture B"]);
      cmds.discharge([
        "F01",
        "--evidence",
        "Railway deploy 1234abcd SUCCESS; Actions run 999 green against it",
        "--evidence-B1",
        EV,
      ]);
      const cross = runCli(
        [
          "discharge",
          "F02",
          "--evidence",
          "Railway deploy 1234abcd SUCCESS; Actions run 999 green against it",
          "--evidence-B2",
          EV,
        ],
        tmp,
      );
      check(
        "discharge: refuses evidence reused across a SEPARATE batch's discharge call",
        cross.code !== 0,
        true,
      );
      check(
        "discharge: the cross-batch refusal wrote nothing to F02",
        readShard("F02").rows[0].state,
        "proven",
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T3 rows: `prove` must require and validate a `--build-plan` naming a real
  // file whose "## Manual verification" section carries this exact REG-B###
  // token — without it campaign-check can never discharge the row (no writer
  // exists for the `buildPlan` field it needs) and `npm run verify` goes red
  // repo-wide the first time such a row is proven.
  //
  // The plan file itself lives INSIDE the repo (not the throwaway BUGS_ROOT):
  // --build-plan is validated against REPO_ROOT, this script's own fixed
  // location, never the ledger override — so a real relative path is the only
  // way to prove the acceptance case, and an absolute path (even one inside
  // the repo) or a `../`-escaping one must be refused before either resolves.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    // `.campaign/` is the gitignored, machine-local scratch dir: a fixture never writes into the
    // register tree (B428), which a crash would otherwise leave dirty in a tracked directory.
    const relPlanPath = ".campaign/self-test-buildplan/plan.md";
    const planDir = join(REPO_ROOT, ".campaign", "self-test-buildplan");
    const planPath = join(REPO_ROOT, ...relPlanPath.split("/"));
    mkdirSync(planDir, { recursive: true });
    try {
      cmds.file([
        "T3 build-plan fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T3",
      ]);

      const noPlan = runCli(
        ["prove", "B1", "--pr", "701", "--proof", "REG-B1 manual verification row"],
        tmp,
      );
      check("prove: refuses a T3 row with no --build-plan", noPlan.code !== 0, true);
      check("prove: the refusal wrote nothing", readShard("F01").rows[0].state, "queued");

      // Absolute — even a REAL file inside the repo must be refused: the
      // field is persisted verbatim, so an absolute path leaks a local
      // machine's username/drive letter into a repo that goes public for CI,
      // and resolves to nothing on any other checkout.
      writeFileSync(planPath, "## Manual verification\n\n| REG-B1 | verified by hand |\n");
      const absolute = runCli(
        [
          "prove",
          "B1",
          "--pr",
          "701",
          "--proof",
          "REG-B1 manual verification row",
          "--build-plan",
          planPath,
        ],
        tmp,
      );
      check("prove: refuses an absolute --build-plan path", absolute.code !== 0, true);
      check(
        "prove: the absolute-path refusal wrote nothing",
        readShard("F01").rows[0].state,
        "queued",
      );

      // ../-escape — relative, but outside the repo root.
      const escaping = runCli(
        [
          "prove",
          "B1",
          "--pr",
          "701",
          "--proof",
          "REG-B1 manual verification row",
          "--build-plan",
          "../outside/build-plan.md",
        ],
        tmp,
      );
      check(
        "prove: refuses a --build-plan path that escapes the repo root",
        escaping.code !== 0,
        true,
      );

      // A valid repo-relative path, wrong token first (proves the RESOLUTION
      // itself is not just skipped), then the real one.
      writeFileSync(planPath, "## Manual verification\n\n| REG-B999 | ok |\n");
      const wrongToken = runCli(
        [
          "prove",
          "B1",
          "--pr",
          "701",
          "--proof",
          "REG-B1 manual verification row",
          "--build-plan",
          relPlanPath,
        ],
        tmp,
      );
      check("prove: refuses a build-plan with no REG-B1 row in it", wrongToken.code !== 0, true);

      writeFileSync(planPath, "## Manual verification\n\n| REG-B1 | verified by hand |\n");
      cmds.prove([
        "B1",
        "--pr",
        "701",
        "--proof",
        "REG-B1 manual verification row",
        "--build-plan",
        relPlanPath,
      ]);
      const row = readShard("F01").rows[0];
      check("prove: a valid T3 build-plan lands the row as proven", row.state, "proven");
      check(
        "prove: the ledger row persists the normalised repo-relative POSIX path",
        row.buildPlan,
        relPlanPath,
      );
    } finally {
      rmSync(planDir, { recursive: true, force: true });
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // --build-plan containment must survive a symlink/junction living INSIDE
  // the repo: checking the path's TEXT alone (resolve + relative, no
  // realpath) lets a junction that resolves somewhere else entirely still
  // read as repo-relative on its face — persisting a value that names no
  // username or drive letter but is exactly as escaped as an absolute path.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    const junctionDir = join(REPO_ROOT, ".campaign", "self-test-junction");
    const outsideDir = mkdtempSync(join(tmpdir(), "bugs-self-test-outside-"));
    const junctionPath = join(junctionDir, "link");
    const relJunctionPlan = ".campaign/self-test-junction/link/plan.md";
    try {
      mkdirSync(junctionDir, { recursive: true });
      writeFileSync(
        join(outsideDir, "plan.md"),
        "## Manual verification\n\n| REG-B1 | verified by hand |\n",
      );
      // "junction" on win32, a plain directory symlink everywhere else —
      // both are followed by realpathSync.native.
      symlinkSync(outsideDir, junctionPath, process.platform === "win32" ? "junction" : "dir");

      cmds.file([
        "junction fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T3",
      ]);
      const attempt = runCli(
        [
          "prove",
          "B1",
          "--pr",
          "801",
          "--proof",
          "REG-B1 manual verification row",
          "--build-plan",
          relJunctionPlan,
        ],
        tmp,
      );
      check(
        "build-plan containment: a junction resolving outside the repo is refused",
        attempt.code !== 0,
        true,
      );
      check(
        "build-plan containment: the refusal wrote nothing",
        readShard("F01").rows[0].state,
        "queued",
      );
    } finally {
      rmSync(junctionPath, { recursive: true, force: true });
      rmSync(junctionDir, { recursive: true, force: true });
      rmSync(outsideDir, { recursive: true, force: true });
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // `brief` must lead with a contested/superseded record, not bury it: a
  // builder reading a confident, well-cited plan that another record refutes
  // ships the regression AND writes a green test for it.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "contested fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      const rec = readRecord("B1");
      writeRecord("B1", { ...rec.front, contestedBy: "B999" }, rec.body);
      const out = capture(() => cmds.brief(["F01"]));
      check("brief: names a contested record in the batch header", out.includes("CONTESTED"), true);
      check(
        "brief: flags it again inside that bug's own block, above the fix approach",
        out.indexOf("CONTESTED BY B999") > out.indexOf("### B1"),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // `brief` must surface a regressed row: the header counts WORKABLE rows
  // (queued + regressed), not just queued — a batch holding only a
  // regressed row used to read "0 queued", hiding open work — and the
  // reopen citation must reach the per-bug block, not stay buried in History.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "regressed fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B1", "--pr", "800", "--proof", "REG-B1 jest: the guard holds"]);
      cmds.discharge([
        "F01",
        "--evidence",
        "Railway deploy 1234abcd SUCCESS; Actions run 999 green against it",
      ]);
      cmds.reopen([
        "B1",
        "--why",
        "REG-B1 failed in Actions run 33557237968 against deploy 1234abcd",
      ]);
      const out = capture(() => cmds.brief(["F01"]));
      check(
        "brief: the header counts workable rows, not just queued (0 queued would hide this)",
        out.includes("1 workable (1 regressed)"),
        true,
      );
      check("brief: a batch-level REGRESSED banner is shown", out.includes("REGRESSED"), true);
      check(
        "brief: the reopen citation reaches the bug's own block",
        out.includes("Actions run 33557237968"),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // reopen / claim / release: the ledger transitions that did not exist. A
  // regressed bug used to require a fresh id, severing it from its own history.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "reopen fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B1", "--pr", "700", "--proof", "REG-B1 jest: the guard holds"]);
      cmds.discharge([
        "F01",
        "--evidence",
        "Railway deploy 1234abcd SUCCESS; Actions run 999 green against it",
      ]);
      check("reopen fixture reaches done first", readShard("F01").rows[0].state, "done");

      const thin = runCli(["reopen", "B1", "--why", "it broke again"], tmp);
      check("reopen: refuses a regression claim that cites nothing", thin.code !== 0, true);
      check("reopen: the refusal wrote nothing", readShard("F01").rows[0].state, "done");

      cmds.reopen([
        "B1",
        "--why",
        "REG-B1 failed in Actions run 33557237968 against deploy 1234abcd",
      ]);
      const row = readShard("F01").rows[0];
      check(
        "reopen: state regressed, proof and PR cleared, evidence kept",
        [row.state, row.pr, row.proof, Boolean(row.evidence)],
        ["regressed", null, null, true],
      );
      check(
        "reopen: the record carries the regression event",
        readRecord("B1").body.includes("**regressed**"),
        true,
      );
      check(
        "reopen: writeRecord refreshes the header line itself — no stale " +
          "'State done' surviving until the next sync",
        readRecord("B1").body.includes("**State** regressed"),
        true,
      );
      check(
        "reopen: a regressed row is workable again",
        batchIndex().batches.get("F01").bugs.length,
        1,
      );
      cmds.sync(["--quiet"]);
      check(
        "reopen: the next sync does NOT resurrect the proof reopen erased",
        readRecord("B1").front.proof,
        null,
      );

      cmds.tier(["B1", "T1", "--why", "the analysis ruled T1 over a defaulted T1"]);
      check(
        "tier: a ruling that CONFIRMS the standing tier is recorded, not refused",
        readRecord("B1").body.includes("**tier confirmed**"),
        true,
      );

      cmds.claim(["F01"]);
      check("claim: workable rows go in-flight", readShard("F01").rows[0].state, "in-flight");
      check(
        "claim: the record's front matter follows the ledger",
        readRecord("B1").front.state,
        "in-flight",
      );
      cmds.release(["F01"]);
      check(
        "release: restores the pre-claim state, never launders regressed into queued",
        readShard("F01").rows[0].state,
        "regressed",
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // move: a legitimate move must still land (positive path), and a refused
  // move (a genuine duplicate elsewhere) must NEVER have dropped the
  // authoritative row first — the ordering bug this guards against destroyed
  // the source row before the refusal was even reported.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "move fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.move(["B1", "--to", "F02", "--why", "self-test positive path"]);
      check("move: the row lands in the destination shard", readShard("F02").rows[0]?.id, "B1");
      check("move: the source shard is empty", readShard("F01").rows.length, 0);
      check("move: the catalogue follows", readCatalogue().find((r) => r.id === "B1").batch, "F02");
      check(
        "move: the record carries the re-batched event",
        readRecord("B1").body.includes("**re-batched**"),
        true,
      );

      // Plant a duplicate in a THIRD shard (neither source nor target) — a
      // check that only asks `findShardOf(id) === from` would still pass,
      // since `from` (F02) is a real hit too; the fix must scan every shard.
      const dup = { ...readShard("F02").rows[0], batch: "F13" };
      writeFileSync(shardPath("F13"), JSON.stringify(dup) + "\n");

      const attempt = runCli(["move", "B1", "--to", "F20"], tmp);
      check("move: refuses when a duplicate exists in another shard", attempt.code !== 0, true);
      check(
        "move: the source row survives the refusal (no destructive write happened)",
        readShard("F02").rows.map((r) => r.id),
        ["B1"],
      );
      check("move: nothing was written to the target", readShard("F20").rows.length, 0);
      check("move: the interloper duplicate is untouched", readShard("F13").rows.length, 1);
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── the shard lock ──────────────────────────────────────────────────────
  // THE regression this exists for: two sub-agents proving DIFFERENT rows of
  // one F##.jsonl at the same time. Both read the shard, both write their own
  // copy back, and the second erases the first — a proven, evidence-backed row
  // silently reverted to `queued` with both gates still green, because every
  // write path asserts its OWN row landed and none looks at the rest of the file.
  //
  // Driven through the REAL CLI in two REAL child processes (an in-process
  // simulation would share this process's re-entrant hold and prove nothing),
  // overlapped deterministically by BUGS_TEST_STALL_MS rather than by luck.
  // `Promise.all` lives in a small orchestrator script because this self-test
  // is synchronous.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      for (const [title, loc] of [
        ["concurrent writer A", "apps/api/src/conc-a.ts"],
        ["concurrent writer B", "apps/api/src/conc-b.ts"],
        ["slow holder", "apps/api/src/conc-slow.ts"],
        ["slow waiter", "apps/api/src/conc-wait.ts"],
        ["killed mid-write", "apps/api/src/conc-killed.ts"],
        ["lock stolen mid-write", "apps/api/src/conc-stolen.ts"],
        ["signal handler probe", "apps/api/src/conc-signal.ts"],
        ["interrupted mid-write", "apps/api/src/conc-sigint.ts"],
      ])
        cmds.file([
          title,
          "--location",
          loc,
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ]);
      check(
        "lock fixture: the rows this suite races over share one shard",
        readShard("F01").rows.map((r) => r.id),
        ["B1", "B2", "B3", "B4", "B5", "B6", "B7", "B8"],
      );

      // B588 shape, for the shard lock: the first writer HOLDS the lock until released, the harness
      // starts the second only once the hold is on disk (owner.json), and releases the first only once
      // the second has announced it is blocked behind a LIVE holder (BUGS_TEST_WAIT_MARKER). The overlap
      // is therefore guaranteed however loaded the host is; load can only make it slower. (A fixed stall
      // plus a start delay hoped two cold node starts would land inside it, and passed vacuously when
      // they did not: both rows land without any overlap too.) The spec is passed as a FILE by
      // gatedRaceArgv, never as a shell argument: execSync goes through cmd.exe on win32.
      const proveArgs = (id, pr) => [
        "prove",
        id,
        "--pr",
        String(pr),
        "--proof",
        `REG-${id} jest: writer ${id} asserts its own row`,
      ];
      const gatedProve = (first, second, opts) => {
        const race = gatedRaceArgv(
          tmp,
          { args: proveArgs(...first) },
          { args: proveArgs(...second) },
          { lock: lockPath("F01"), ...opts },
        );
        let raced;
        try {
          raced = {
            code: 0,
            out: execSync("node " + race.argv, {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              timeout: 240000,
            }),
          };
        } catch (e) {
          raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
        }
        return { ...raced, race };
      };

      const raced = gatedProve(["B1", 701], ["B2", 702], { tag: "-prove" });
      check("concurrent prove: the orchestrator exited 0", raced.code, 0);
      const children = JSON.parse(raced.out.trim().split("\n").pop());
      check(
        "concurrent prove: BOTH child processes exited 0",
        children.map((c) => c.code),
        [0, 0],
      );
      // The overlap itself, which the race used to assume: the second writer was provably blocked
      // behind the first one's live hold when the first was released.
      check(
        "concurrent prove: the second writer was provably BLOCKED behind the first (the overlap happened)",
        blockedBehind(raced.race),
        lockPath("F01"),
      );
      // The assertion the lock exists for. Without it the later writer's
      // `{ ...row }` spread of its stale read puts the other row back to queued.
      const after = new Map(readShard("F01").rows.map((r) => [r.id, r]));
      check(
        "concurrent prove: BOTH rows landed — neither write erased the other",
        [after.get("B1")?.state, after.get("B1")?.pr, after.get("B2")?.state, after.get("B2")?.pr],
        ["proven", 701, "proven", 702],
      );
      const lockDir = lockPath("F01");
      check(
        "concurrent prove: the lock directory is released, not left behind",
        existsSync(lockDir),
        false,
      );

      // (a) A LIVE holder whose critical section outlasts the OLD age-based
      // staleness threshold (5s) must NOT be robbed. Age is not liveness: the
      // waiter used to rm the lockdir at 5s, take it, and let the original
      // holder write its pre-theft snapshot back over the thief's committed
      // row — two writers inside one critical section, both exiting 0. The
      // waiter is provably blocked first; the holder then keeps the lock for
      // at least 6s MORE (a floor past that old threshold, measured from the
      // moment the waiter began waiting), so the waiter MUST sit through it.
      const slow = gatedProve(["B3", 703], ["B4", 704], { tag: "-live", minHoldMs: 6000 });
      check("live holder: the orchestrator exited 0", slow.code, 0);
      const slowKids = JSON.parse(slow.out.trim().split("\n").pop());
      check(
        "live holder: BOTH child processes exited 0",
        slowKids.map((c) => c.code),
        [0, 0],
      );
      check(
        "live holder: the waiter was provably BLOCKED behind the live hold for the whole floor",
        blockedBehind(slow.race),
        lockPath("F01"),
      );
      // Compared as the offending line (null = none) so a red run names WHY the lock was broken.
      check(
        "live holder: a lock held past the OLD 5s threshold is NOT broken",
        slow.out.split(/\r?\n/).find((l) => /breaking the lock on F01\.jsonl/.test(l)) ?? null,
        null,
      );
      const afterSlow = new Map(readShard("F01").rows.map((r) => [r.id, r]));
      check(
        "live holder: the waiter waited — BOTH rows landed, neither reverted",
        [
          afterSlow.get("B3")?.state,
          afterSlow.get("B3")?.pr,
          afterSlow.get("B4")?.state,
          afterSlow.get("B4")?.pr,
        ],
        ["proven", 703, "proven", 704],
      );

      // Wait for a real child to be INSIDE its critical section. `owner.json`
      // is written immediately after the mkdir that wins the lock, so its
      // existence — not the lockdir's — is what proves the hold is established.
      // B588: these wait on EVENTS (owner.json appearing, the pid exiting) with a generous budget —
      // they do not race a wall-clock window, so host load can only make them slower, never red.
      const awaitHold = () => {
        for (let i = 0; i < 2400 && !existsSync(ownerPath(lockDir)); i++) sleepSync(25);
        return existsSync(ownerPath(lockDir));
      };
      const awaitExit = (child, ms = 60000) => {
        for (let i = 0; i * 25 < ms && pidAlive(child.pid) !== false; i++) sleepSync(25);
        return pidAlive(child.pid) === false;
      };
      // `holdFile` (B588): the holder blocks in its critical section until that file exists; without
      // it the legacy fixed `stall` (ms) applies (still used where only "held for a while" matters).
      const holder = (id, stall, stdio, holdFile) =>
        spawn(process.execPath, [SCRIPT_PATH, ...proveArgs(id, 700 + Number(id.slice(1)))], {
          env: {
            ...process.env,
            BUGS_ROOT: tmp,
            BUGS_SELF_TEST: "1",
            BUGS_TEST_STALL_MS: stall,
            ...(holdFile ? { BUGS_TEST_HOLD_FILE: holdFile } : {}),
          },
          stdio,
        });

      // (a2) The liveness predicate itself, platform-independent. A child that
      // was SIGKILLed while its parent never turns the event loop is a POSIX
      // ZOMBIE: its pid stays allocated and `process.kill(pid, 0)` keeps
      // succeeding until the parent reaps it — which this synchronous suite
      // never does. `pidAlive` must still answer "gone" (Linux: /proc state Z);
      // win32 answers ESRCH outright. Before the fix this was red on CI's
      // ubuntu runner and green on Windows, and every dead-holder assertion
      // below cascaded from it. Paired with a live-child control so the check
      // cannot be satisfied by a predicate that simply answers "gone" always.
      const livingChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      const doomedChild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        stdio: "ignore",
      });
      for (let i = 0; i < 80 && pidAlive(livingChild.pid) !== true; i++) sleepSync(25);
      check("liveness: a live child reads as alive", pidAlive(livingChild.pid), true);
      doomedChild.kill("SIGKILL");
      let doomedGone = false;
      for (let i = 0; i < 120 && !doomedGone; i++) {
        sleepSync(25);
        doomedGone = pidAlive(doomedChild.pid) === false;
      }
      check(
        "liveness: a killed, unreaped child reads as gone (no event-loop turn)",
        doomedGone,
        true,
      );
      livingChild.kill("SIGKILL");

      // (b) A holder killed OUTRIGHT leaves its lockdir behind, and the very
      // next waiter must break it within ONE invocation — on the owner pid
      // being gone. `process.kill(pid, 0)` answers that on win32; on Linux the
      // killed child is a zombie until reaped and `pidAlive` reads /proc for it
      // (see (a2)). Before the fix the waiter's 2s deadline expired long before
      // the 5s age threshold it was waiting for, so it exited 1 blaming
      // "another bugs.mjs process is writing F01.jsonl" when nothing was
      // running at all.
      const victim = holder("B5", "0", "ignore", join(tmp, "never-released-dead-holder"));
      const heldByVictim = awaitHold();
      victim.kill("SIGKILL");
      const victimGone = awaitExit(victim, 15000);
      const rescued = runCli(["tier", "B5", "T2", "--why", "dead-holder fixture"], tmp);
      check("dead holder: it really held the lock when it was killed", heldByVictim, true);
      check(
        "dead holder: the killed holder is observed gone before the waiter runs",
        victimGone,
        true,
      );
      check("dead holder: the NEXT waiter succeeds in one invocation", rescued.code, 0);
      check(
        "dead holder: breaking a dead owner's lock is reported, never silent",
        /breaking the lock on F01\.jsonl — its owner \(pid \d+\) is gone/.test(rescued.out),
        true,
      );
      check(
        "dead holder: the write it was blocking actually landed",
        readShard("F01").rows.find((r) => r.id === "B5")?.tier,
        "T2",
      );

      // (b2) B598: a waiter reads owner.json, is descheduled, and the holder finishes + releases
      // before the waiter's break decision. The stale read must NOT convict the (already gone)
      // lock — no "breaking the lock" line, and the waiter simply takes the free lock. Driven
      // deterministically: a dead owner's lockdir, and a seam that releases it right after the
      // waiter's owner read (exactly what a loaded host does by chance).
      const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
      mkdirSync(lockDir);
      writeFileSync(
        join(lockDir, "owner.json"),
        JSON.stringify({ pid: deadPid, token: "t-dead", at: Date.now(), bootAt: bootStamp() }),
      );
      process.env.BUGS_TEST_RELEASE_AFTER_OWNER_READ = "1";
      let released;
      try {
        released = runCli(["tier", "B4", "T2", "--why", "released-under-the-waiter fixture"], tmp);
      } finally {
        delete process.env.BUGS_TEST_RELEASE_AFTER_OWNER_READ;
      }
      check("release race: the waiter exited 0", released.code, 0);
      check(
        "release race: a lock released under the waiter is NOT reported as broken",
        released.out.split(/\r?\n/).find((l) => /breaking the lock on F01\.jsonl/.test(l)) ?? null,
        null,
      );
      check(
        "release race: the waiter's own write landed",
        readShard("F01").rows.find((r) => r.id === "B4")?.tier,
        "T2",
      );
      check("release race: the lock directory is released afterwards", existsSync(lockDir), false);

      // (c) The other half of the theft, from the RELEASE side: a process whose
      // lock was broken used to rm the lock PATH unconditionally on the way
      // out, deleting the lock its SUCCESSOR now held and admitting a third
      // writer. Hand-write a different owner token into the lockdir while a
      // real `prove` is inside its critical section: it must leave the
      // directory alone and say so.
      check("stolen lock: the fixture starts with no lock held", existsSync(lockDir), false);
      const errFile = join(tmp, "stolen.err");
      const errFd = openSync(errFile, "w");
      const releaseStolen = join(tmp, "release-stolen");
      const stolen = holder("B6", "0", ["ignore", "ignore", errFd], releaseStolen);
      const heldByStolen = awaitHold();
      writeFileSync(
        ownerPath(lockDir),
        JSON.stringify({ pid: process.pid, token: "a-successor-token", at: Date.now() }),
      );
      // Only NOW may the victim leave its critical section — the theft is guaranteed to have
      // happened while it still held the lock, however slow this host is.
      writeFileSync(releaseStolen, "go");
      awaitExit(stolen);
      closeSync(errFd);
      const stolenErr = readFileSync(errFile, "utf8");
      check("stolen lock: the victim really held the lock when it was stolen", heldByStolen, true);
      check(
        "stolen lock: the successor's lockdir SURVIVES the stolen-from writer's exit",
        existsSync(lockDir),
        true,
      );
      check(
        "stolen lock: the stolen-from writer says so on stderr",
        /our lock on F01\.jsonl was broken by another process; verify the shard/.test(stolenErr),
        true,
      );
      rmSync(lockDir, { recursive: true, force: true });

      // (c2) The exit code, from a THIRD process. Node only populates a
      // spawned child's OWN ChildProcess.exitCode once this process's event
      // loop gets a tick to reap it — which the busy-poll pattern above
      // (`awaitExit`, built on a raw `process.kill(pid, 0)` liveness check)
      // never yields for, so it cannot observe the real exit STATUS, only
      // that the process eventually died. `spawnSync` is Node's own
      // dedicated primitive for exactly that: it blocks this process until
      // the child truly exits and reports its real status, while a
      // completely separate, independently-scheduled OS process (spawned
      // async, fire-and-forget) performs the theft concurrently — proven by
      // that process itself capturing the ORIGINAL owner content before it
      // overwrites it.
      const stealerScript = join(tmp, "stealer.mjs");
      const stolenMarker = join(tmp, "stolen-marker.json");
      writeFileSync(
        stealerScript,
        [
          'import { existsSync, readFileSync, writeFileSync } from "node:fs";',
          "const [dir, marker, release] = process.argv.slice(2);",
          'const ownerFile = dir + "/owner.json";',
          "const deadline = Date.now() + 120000;",
          "while (!existsSync(ownerFile) && Date.now() < deadline)",
          "  await new Promise((r) => setTimeout(r, 10));",
          'const original = existsSync(ownerFile) ? readFileSync(ownerFile, "utf8") : "";',
          "writeFileSync(marker, original);",
          "if (original) {",
          "  writeFileSync(",
          "    ownerFile,",
          '    JSON.stringify({ pid: process.pid, token: "a-second-successor-token", at: Date.now() }),',
          "  );",
          "}",
          "// ALWAYS release the victim (even if no owner was ever seen) so it never waits out its cap.",
          'writeFileSync(release, "go");',
        ].join("\n"),
      );
      // B588: the victim's OWN exit status is read from `spawnSync` (status + signal). A child that
      // dies WITHOUT a status (status === null: killed by a signal — the OS/OOM under fleet load) has
      // no exit code to assert on, so that attempt is discarded and the whole scenario re-run from a
      // clean state, a bounded number of times. Nothing below is weakened: the assertions still
      // demand a REAL, non-zero status, and "the stealer observed the owner stamp" is derived from
      // state the stealer RECORDED (its marker file), never from the ordering of process exits.
      let exitCodeProbe;
      let markerOwner = null;
      let lockSurvived = false;
      for (let attempt = 0; attempt < 3; attempt++) {
        rmSync(lockDir, { recursive: true, force: true });
        const marker = `${stolenMarker}.${attempt}`;
        const releaseExit = join(tmp, `release-exit-code.${attempt}`);
        const stealer = spawn(process.execPath, [stealerScript, lockDir, marker, releaseExit], {
          stdio: "ignore",
        });
        exitCodeProbe = spawnSync(
          process.execPath,
          [SCRIPT_PATH, "tier", "B6", "T2", "--why", "stolen-lock exit-code fixture"],
          {
            encoding: "utf8",
            env: {
              ...process.env,
              BUGS_ROOT: tmp,
              BUGS_SELF_TEST: "1",
              BUGS_TEST_HOLD_FILE: releaseExit, // held until the stealer has stolen — no timing window
            },
          },
        );
        markerOwner = null;
        try {
          markerOwner = JSON.parse(readFileSync(marker, "utf8"));
        } catch {
          /* the stealer never saw an owner.json — the checks below catch it */
        }
        lockSurvived = existsSync(lockDir);
        if (exitCodeProbe.status !== null) break; // a real exit status came back
        stealer.kill(); // killed without a status: discard this attempt, re-run from clean state
        writeFileSync(releaseExit, "go");
      }
      check(
        "stolen lock (exit code): the stealer really observed the victim's own owner stamp first",
        typeof markerOwner?.pid === "number",
        true,
      );
      check(
        "stolen lock (exit code): the successor's lockdir SURVIVES this writer's exit too",
        lockSurvived,
        true,
      );
      check(
        "stolen lock (exit code): the stolen-from writer's real process exit status is non-zero",
        typeof exitCodeProbe.status === "number" && exitCodeProbe.status !== 0,
        true,
      );
      rmSync(lockDir, { recursive: true, force: true });

      // (d) Ctrl-C mid-write. Node's DEFAULT action for SIGINT/SIGTERM/SIGHUP
      // terminates the process WITHOUT running `exit` listeners, so an
      // interrupted writer left its lockdir behind. The handlers are asserted
      // on both platforms by driving the REAL CLI in a child that reports its
      // own listener counts; the real-signal assertion is POSIX-only, because
      // on win32 `child.kill("SIGINT")` is a TerminateProcess — case (b), not a
      // deliverable signal.
      const probe = join(tmp, "signal-probe.mjs");
      writeFileSync(
        probe,
        [
          'import { pathToFileURL } from "node:url";',
          "const [script, root] = process.argv.slice(2);",
          "process.env.BUGS_ROOT = root;",
          'process.argv = [process.execPath, script, "tier", "B7", "T2", "--why", "signal probe"];',
          "await import(pathToFileURL(script).href);",
          'console.log(JSON.stringify(["SIGINT", "SIGTERM", "SIGHUP"].map((s) => process.listenerCount(s))));',
        ].join("\n"),
      );
      let probeOut = "";
      try {
        probeOut = execSync(
          `node ${[probe, SCRIPT_PATH, tmp].map((a) => JSON.stringify(a)).join(" ")}`,
          { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
        );
      } catch (e) {
        probeOut = `${e.stdout ?? ""}${e.stderr ?? ""}`;
      }
      check(
        "signals: a writer that took the lock installs SIGINT/SIGTERM/SIGHUP handlers",
        JSON.parse(probeOut.trim().split("\n").pop()),
        [1, 1, 1],
      );
      if (process.platform !== "win32") {
        // B588: the child is parked SYNCHRONOUSLY in its critical section (Atomics.wait), so Node cannot
        // run its JS SIGINT handler until control returns to the event loop. So: deliver the signal
        // while the lock is provably held, THEN release the hold — the queued SIGINT is handled as
        // soon as the write finishes. (Holding until killed would never let the handler run.)
        const releaseSigint = join(tmp, "release-sigint");
        const interrupted = holder("B8", "0", "ignore", releaseSigint);
        const heldByInterrupted = awaitHold();
        interrupted.kill("SIGINT");
        writeFileSync(releaseSigint, "go");
        awaitExit(interrupted);
        check("SIGINT: it really held the lock when it was interrupted", heldByInterrupted, true);
        check("SIGINT: an interrupted writer leaves NO lock directory", existsSync(lockDir), false);
      }

      // A lockdir carrying no readable owner.json cannot be judged on liveness
      // at all — that is the ONLY case the age rule still decides, and only as
      // a loud last resort far past any real critical section.
      mkdirSync(lockDir);
      const old = new Date(Date.now() - LOCK_ABANDON_MS * 2);
      utimesSync(lockDir, old, old);
      const broke = runCli(["tier", "B1", "T2", "--why", "abandoned-lock fixture"], tmp);
      check("abandoned lock: the waiting writer still succeeds", broke.code, 0);
      check(
        "abandoned lock: breaking one is reported as a LAST RESORT, never silent",
        /LAST RESORT: it is \d+s old and carries no readable owner\.json/.test(broke.out),
        true,
      );
      check(
        "abandoned lock: the write it was blocking actually landed",
        readShard("F01").rows.find((r) => r.id === "B1")?.tier,
        "T2",
      );

      // (f) PID REUSE. A lockdir whose owner pid has been reused by some
      // UNRELATED live process must still be broken — before the boot stamp,
      // `alive === true` (the pid genuinely answers) meant "never break it",
      // permanently wedging every later caller on a lock nobody actually
      // holds. A real, currently-running (but entirely unrelated) child
      // process stands in for the impostor; its bootAt is stamped from a
      // fabricated boot far in the past, which is the one thing that can
      // prove "this cannot be the process that wrote this lock" even though
      // `process.kill(pid, 0)` alone would say it is alive.
      rmSync(lockDir, { recursive: true, force: true });
      const impostor = spawn(process.execPath, ["-e", "setTimeout(() => {}, 15000)"], {
        stdio: "ignore",
      });
      let pidReuseCheck, rescuedFromReuse;
      try {
        mkdirSync(lockDir);
        // Forge the boot stamp relative to the machine's REAL boot
        // (bootStamp()), never to "now" by a plausible uptime offset.
        // BOOT_STAMP_SLOP_MS only cares about the GAP between the forged and
        // real stamps, not which reference either was measured from — the
        // previous "now minus 20 minutes" collided head-on with a CI runner
        // whose actual os.uptime() was itself ~20 minutes at self-test time
        // (CI run 34019219777). One year before the real boot can never land
        // inside that slop on any machine, whatever its uptime.
        const forgedBoot = bootStamp() - 365 * 24 * 3600_000;
        writeFileSync(
          ownerPath(lockDir),
          JSON.stringify({
            pid: impostor.pid,
            token: "pid-reuse-fixture-token",
            at: Date.now() - LOCK_ABANDON_MS * 10,
            bootAt: forgedBoot,
          }),
        );
        pidReuseCheck = pidAlive(impostor.pid);
        rescuedFromReuse = runCli(["tier", "B1", "T1", "--why", "pid-reuse fixture"], tmp);
      } finally {
        // Always kill AND wait for the impostor to actually exit — never
        // leave a lingering child process behind for a later fixture or CI
        // to trip over — and always clear the lockdir this fixture forged,
        // whether the CLI above succeeded, failed, or threw.
        try {
          process.kill(impostor.pid);
        } catch {
          /* already dead */
        }
        awaitExit(impostor);
        rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      }
      check(
        "pid reuse: the impostor pid genuinely answers to a liveness check with no boot stamp",
        pidReuseCheck,
        true,
      );
      check(
        "pid reuse: the waiter breaks the lock on the boot-mismatch verdict (never age) and succeeds",
        {
          code: rescuedFromReuse.code,
          verdict: /predates this boot/.test(rescuedFromReuse.out),
          ageBased: /last resort|abandon/i.test(rescuedFromReuse.out),
        },
        { code: 0, verdict: true, ageBased: false },
      );
      // A future give-up here means the waiter's OWN message — not a bare
      // shard value — is what explains it; print it once, right where a
      // "got T2" would otherwise read as a mystery.
      if (rescuedFromReuse.code !== 0) console.error(rescuedFromReuse.out.slice(-1200));
      check(
        "pid reuse: the write it was blocking actually landed",
        readShard("F01").rows.find((r) => r.id === "B1")?.tier,
        "T1",
      );

      // (g) OWNER-WRITE FAILURE. A crash between the mkdir that wins the lock
      // and the owner.json write that follows it (disk full, a permission
      // fault) used to leave the directory behind with no owner stamp at
      // all — exactly the "no readable owner.json" case, which every OTHER
      // waiter can only break as a LAST RESORT once it is a full
      // LOCK_ABANDON_MS old, wedging every caller for two minutes over a
      // fault that had nothing to do with contention. Driven through the
      // real CLI via the same gated test-seam pattern as BUGS_TEST_STALL_MS
      // — a real disk-full fault isn't reproducible on demand.
      const ownerWriteFailure = () => {
        try {
          execSync(
            `node ${[SCRIPT_PATH, "tier", "B1", "T2", "--why", "owner-write-fail fixture"].map((a) => JSON.stringify(a)).join(" ")}`,
            {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              env: {
                ...process.env,
                BUGS_ROOT: tmp,
                BUGS_SELF_TEST: "1",
                BUGS_TEST_FAIL_OWNER_WRITE: "1",
              },
            },
          );
          return { code: 0, out: "" };
        } catch (e) {
          return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
        }
      };
      // OWN this precondition rather than inherit it — this must prove the
      // fixture's own setup, never the previous fixture's cleanliness.
      rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      check(
        "owner-write failure: no lock exists before the fixture runs",
        existsSync(lockDir),
        false,
      );
      const ownerWriteResult = ownerWriteFailure();
      check(
        "owner-write failure: the command fails loudly, never silently",
        ownerWriteResult.code !== 0,
        true,
      );
      check(
        "owner-write failure: the lockdir it just created is cleaned up, not left to wedge every later caller",
        existsSync(lockDir),
        false,
      );
      check(
        "owner-write failure: a NEXT, unfixtured caller succeeds immediately — nothing was left behind to break",
        runCli(["tier", "B1", "T3", "--why", "owner-write-fail recovery check"], tmp).code,
        0,
      );

      // (h) GIVE-UP MESSAGE HONESTY. A lockdir with NO readable owner.json is
      // not stuck forever — it is exactly the LAST-RESORT case, just not yet
      // LOCK_ABANDON_MS old — but the give-up message a waiter prints when
      // ITS OWN LOCK_SPIN_MS deadline expires used to read as a permanent
      // wedge needing a manual `rm`, hiding that this self-heals. A FRESH,
      // owner-less lockdir forces the waiter to spin its full LOCK_SPIN_MS
      // before giving up (~10s — the one slow check in this suite, and
      // unavoidable: anything shorter wouldn't be testing the real deadline).
      mkdirSync(lockDir);
      const givesUp = runCli(["tier", "B1", "T2", "--why", "give-up message fixture"], tmp);
      check("give-up message: the waiter genuinely gives up (non-zero)", givesUp.code !== 0, true);
      check(
        "give-up message: it tells the operator this self-heals, not just to `rm` it",
        /it carries no owner stamp and will be broken automatically once it is 120s old/.test(
          givesUp.out,
        ),
        true,
      );
      rmSync(lockDir, { recursive: true, force: true });

      // (e) The seam itself. Unguarded, ONE env var made both blockers above
      // trivially reachable from a normal run: set above the old 5s threshold
      // it did not merely slow a write down, it MANUFACTURED the theft.
      // B588: proven by BEHAVIOUR, not by comparing two wall-clock durations. UNGATED, the seam
      // must be inert: a run whose stall would last 200s and whose hold file never appears still
      // finishes (a honoured seam would blow the 60s ceiling — a margin no host load approaches).
      // GATED, the seam must really block inside the critical section until released.
      // STALL half: 29s is just under the seam's own 30s cap; an honoured stall would run past this
      // 25s ceiling and be killed (signal set). A production run takes a couple of seconds.
      const ungatedStall = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "tier", "B1", "T3", "--why", "stall seam ungated stall"],
        {
          encoding: "utf8",
          timeout: 25000,
          env: { ...process.env, BUGS_ROOT: tmp, BUGS_SELF_TEST: "", BUGS_TEST_STALL_MS: "29000" },
        },
      );
      check(
        "stall seam: a production run ignores BUGS_TEST_STALL_MS (it is not held for the stall)",
        [ungatedStall.signal, ungatedStall.status],
        [null, 0],
      );
      // HOLD half: a never-created hold file would block for the seam's 120s cap if honoured.
      const ungated = spawnSync(
        process.execPath,
        [SCRIPT_PATH, "tier", "B1", "T3", "--why", "stall seam ungated hold"],
        {
          encoding: "utf8",
          timeout: 60000,
          env: {
            ...process.env,
            BUGS_ROOT: tmp,
            BUGS_SELF_TEST: "",
            BUGS_TEST_HOLD_FILE: join(tmp, "never-created"),
          },
        },
      );
      check(
        "stall seam: a production run ignores BUGS_TEST_HOLD_FILE (it neither blocks nor is killed)",
        [ungated.signal, ungated.status],
        [null, 0],
      );
      const seamGate = join(tmp, "seam-gate");
      const gatedChild = spawn(
        process.execPath,
        [SCRIPT_PATH, "tier", "B2", "T3", "--why", "stall seam gated"],
        {
          env: {
            ...process.env,
            BUGS_ROOT: tmp,
            BUGS_SELF_TEST: "1",
            BUGS_TEST_HOLD_FILE: seamGate,
          },
          stdio: "ignore",
        },
      );
      const seamHeld = awaitHold();
      check(
        "stall seam: BUGS_SELF_TEST=1 un-gates it — the run is BLOCKED inside its critical section until released",
        [seamHeld, pidAlive(gatedChild.pid)],
        [true, true],
      );
      writeFileSync(seamGate, "go");
      check(
        "stall seam: ...and it finishes as soon as it is released",
        awaitExit(gatedChild),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Lock directories are NOT gitignored by accident — the shards and the
  // catalogue they guard live in the TRACKED register tree (registrySource().prefix), so
  // without an explicit rule a lockdir left behind by a crash (or committed
  // by an agent that ran `git add -A`) lands in a commit. Checked against the
  // REAL repo root, not a throwaway BUGS_ROOT — .gitignore rules are read
  // relative to the repo they live in, and a fixture root outside the repo
  // would prove nothing about whether git actually ignores the real paths.
  {
    const checkIgnore = (relPath) => {
      try {
        execFileSync("git", ["check-ignore", relPath], {
          cwd: REPO_ROOT,
          encoding: "utf8",
          env: scrubbedGitEnv(),
        });
        return true;
      } catch (e) {
        return e.status === 1 ? false : null; // 1 = genuinely not ignored; anything else is a real error
      }
    };
    check(
      "gitignore: a shard lockdir is ignored",
      checkIgnore(`${registrySource().prefix}/status/F01.jsonl.lock/owner.json`),
      true,
    );
    check(
      "gitignore: the catalogue lockdir is ignored",
      checkIgnore(`${registrySource().prefix}/bugs.jsonl.lock/owner.json`),
      true,
    );
  }

  // ── the catalogue lock ──────────────────────────────────────────────────
  // Two simultaneous `file --batch F01` calls used to read the same catalogue
  // snapshot, allocate the SAME id, both exit 0 printing `filed B2`, and lose
  // one bug entirely — catalogue row, ledger row and record — leaving a state
  // so self-consistent that neither gate could see anything was missing.
  // Driven through the REAL CLI in two REAL child processes, overlapped
  // deterministically by the (self-test-gated) hold seam inside the ledger
  // write, which sits exactly in the allocate→commit window.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      // B588 shape (gatedRaceArgv): the first filer HOLDS the catalogue lock inside its critical
      // section until released; the second starts once that hold is on disk and must announce it is
      // blocked behind a LIVE holder before the first is released. The overlap is guaranteed however
      // loaded the host is; a fixed stall plus two cold node starts hoped for it, and passed without it.
      const fileArgs = (title) => [
        "file",
        title,
        "--location",
        `apps/api/src/${title}.ts`,
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ];
      const race = gatedRaceArgv(
        tmp,
        { args: fileArgs("sessionone") },
        { args: fileArgs("sessiontwo") },
      );
      let raced = { code: 0, out: "" };
      try {
        raced = {
          code: 0,
          out: execSync("node " + race.argv, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      check("concurrent file: the orchestrator exited 0", raced.code, 0);
      check(
        "concurrent file: the second filer was provably BLOCKED behind the first (the overlap happened)",
        blockedBehind(race),
        race.lockPath,
      );
      const kids = JSON.parse(raced.out.trim().split("\n").pop());
      check(
        "concurrent file: BOTH child processes exited 0",
        kids.map((c) => c.code),
        [0, 0],
      );
      const filed = kids
        .map((c) => /filed (B\d+)/.exec(c.out)?.[1] ?? null)
        .sort((a, b) => String(a).localeCompare(String(b)));
      check("concurrent file: the two sessions were given DISTINCT ids", filed, ["B1", "B2"]);
      const cat = readCatalogue();
      check(
        "concurrent file: BOTH bugs are in the catalogue — neither was overwritten",
        cat.map((r) => r.title).sort(),
        ["sessionone", "sessiontwo"],
      );
      check(
        "concurrent file: the ledger carries one row per filed id",
        readShard("F01")
          .rows.map((r) => r.id)
          .sort(),
        ["B1", "B2"],
      );
      check(
        "concurrent file: BOTH records exist on disk",
        cat.map((r) => existsSync(recordPath(r.id))),
        [true, true],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── move takes the catalogue lock too ───────────────────────────────────
  // `move` patches a catalogue row's `batch` field but used to read-modify-
  // write bugs.jsonl with NO lock of its own, nested only inside its shard
  // locks — a concurrent `file` (which DOES hold the catalogue lock across
  // its own ledger write AND its catalogue write) could land in the gap and
  // have its own change silently reverted.
  //
  // The concurrent filer deliberately targets F03 — a batch move never
  // touches (move only takes F01 and F02's shard locks) — so this is a race
  // on the CATALOGUE specifically, not one that happens to also serialize on
  // a shard lock the two commands share. Without that, move (even unfixed)
  // blocks on F01's shard lock for the length of file's stall regardless of
  // whether it holds the catalogue lock, and the catalogue-level race never
  // gets a chance to manifest — verified by hand: with the filer targeting
  // F01 instead, this same test passed even against the unfixed `move`.
  // file's stall sits INSIDE its hold of the catalogue lock, so for the
  // length of the stall file is holding the one lock move must now also take
  // before it can touch the catalogue at all; the fixed move blocks on it,
  // reads a catalogue that already has file's row, and its patch survives
  // file's own write. The unfixed move races ahead immediately (nothing of
  // file's blocks it), writes its patch, and file's later write — built from
  // the stale snapshot it read before the stall — overwrites it right back.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "move fixture",
        "--location",
        "apps/api/src/move-fixture.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      check(
        "move-vs-file fixture: B1 seeded in F01",
        readShard("F01").rows.map((r) => r.id),
        ["B1"],
      );

      const race = gatedRaceArgv(
        tmp,
        {
          args: [
            "file",
            "concurrent blocker",
            "--location",
            "apps/api/src/conc-blocker.ts",
            "--severity",
            "low",
            "--batch",
            "F03",
            "--tier",
            "T1",
          ],
        },
        { args: ["move", "B1", "--to", "F02"] },
      );
      const argv = race.argv;
      let raced;
      try {
        raced = {
          code: 0,
          out: execSync(`node ${argv}`, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      check("move vs file: the orchestrator exited 0", raced.code, 0);
      check(
        "move vs file: `move` was provably BLOCKED behind the live filer (the overlap happened)",
        blockedBehind(race),
        race.lockPath,
      );
      const kids = JSON.parse(raced.out.trim().split("\n").pop());
      check(
        "move vs file: BOTH child processes exited 0 (no deadlock, no refusal)",
        kids.map((k) => k.code),
        [0, 0],
      );
      // B454/B588: an elapsed-time ceiling is a wall-clock window and belongs to load, not to the
      // code under test. The exit codes above are the proof that neither side hit the give-up path
      // (a give-up always exits non-zero), and the harness caps every wait itself (120s) so a genuine
      // hang still fails there — nothing here races the clock.
      const cat = readCatalogue();
      check(
        "move vs file: the catalogue's batch for B1 matches where it actually landed — file's own catalogue write did not revert it",
        cat.find((r) => r.id === "B1")?.batch,
        "F02",
      );
      check(
        "move vs file: the ledger agrees — B1 landed in F02, F03 holds only the concurrent filer's new bug",
        [readShard("F02").rows.map((r) => r.id), readShard("F03").rows.map((r) => r.id)],
        [["B1"], ["B2"]],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // A filed bug's symptom must survive file → index round trip. Run this
  // against the REAL cmds.file/cmds.index against a throwaway BUGS_ROOT, never
  // a re-implementation — `index` used to rebuild the catalogue from a fixed
  // 9-key shape and silently destroy every filed symptom.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "Self-test filed bug",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--symptom",
        "SELF_TEST_SYMPTOM_MARKER survives the round trip",
      ]);
      cmds.index();
      const row = readCatalogue().find((r) => r.title === "Self-test filed bug");
      const rec = row ? readRecord(row.id) : null;
      check(
        "filed symptom survives file -> index round trip (catalogue row)",
        row?.symptom,
        "SELF_TEST_SYMPTOM_MARKER survives the round trip",
      );
      check(
        "filed symptom survives file -> index round trip (record body)",
        !!rec && rec.body.includes("SELF_TEST_SYMPTOM_MARKER survives the round trip"),
        true,
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── index takes the catalogue lock too ──────────────────────────────────
  // `index` rewrites bugs.jsonl WHOLESALE with no lock at all — a whole
  // rebuild used to be silently discarded by a concurrent `file`: `file`
  // captures its own in-memory catalogue snapshot at the START of its
  // critical section, and if `index` reads, rebuilds and writes ENTIRELY
  // inside that window, `file`'s own later write (built from the now-stale
  // snapshot) overwrites index's rebuild right back out.
  //
  // The extra record (B50 — an id well clear of the fixture's own allocator,
  // so it cannot collide with the id the concurrent filer allocates) is
  // hand-written directly, bypassing `file`/`expand` entirely, and
  // deliberately has NO catalogue row at all — `expand` only ever touches
  // bugs already IN the catalogue, so the concurrent filer's own
  // unconditional `expand()` call cannot interfere with it. Only `index` ever
  // notices B50 exists, which is exactly what makes this the sharpest probe
  // for "did index's rebuild survive": if it did, B50 is in the final
  // catalogue; if `file`'s stale write clobbered it, B50 is gone.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file(["seed bug", "--location", "apps/api/src/index-fixture.ts", "--severity", "low"]);
      check(
        "index-vs-file fixture: B1 seeded",
        readCatalogue().map((r) => r.id),
        ["B1"],
      );
      writeRecord(
        "B50",
        {
          id: "B50",
          title: "hand-added record",
          location: "apps/api/src/index-fixture-2.ts",
          severity: "low",
          batch: null,
          register: "open",
          sensitive: "false",
          sensitiveFor: "",
        },
        "\n# B50 · hand-added record\n\n## History\n",
      );
      check(
        "index-vs-file fixture: B50 has a record but NO catalogue row yet",
        [existsSync(recordPath("B50")), readCatalogue().some((r) => r.id === "B50")],
        [true, false],
      );

      const race = gatedRaceArgv(
        tmp,
        {
          args: [
            "file",
            "concurrent filer",
            "--location",
            "apps/api/src/conc-index.ts",
            "--severity",
            "low",
            "--batch",
            "F01",
            "--tier",
            "T1",
          ],
        },
        { args: ["index"] },
      );
      const argv = race.argv;
      let raced;
      try {
        raced = {
          code: 0,
          out: execSync(`node ${argv}`, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      check("index vs file: the orchestrator exited 0", raced.code, 0);
      check(
        "index vs file: `index` was provably BLOCKED behind the live filer (the overlap happened — it was not hoped for)",
        blockedBehind(race),
        race.lockPath,
      );
      const kids = JSON.parse(raced.out.trim().split("\n").pop());
      check(
        "index vs file: BOTH child processes exited 0",
        kids.map((k) => k.code),
        [0, 0],
      );
      check(
        "index vs file: the rebuild survives — B1, B50 and the concurrent filer's new bug all landed",
        readCatalogue()
          .map((r) => r.id)
          .sort(),
        ["B1", "B2", "B50"],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── discharge takes the catalogue lock too ──────────────────────────────
  // discharge's whole-ledger "byte-identical evidence" scan (the `seen` map
  // above) reads every OTHER shard's dischargeEvidence while holding only
  // THIS batch's own shard lock — so two `discharge` calls on DIFFERENT
  // batches never serialised against each other: each could scan before the
  // other's write landed, and both could admit the same evidence string.
  // Raced across F01 and F02 (which share no shard lock at all — the ONLY
  // thing that can serialise them is the catalogue lock) with the identical
  // evidence string on both sides.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "discharge-race fixture A",
        "--location",
        "apps/api/src/discharge-race-a.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.file([
        "discharge-race fixture B",
        "--location",
        "apps/api/src/discharge-race-b.ts",
        "--severity",
        "low",
        "--batch",
        "F02",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B1", "--pr", "950", "--proof", "REG-B1 jest: fixture A"]);
      cmds.prove(["B2", "--pr", "951", "--proof", "REG-B2 jest: fixture B"]);
      check(
        "discharge-race fixture: both rows proven, one per batch",
        [readShard("F01").rows[0]?.state, readShard("F02").rows[0]?.state],
        ["proven", "proven"],
      );

      const SHARED_EVIDENCE = "shared discharge run https://example.invalid/run/1234567890";
      const race = gatedRaceArgv(
        tmp,
        {
          args: [
            "discharge",
            "F01",
            "--evidence",
            "batch-wide evidence for F01, well over 40 chars",
            "--evidence-B1",
            SHARED_EVIDENCE,
          ],
        },
        {
          args: [
            "discharge",
            "F02",
            "--evidence",
            "batch-wide evidence for F02, well over 40 chars",
            "--evidence-B2",
            SHARED_EVIDENCE,
          ],
        },
      );
      const argv = race.argv;
      let raced;
      try {
        raced = {
          code: 0,
          out: execSync(`node ${argv}`, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      check("discharge race: the orchestrator exited 0", raced.code, 0);
      check(
        "discharge race: F02 was provably BLOCKED behind the live F01 discharge (the overlap happened)",
        blockedBehind(race),
        race.lockPath,
      );
      const kids = JSON.parse(raced.out.trim().split("\n").pop());
      check("discharge race: F01 (the one holding the lock first) succeeds", kids[0].code, 0);
      check(
        "discharge race: F02 is REFUSED the identical evidence — not silently admitted",
        kids[1].code !== 0,
        true,
      );
      check(
        "discharge race: the refusal names both rows",
        /B1 and B2|B2 and B1/.test(kids[1].out),
        true,
      );
      const byBatch = {
        F01: readShard("F01").rows[0],
        F02: readShard("F02").rows[0],
      };
      check(
        "discharge race: F01's row landed — done, with the shared evidence",
        [byBatch.F01?.state, byBatch.F01?.dischargeEvidence],
        ["done", SHARED_EVIDENCE],
      );
      check(
        "discharge race: F02's row was never written — still proven, refusal happened before any write",
        byBatch.F02?.state,
        "proven",
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── lock order: catalogue, then shard — enforced two ways ───────────────
  // Nothing above ever ASSERTS the order itself — every fix (file/move/
  // import/index/discharge) happened to get it right, but nothing would
  // notice a FUTURE command that took the locks the other way round until it
  // deadlocked in production. Two independent guards:
  //
  // (a) STATIC: parse this file's own source and fail if `withCatalogueLock(`
  //     appears lexically inside a `withShardLock(`/`withShardLocks(` call's
  //     own argument list (which is where its callback lives) — found by
  //     locating each opener's MATCHING close-paren via a paren-depth count
  //     from the opener, then searching that span as plain text. This is
  //     deliberately dumber than a real parser (no comment/string awareness),
  //     which is exactly what makes it trustworthy: nothing here needs to
  //     agree with what V8 thinks a token is, it only needs to see the same
  //     textual nesting a human reviewer would.
  {
    const src = readFileSync(SCRIPT_PATH, "utf8");
    const violations = [];
    const opener = /withShardLocks?\(/g;
    let m;
    while ((m = opener.exec(src))) {
      const parenStart = m.index + m[0].length - 1;
      let depth = 0;
      let end = -1;
      for (let i = parenStart; i < src.length; i++) {
        if (src[i] === "(") depth++;
        else if (src[i] === ")") {
          depth--;
          if (depth === 0) {
            end = i;
            break;
          }
        }
      }
      if (end === -1) continue; // unbalanced parens — a syntax error elsewhere, not this check's job
      const span = src.slice(parenStart, end);
      if (/withCatalogueLock\(/.test(span)) {
        const line = src.slice(0, m.index).split("\n").length;
        violations.push(`${m[0]} opener at line ${line} has withCatalogueLock( nested inside it`);
      }
    }
    check(
      "lock order (static): no withCatalogueLock( call is nested inside a withShardLock(/withShardLocks( callback",
      violations,
      [],
    );
  }

  // (b) RUNTIME: race two DIFFERENT commands that both take catalogue-then-
  //     shard — `move` (catalogue, then two shards) and `discharge`
  //     (catalogue, then one shard) — against each other on batches that
  //     share no shard lock at all, so the ONLY thing serializing them is the
  //     catalogue lock both correctly take first. If either ever regressed to
  //     the opposite order, this does not merely run slow: a cycle (one
  //     process holding shard-A waiting on the catalogue lock, another
  //     holding the catalogue lock waiting on shard-A) has no exit but each
  //     side's own LOCK_SPIN_MS timeout, so the pair would take upwards of
  //     10s and one side would exit non-zero — comfortably outside this
  //     probe's 5s budget.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "lock-order fixture A",
        "--location",
        "apps/api/src/lock-order-a.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cmds.file([
        "lock-order fixture B",
        "--location",
        "apps/api/src/lock-order-b.ts",
        "--severity",
        "low",
        "--batch",
        "F02",
        "--tier",
        "T1",
      ]);
      cmds.prove(["B2", "--pr", "960", "--proof", "REG-B2 jest: lock-order fixture"]);

      const race = gatedRaceArgv(
        tmp,
        { args: ["move", "B1", "--to", "F03"] },
        {
          args: [
            "discharge",
            "F02",
            "--evidence",
            "batch-wide evidence for F02, well over 40 chars",
          ],
        },
      );
      const argv = race.argv;
      let raced;
      try {
        raced = {
          code: 0,
          out: execSync(`node ${argv}`, {
            encoding: "utf8",
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 240000,
          }),
        };
      } catch (e) {
        raced = { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
      check("lock order (runtime): the orchestrator exited 0", raced.code, 0);
      check(
        "lock order (runtime): discharge was provably BLOCKED behind the live move (the overlap happened)",
        blockedBehind(race),
        race.lockPath,
      );
      const kids = JSON.parse(raced.out.trim().split("\n").pop());
      check(
        "lock order (runtime): move and discharge BOTH exited 0 — no deadlock, no refusal",
        kids.map((k) => k.code),
        [0, 0],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // campaign-check's T2 gate: a partial (or merely unrelated) Playwright
  // artifact must not turn an already-discharged T2 row red just because
  // that ONE file has nothing to say about it — it must fall back to the
  // row's own dischargeEvidence exactly as if no artifact existed at all.
  // Drives the REAL campaign-check.mjs as a child process against a
  // throwaway status dir (CAMPAIGN_CHECK_STATUS_DIR) and runs dir, never a
  // re-implementation of its gate logic.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const statusTmp = join(tmp, "status");
    const runsTmp = join(tmp, "runs");
    mkdirSync(statusTmp, { recursive: true });
    mkdirSync(runsTmp, { recursive: true });
    const row = {
      id: "B900",
      batch: "F01",
      tier: "T2",
      state: "done",
      pr: 900,
      proof: "REG-B900 e2e",
      evidence: null,
    };
    const runCampaignCheck = () => {
      try {
        return {
          code: 0,
          out: execSync(`node scripts/campaign-check.mjs --runs-dir ${JSON.stringify(runsTmp)}`, {
            encoding: "utf8",
            env: { ...process.env, CAMPAIGN_CHECK_STATUS_DIR: statusTmp },
            stdio: ["ignore", "pipe", "pipe"],
          }),
        };
      } catch (e) {
        return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
    };

    try {
      writeFileSync(join(statusTmp, "F01.jsonl"), JSON.stringify(row) + "\n");
      const noEvidence = runCampaignCheck();
      check(
        "campaign-check: a T2 done row with no artifact and no dischargeEvidence fails",
        noEvidence.code !== 0,
        true,
      );

      const withEvidence = {
        ...row,
        dischargeEvidence: "Railway deploy 1234abcd SUCCESS; Actions run 999 job 1 REG-B900 passed",
      };
      writeFileSync(join(statusTmp, "F01.jsonl"), JSON.stringify(withEvidence) + "\n");
      const noArtifact = runCampaignCheck();
      check(
        "campaign-check: dischargeEvidence alone passes when no artifact exists at all",
        noArtifact.code,
        0,
      );

      // The regression this guards against: an artifact exists, but it does
      // not mention B900 at all (it covers some OTHER id). Before the fix
      // this turned B900 red even though its own dischargeEvidence was right
      // there.
      writeFileSync(
        join(runsTmp, "web-e2e.json"),
        JSON.stringify({
          suites: [
            {
              specs: [
                { title: "REG-B901 unrelated", tests: [{ results: [{ status: "passed" }] }] },
              ],
            },
          ],
        }),
      );
      const partialArtifact = runCampaignCheck();
      check(
        "campaign-check: an artifact silent on this id still falls back to dischargeEvidence",
        partialArtifact.code,
        0,
      );

      // The artifact IS authoritative for ids it actually covers — a REAL
      // hit still wins over dischargeEvidence, and a FAILING hit still fails
      // even with dischargeEvidence present.
      writeFileSync(
        join(runsTmp, "web-e2e.json"),
        JSON.stringify({
          suites: [
            { specs: [{ title: "REG-B900 e2e", tests: [{ results: [{ status: "failed" }] }] }] },
          ],
        }),
      );
      const failingHit = runCampaignCheck();
      check(
        "campaign-check: a REAL failing hit for this id still fails it, dischargeEvidence or not",
        failingHit.code !== 0,
        true,
      );

      // `deferred` is unrepresentable under one-row-per-id and was ruled out
      // (2026-09-02) — campaign-check must reject it as an invalid state, not
      // silently pass it through as "nothing to verify yet".
      writeFileSync(
        join(statusTmp, "F01.jsonl"),
        JSON.stringify({ ...row, state: "deferred" }) + "\n",
      );
      const deferredRow = runCampaignCheck();
      check(
        "campaign-check: rejects a row carrying the removed 'deferred' state",
        deferredRow.code !== 0,
        true,
      );

      // The token grammar (REG_TOKEN_RE, shared with bugs.mjs via
      // reg-token.mjs) allows up to 4 digits, and bugs.mjs's own id-argument
      // checks match it via BUG_ID_RE — but this gate's ROW-ID check used to
      // be hard-coded to exactly 1-3 digits, so a real `file`-minted B1000
      // row would be rejected by THIS check forever, an unrepairable claim.
      // An evidence-only state (already-fixed) reaches the row-id check with
      // no jest/e2e artifact needed at all.
      writeFileSync(
        join(statusTmp, "F01.jsonl"),
        JSON.stringify({
          id: "B1000",
          batch: "F01",
          tier: "T1",
          state: "already-fixed",
          pr: null,
          proof: null,
          evidence: "confirmed already fixed on master, see PR #123",
        }) + "\n",
      );
      const fourDigitRow = runCampaignCheck();
      check("campaign-check: a 4-digit id (B1000) passes the row-id grammar", fourDigitRow.code, 0);

      // The grandfathered set is a hard-coded ALLOWLIST of exactly the three
      // historical ids (B24/B130/B154) — a fresh, planted duplicate outside
      // it must turn the gate red, never just warn, or the "byte-identical
      // dischargeEvidence" control is soft for every row, not just those
      // three.
      // B950/B951 — clearly clear of every id a fixture ABOVE this point in
      // this same self-test block already used (B900 in particular already
      // has a leftover, unrelated web-e2e.json artifact from an earlier
      // check), so this test cannot accidentally pass or fail via a stale
      // artifact hit instead of the shared-evidence logic under test.
      const SAME_EVIDENCE = "shared discharge run https://example.invalid/run/9999";
      writeFileSync(
        join(statusTmp, "F02.jsonl"),
        [
          JSON.stringify({
            id: "B950",
            batch: "F02",
            tier: "T2",
            state: "done",
            pr: 950,
            proof: "REG-B950",
            evidence: SAME_EVIDENCE,
            dischargeEvidence: SAME_EVIDENCE,
          }),
          JSON.stringify({
            id: "B951",
            batch: "F02",
            tier: "T2",
            state: "done",
            pr: 951,
            proof: "REG-B951",
            evidence: SAME_EVIDENCE,
            dischargeEvidence: SAME_EVIDENCE,
          }),
        ].join("\n") + "\n",
      );
      const freshDuplicate = runCampaignCheck();
      check(
        "campaign-check: a fresh shared-evidence duplicate OUTSIDE the grandfathered set fails the gate",
        freshDuplicate.code !== 0,
        true,
      );
      check(
        "campaign-check: the failure names both rows and the grandfathered set",
        freshDuplicate.out.includes("B950, B951") && freshDuplicate.out.includes("grandfathered"),
        true,
      );

      // The three HISTORICAL rows, by contrast, still only warn — this is
      // not a blanket allowlist bypass, just the three ids the ruling names.
      writeFileSync(
        join(statusTmp, "F02.jsonl"),
        [
          JSON.stringify({
            id: "B24",
            batch: "F02",
            tier: "T2",
            state: "done",
            pr: 24,
            proof: "REG-B24",
            evidence: SAME_EVIDENCE,
            dischargeEvidence: SAME_EVIDENCE,
          }),
          JSON.stringify({
            id: "B130",
            batch: "F02",
            tier: "T2",
            state: "done",
            pr: 130,
            proof: "REG-B130",
            evidence: SAME_EVIDENCE,
            dischargeEvidence: SAME_EVIDENCE,
          }),
        ].join("\n") + "\n",
      );
      const historicalDuplicate = runCampaignCheck();
      check(
        "campaign-check: the historical grandfathered pair still only warns (stays green)",
        historicalDuplicate.code,
        0,
      );
      rmSync(join(statusTmp, "F02.jsonl"), { force: true });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // The unknown-command guard used to consult the PROTOTYPE CHAIN
  // (`!cmds[cmd]`, on a plain object literal) — `cmds["toString"]`,
  // `["constructor"]`, `["valueOf"]` and `["hasOwnProperty"]` are all truthy
  // inherited functions, so each silently exited 0 having done nothing. A
  // hook or script that shells out and branches on the exit code reads that
  // as success. `cmds = Object.create(null)` makes every one of these
  // undefined, with no special-casing needed anywhere else.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    for (const inherited of ["toString", "constructor", "valueOf", "hasOwnProperty"]) {
      const result = runCli([inherited], tmp);
      check(
        `unknown command: '${inherited}' (an inherited Object.prototype member) is refused, not silently run`,
        result.code !== 0,
        true,
      );
      check(
        `unknown command: '${inherited}' is reported as unknown, not swallowed`,
        /unknown command/.test(result.out),
        true,
      );
    }
    rmSync(tmp, { recursive: true, force: true });
  }

  // campaign-check.mjs had NO top-level error guard — bugs.mjs got one
  // (`try { cmds[cmd](rest) } catch { … }`) but its sibling did not, so any
  // IO fault (a shard path replaced by a directory, a full disk) surfaced as
  // a raw Node stack trace in CI instead of the one-line `campaign-check:`
  // message every other failure prints.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const statusTmp = join(tmp, "status");
    const runsTmp = join(tmp, "runs");
    // A DIRECTORY where a shard FILE is expected — readFileSync throws EISDIR,
    // the same class of IO fault this guard exists for.
    mkdirSync(join(statusTmp, "F02.jsonl"), { recursive: true });
    mkdirSync(runsTmp, { recursive: true });
    const runCampaignCheckRaw = (env) => {
      try {
        return {
          code: 0,
          out: execSync(`node scripts/campaign-check.mjs --runs-dir ${JSON.stringify(runsTmp)}`, {
            encoding: "utf8",
            env: { ...process.env, CAMPAIGN_CHECK_STATUS_DIR: statusTmp, ...env },
            stdio: ["ignore", "pipe", "pipe"],
          }),
        };
      } catch (e) {
        return { code: e.status ?? 1, out: `${e.stdout ?? ""}${e.stderr ?? ""}` };
      }
    };
    const guarded = runCampaignCheckRaw({});
    check(
      "campaign-check: an IO fault exits non-zero, guarded rather than crashing unhandled",
      guarded.code !== 0,
      true,
    );
    check(
      "campaign-check: the guarded message names the fault in one line",
      /campaign-check: unexpected failure — /.test(guarded.out),
      true,
    );
    check(
      "campaign-check: the raw stack is hidden by default (no 'at ...' frame)",
      /\n\s+at /.test(guarded.out),
      false,
    );
    const debugged = runCampaignCheckRaw({ CAMPAIGN_CHECK_DEBUG: "1" });
    check(
      "campaign-check: CAMPAIGN_CHECK_DEBUG=1 surfaces the real stack instead",
      /\n\s+at /.test(debugged.out),
      true,
    );
    rmSync(tmp, { recursive: true, force: true });
  }

  // T13/R9 — `sync --check` must be a READ-ONLY mirror guard: it reports
  // whether every record's front matter mirrors its ledger row, but a `--check`
  // run must never itself write a record, and it must never report clean when
  // a shard state has drifted out from under its record without a real `sync`
  // to reconcile it. Driven entirely through the real CLI (`runCli`) so a
  // refusal-shaped exit is observed rather than short-circuited by an
  // in-process call.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      runCli(
        [
          "file",
          "Fixture",
          "--location",
          "apps/api/src/x.ts",
          "--severity",
          "high",
          "--batch",
          "F05",
          "--tier",
          "T1",
        ],
        tmp,
      ); // B1
      runCli(
        [
          "file",
          "Fixture",
          "--location",
          "apps/api/src/x.ts",
          "--severity",
          "high",
          "--batch",
          "F05",
          "--tier",
          "T1",
        ],
        tmp,
      ); // B2
      runCli(["sync", "--quiet"], tmp);

      // `code` alone cannot discriminate here: an unrecognised `--check` falls
      // through to a plain `sync`, which also exits 0. `ranASync` is therefore
      // asserted FALSE — a real read-only check must not print the writer's
      // "recorded N new event(s)" line — so this can only go green once
      // `--check` is a mode of its own.
      const clean = runCli(["sync", "--check"], tmp);
      check(
        "T13/R9: sync --check exits 0 and reports the records mirror the ledger",
        {
          code: clean.code,
          mirrors: /\d+ record\(s\) mirror the ledger/.test(clean.out),
          ranASync: /recorded \d+ new event/.test(clean.out),
        },
        { code: 0, mirrors: true, ranASync: false },
      );

      // Drift B1's shard state WITHOUT running a real sync to reconcile it —
      // exactly the state a ledger edit committed without `sync` leaves behind.
      const f05Path = join(tmp, "status", "F05.jsonl");
      const drifted = readFileSync(f05Path, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => {
          const row = JSON.parse(l);
          if (row.id === "B1") row.state = "done";
          return JSON.stringify(row);
        });
      writeFileSync(f05Path, drifted.join("\n") + "\n");

      const b1Path = join(tmp, "bugs", "B1.md");
      const beforeCheck = readFileSync(b1Path, "utf8");
      const anchorPath = join(tmp, "sync-state.json");
      // A clock-independent read-only oracle. Comparing the anchor's bytes
      // alone leans on `at` differing between two runs, so two syncs landing
      // in the same millisecond would look untouched. `writeSyncState` rewrites
      // the file WHOLESALE as `{ lastSha, at }`, so a sentinel key planted here
      // cannot survive any write, whatever the clock says.
      if (existsSync(anchorPath)) {
        const anchor = JSON.parse(readFileSync(anchorPath, "utf8"));
        anchor.selfTestSentinel = "T13-read-only-probe";
        writeFileSync(anchorPath, JSON.stringify(anchor, null, 2) + "\n");
      }
      const readAnchor = () => (existsSync(anchorPath) ? readFileSync(anchorPath, "utf8") : null);
      const anchorBeforeCheck = readAnchor();

      const dirty = runCli(["sync", "--check"], tmp);
      check("T13/R9: sync --check exits 1 when a shard state has drifted", dirty.code, 1);
      // The drifted id is asserted together with the count and with the
      // absence of the writer's line: on its own, `out.includes("B1")` is
      // already true today because the plain `sync` that runs instead prints
      // B1 while RECONCILING it.
      check(
        "T13/R9: sync --check reports the out-of-date count and names the drifted id",
        {
          count: dirty.out.includes("1 record(s) out of date"),
          named: /\bB1\b/.test(dirty.out),
          ranASync: /recorded \d+ new event/.test(dirty.out),
        },
        { count: true, named: true, ranASync: false },
      );
      check(
        "T13/R9: sync --check does NOT write the record it found out of date",
        readFileSync(b1Path, "utf8"),
        beforeCheck,
      );
      check("T13/R9: sync --check does not touch the sync anchor", readAnchor(), anchorBeforeCheck);

      runCli(["sync", "--quiet"], tmp);
      const reconciled = runCli(["sync", "--check"], tmp);
      check(
        "T13/R9: after a real sync reconciles the drift, --check is clean again",
        {
          code: reconciled.code,
          mirrors: /\d+ record\(s\) mirror the ledger/.test(reconciled.out),
        },
        { code: 0, mirrors: true },
      );

      // A typo'd flag (`--chek`) used to fall through unrecognised to the
      // WRITING sync path and exit 0 — the wrong default for what is now a
      // pre-push gate. It must be refused outright, before any read.
      const typoed = runCli(["sync", "--chek"], tmp);
      check(
        "T13/R9: an unrecognised sync flag is refused, not silently treated as a write",
        {
          code: typoed.code,
          ranASync: /recorded \d+ new event/.test(typoed.out),
          named: typoed.out.includes("unknown flag"),
        },
        { code: 1, ranASync: false, named: true },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T13b/R9 — the pre-push guard: `sync --check` against the REAL repository
  // tree (no BUGS_ROOT override, cwd = REPO_ROOT) must exit clean, having
  // actually examined the real records, when the committed records already
  // mirror the ledger. Before the implementation, `--check` is not
  // recognised and a plain `sync` runs instead, which prints "recorded N new
  // event(s)." rather than the check's own message. `--check` returns before
  // `commitMentions` (never reaching the anchor's first-run/re-anchor
  // branch), so this run touches no machine-local state and needs no
  // snapshot/restore around it.
  {
    const real = runCli(["sync", "--check"], undefined);
    check(
      "T13b/R9: sync --check against the real tree is clean and read-only",
      {
        code: real.code,
        mirrors: /\d+ record\(s\) mirror the ledger/.test(real.out),
        // The vacuity this closes: `runCli` used to pass no `cwd`, so
        // invoking this from any directory other than the repo root (e.g.
        // `apps/api`) resolved the catalogue path against the wrong
        // directory, saw an EMPTY catalogue, and printed the mirror-clean
        // line having examined zero real records — a permanent green no-op.
        // Parsing the examined count out of the message and requiring >= 1
        // is the only assertion here that can catch that regression.
        examined: Number((real.out.match(/(\d+) record\(s\) mirror/) || [])[1]) >= 1,
        ranASync: /recorded \d+ new event/.test(real.out),
      },
      { code: 0, mirrors: true, examined: true, ranASync: false },
    );
  }

  // T14/R10 — `move` gains a first-time TRIAGE path for a bug filed with no
  // `--batch` (no ledger row at all yet): it must require `--tier` (a ledger
  // tier is a ruling, not a default — the same rule `file --batch` already
  // enforces), create the row as a genuinely NEW one, and log the triage as a
  // History event — while the EXISTING re-home path (a bug that already has a
  // ledger row) keeps working without `--tier`.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      runCli(
        ["file", "Triage fixture", "--location", "apps/api/src/x.ts", "--severity", "high"],
        tmp,
      ); // B1, no --batch

      // A FIXTURE PRECONDITION, not a scored check — `file` without `--batch`
      // already leaves a bug uncampaigned today, and the red-gate contract bars
      // asserting what is already true. It throws instead, so a broken fixture
      // is loud without counting as a green new check.
      const fresh = runCli(["show", "B1"], tmp);
      if (!fresh.out.includes("state: uncampaigned"))
        throw new Error("T14 fixture precondition broken: fresh bug is not uncampaigned");

      // `code` 1 alone proves nothing: today `move B1 --to F05` already exits 1
      // with "B1 is in no ledger shard — nothing to move", a refusal that has
      // nothing to do with `--tier`. The old message is asserted ABSENT so the
      // dead-end cannot masquerade as the new guard.
      const noTier = runCli(["move", "B1", "--to", "F05"], tmp);
      check(
        "T14/R10: triage-move without --tier is refused because --tier is required",
        {
          code: noTier.code,
          tier: noTier.out.includes("--tier is required"),
          oldMsg: noTier.out.includes("no ledger shard"),
        },
        { code: 1, tier: true, oldMsg: false },
      );

      const triaged = runCli(
        ["move", "B1", "--to", "F05", "--tier", "T1", "--why", "triage reason"],
        tmp,
      );
      check("T14/R10: triage-move with --tier succeeds", triaged.code, 0);
      check(
        "T14/R10: triage-move reports it created the first ledger row",
        triaged.out.includes("first ledger row"),
        true,
      );

      const f05Path = join(tmp, "status", "F05.jsonl");
      const f05Exists = existsSync(f05Path);
      check("T14/R10: F05.jsonl exists after the triage-move", f05Exists, true);
      const f05Lines = f05Exists ? readFileSync(f05Path, "utf8").split("\n").filter(Boolean) : [];
      check("T14/R10: F05.jsonl holds exactly one row after the triage-move", f05Lines.length, 1);
      const f05Row = f05Lines.length === 1 ? JSON.parse(f05Lines[0]) : null;
      check(
        "T14/R10: the triage-move's ledger row carries id/batch/tier/state",
        f05Row && { id: f05Row.id, batch: f05Row.batch, tier: f05Row.tier, state: f05Row.state },
        { id: "B1", batch: "F05", tier: "T1", state: "queued" },
      );

      const afterTriage = runCli(["show", "B1"], tmp);
      check(
        "T14/R10: show B1 reflects the new batch",
        afterTriage.out.includes("batch: F05"),
        true,
      );
      check("T14/R10: show B1 reflects the new tier", afterTriage.out.includes("tier: T1"), true);
      check(
        "T14/R10: show B1 reflects the new state",
        afterTriage.out.includes("state: queued"),
        true,
      );
      check(
        "T14/R10: show B1's History carries a line naming the triage as batched into F05",
        afterTriage.out.split("\n").some((l) => l.includes("batched") && l.includes("F05")),
        true,
      );
      check(
        "T14/R10: show B1's History records the triage's --why reason",
        afterTriage.out
          .split("\n")
          .some((l) => l.includes("batched") && l.includes("triage reason")),
        true,
      );

      // The catalogue write (`cat.batch = to`) is otherwise untested: `show`
      // renders the record (whose batch comes from the ledger row via
      // `frontFor`) and `batchIndex` keys off the shards, not the catalogue —
      // `list --batch` is the ONE reader keyed off the catalogue's own copy.
      const listF05 = runCli(["list", "--batch", "F05"], tmp);
      check(
        "T14/R10: list --batch F05 shows the triaged bug (catalogue.batch was updated)",
        /\bB1\b/.test(listF05.out),
        true,
      );

      // The re-home path is pre-existing behavior, so it needs an oracle of its
      // own rather than riding on the triage row: `--tier` must NOT be demanded
      // of a bug that already has a ledger row.
      const rehomed = runCli(["move", "B1", "--to", "F06"], tmp);
      check(
        "T14/R10: an existing ledger row can still be re-homed without --tier",
        { code: rehomed.code, tierDemanded: rehomed.out.includes("--tier is required") },
        { code: 0, tierDemanded: false },
      );
      const f05After = existsSync(f05Path)
        ? readFileSync(f05Path, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      // The shard's continued EXISTENCE is asserted alongside the absence:
      // `move` rewrites the source shard with its remaining rows (an empty file
      // when none are left), so "F05.jsonl was never created" must not be able
      // to satisfy "F05 no longer holds B1".
      check(
        "T14/R10: F05's shard survives the re-home and no longer holds B1",
        { exists: existsSync(f05Path), holdsB1: f05After.some((r) => r.id === "B1") },
        { exists: true, holdsB1: false },
      );
      const f06Path = join(tmp, "status", "F06.jsonl");
      const f06Rows = existsSync(f06Path)
        ? readFileSync(f06Path, "utf8")
            .split("\n")
            .filter(Boolean)
            .map((l) => JSON.parse(l))
        : [];
      check(
        "T14/R10: F06's shard holds B1 after the re-home",
        f06Rows.some((r) => r.id === "B1"),
        true,
      );
      const listF06AfterRehome = runCli(["list", "--batch", "F06"], tmp);
      const listF05AfterRehome = runCli(["list", "--batch", "F05"], tmp);
      check(
        "T14/R10: list --batch reflects the re-home's catalogue update too",
        {
          f06HasB1: /\bB1\b/.test(listF06AfterRehome.out),
          f05HasB1: /\bB1\b/.test(listF05AfterRehome.out),
        },
        { f06HasB1: true, f05HasB1: false },
      );

      // Same discrimination problem as the --tier refusal: today an unknown id
      // exits 1 with the very same "is in no ledger shard" message an existing
      // but unbatched bug gets, so the old message is asserted absent.
      const unknown = runCli(["move", "B9", "--to", "F05", "--tier", "T1"], tmp);
      check(
        "T14/R10: triage-move on an id outside the catalogue is refused as an unknown id",
        {
          code: unknown.code,
          unknown: unknown.out.includes("unknown id"),
          oldMsg: unknown.out.includes("no ledger shard"),
        },
        { code: 1, unknown: true, oldMsg: false },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // ── T1-T7: `--tag` support (file/tag/list/stats/show/sync) + `already-fixed`
  // (2026-09-12-security-registry-tags test plan §2). `--tag`, the `tag`
  // subcommand and `already-fixed` do not exist yet — see that plan's §6 red
  // gate for the expected failure per T#. `cmds.file`/`cmds.list`/`cmds.stats`/
  // `cmds.sync` already exist and silently ignore an unrecognised flag, so
  // those run IN-PROCESS; `tag` and `already-fixed` are unknown subcommands
  // today, so those go through `runCli()` — the real CLI dispatch reports an
  // unknown command as a normal (non-throwing) refusal, which keeps the
  // failure an assertion mismatch rather than a thrown "not a function".

  // T1/R1: `file --tag` dedupes + sorts across repeated flags, into both the
  // catalogue row and the record's front matter.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "Tag dedup fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--tag",
        "security",
        "--tag",
        "audit-2026-06 security",
      ]);
      const row = readCatalogue().find((r) => r.id === "B1");
      check(
        "T1/R1: file --tag dedupes+sorts repeated --tag flags into the catalogue row",
        row?.tags,
        ["audit-2026-06", "security"],
      );
      const rec = readRecord("B1");
      check("T1/R1: file --tag also lands in the record's front matter", rec?.front?.tags, [
        "audit-2026-06",
        "security",
      ]);
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T2/R1: an invalid tag string (uppercase/underscore) is refused, not
  // written — via runCli, since the refusal must be a real process exit for
  // the "catalogue unchanged" half of the assertion to mean anything.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    try {
      process.env.BUGS_ROOT = tmp;
      const beforeCount = readCatalogue().length;
      const attempt = runCli(
        [
          "file",
          "Bad tag fixture",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--tag",
          "Bad_Tag",
        ],
        tmp,
      );
      const afterCount = readCatalogue().length;
      check(
        "T2/R1: file --tag rejects an invalid tag (exit 1, catalogue unchanged, stderr names it)",
        {
          code: attempt.code,
          catalogueGrew: afterCount !== beforeCount,
          namesBadTag: attempt.out.includes("Bad_Tag"),
        },
        { code: 1, catalogueGrew: false, namesBadTag: true },
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B453/R-id: `file --id B###` lets a lead pin a SPECIFIC id (a reservation
  // shared across several lanes/trees) instead of taking this tree's own
  // max+1 — the exact collision the bug report names: three lanes each
  // minting max+1 independently landed on the same id. Covers: a reservation
  // ahead of this tree's max is honoured; one already in use is refused
  // (B455: in use, not merely at-or-below max — a free id below max is honoured);
  // an id with an orphan record but no catalogue/ledger row is still refused
  // (a stale fixture from a prior partial `file` must not be silently
  // overwritten); the reservation being far ahead of max+1 does not disturb
  // the NEXT auto-mint once the reserved lane's own `file` lands normally.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    try {
      process.env.BUGS_ROOT = tmp;
      cmds.file([
        "id-flag fixture: auto-minted first bug",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      // this tree's only id so far is B1 (maxId=1) — a lead reservation of B5
      // simulates a peer lane that has already filed up through B4.
      cmds.file([
        "id-flag fixture: lead-reserved id",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--id",
        "B5",
      ]);
      check(
        "B453/R-id: file --id B5 files under the reserved id, not this tree's own max+1 (B2)",
        readCatalogue()
          .map((r) => r.id)
          .sort(),
        ["B1", "B5"],
      );

      const atMax = runCli(
        [
          "file",
          "id-flag fixture: reservation not ahead of max",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B5",
        ],
        tmp,
      );
      check(
        "B453/R-id: --id at-or-below this tree's current max is refused (exit 1, names the max)",
        { code: atMax.code, namesMax: atMax.out.includes("B5") },
        { code: 1, namesMax: true },
      );

      // B455: refusal is about an id being IN USE, not about being at-or-below max. B1 is below
      // max AND in use, so it is still refused; a FREE id below max is accepted at the end.
      const belowMax = runCli(
        [
          "file",
          "id-flag fixture: reservation below max but in use",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B1",
        ],
        tmp,
      );
      check("B453/R-id: --id below max that is already in use is refused", belowMax.code, 1);

      // an id ahead of max but with an orphan record (no catalogue/ledger row
      // behind it — e.g. a prior `file` that wrote the record then crashed
      // before the catalogue write) must still be refused, not silently
      // overwritten.
      mkdirSync(join(tmp, "bugs"), { recursive: true });
      writeFileSync(
        join(tmp, "bugs", "B9.md"),
        "---\nid: B9\ntitle: orphan\n---\n\n# B9 · orphan\n",
      );
      const orphan = runCli(
        [
          "file",
          "id-flag fixture: reservation collides with an orphan record",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B9",
        ],
        tmp,
      );
      check(
        "B453/R-id: --id already holding an orphan record (no catalogue row) is still refused",
        { code: orphan.code, namesRecord: orphan.out.includes("B9") },
        { code: 1, namesRecord: true },
      );

      const malformed = runCli(
        [
          "file",
          "id-flag fixture: malformed id",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "not-an-id",
        ],
        tmp,
      );
      check(
        "B453/R-id: a malformed --id value is refused before the catalogue lock",
        malformed.code,
        1,
      );

      // the reserved id (B5) becomes part of this tree's own union the moment
      // it lands — "never infer a free id from a gap" (the maxId comment
      // above) means the B2-B4 gap it left behind stays reserved for
      // whichever OTHER lane actually holds those ids; the next plain `file`
      // here takes max+1 over the real union, i.e. B6, never a gap-fill.
      cmds.file([
        "id-flag fixture: next auto-mint after a reservation",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      check(
        "B453/R-id: the next auto-mint after a reservation is max+1 over the real union (B6), never a gap-fill",
        readCatalogue()
          .map((r) => r.id)
          .sort(),
        ["B1", "B5", "B6"],
      );

      // B455: B3 sits in the B2-B4 gap, below max (B6) and free — a lead filing a reserved id
      // that a peer lane never used must not be refused for being "behind" the tree.
      const free = runCli(
        [
          "file",
          "id-flag fixture: free id below max",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B3",
        ],
        tmp,
      );
      check(
        "B455: --id that is free but below this tree's max is accepted",
        {
          code: free.code,
          ids: readCatalogue()
            .map((r) => r.id)
            .sort(),
          record: existsSync(recordPath("B3")),
        },
        { code: 0, ids: ["B1", "B3", "B5", "B6"], record: true },
      );
      const again = runCli(
        [
          "file",
          "id-flag fixture: the same free id twice",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B3",
        ],
        tmp,
      );
      check(
        "B455: the id just filed is now in use and is refused",
        { code: again.code, namesId: again.out.includes("B3") },
        { code: 1, namesId: true },
      );
      // An id held only by a ledger row (no catalogue row, no record) is in use too.
      mkdirSync(join(tmp, "status"), { recursive: true });
      writeFileSync(
        join(tmp, "status", "F09.jsonl"),
        JSON.stringify({ id: "B4", batch: "F09", tier: "T1", state: "queued" }) + "\n",
      );
      const shardOnly = runCli(
        [
          "file",
          "id-flag fixture: id held only by a ledger shard",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--id",
          "B4",
        ],
        tmp,
      );
      check(
        "B455: an id held only by a ledger shard row is refused",
        { code: shardOnly.code, namesId: shardOnly.out.includes("B4") },
        { code: 1, namesId: true },
      );
      // The auto-mint is untouched: max+1 over the union, never the free gap id.
      cmds.file([
        "id-flag fixture: auto-mint after a below-max reservation",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      check(
        "B455: auto-mint still takes max+1 over the union (B7), not a gap",
        readCatalogue()
          .map((r) => r.id)
          .sort(),
        ["B1", "B3", "B5", "B6", "B7"],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Freshness guard: `file` in a tracked tree behind origin/master must refuse, not mint an id
  // master already holds (B1291, B1292). Real git fixtures: a bare origin plus clones.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-fresh-"));
    const PFX = registrySource().prefix; // the tracked register dir, from registry-root.mjs only
    const sh = (cwd, ...a) => {
      const r = spawnSync("git", ["-C", cwd, ...a], { encoding: "utf8", env: scrubbedGitEnv() });
      if (r.status !== 0) throw new Error(`git ${a.join(" ")}: ${r.stderr}`);
      return r.stdout;
    };
    const row = (n) => JSON.stringify({ id: `B${n}`, title: `t${n}`, severity: "low" });
    const cfg = (d) => {
      sh(d, "config", "user.email", "t@example.test");
      sh(d, "config", "user.name", "t");
      sh(d, "config", "commit.gpgsign", "false");
    };
    const addRows = (d, ...ns) => {
      mkdirSync(join(d, PFX), { recursive: true });
      writeFileSync(join(d, PFX, "bugs.jsonl"), ns.map((n) => row(n)).join("\n") + "\n");
      sh(d, "add", `${PFX}/bugs.jsonl`);
      sh(d, "commit", "-q", "-m", `rows ${ns.join(",")}`);
    };
    const build = (name) => {
      const base = join(tmp, name);
      const origin = join(base, "origin.git");
      mkdirSync(base, { recursive: true });
      sh(base, "init", "-q", "--bare", "-b", "master", origin);
      const a = join(base, "a");
      sh(base, "clone", "-q", origin, a);
      cfg(a);
      sh(a, "checkout", "-q", "-B", "master");
      addRows(a, 1, 2);
      sh(a, "push", "-q", "origin", "master");
      const b = join(base, "b");
      sh(base, "clone", "-q", origin, b);
      cfg(b);
      return { origin, a, b };
    };
    // B1585: every fixture tree of one build shares that build's claim ledger and open-PR answer
    // (BUGS_ID_CLAIMS_DIR, BUGS_OPEN_PRS_FILE), never the machine's real ledger or GitHub.
    const page = (nodes, more = false) => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: more, endCursor: more ? `c${nodes[0]?.number ?? 0}` : null },
            nodes,
          },
        },
      },
    });
    const prsData = (nodes, more = false) => JSON.stringify(page(nodes, more));
    const prNode = (number, ...ids) => ({
      number,
      files: {
        pageInfo: { hasNextPage: false },
        nodes: ids.map((id) => ({ path: `${PFX}/bugs/${id}.md`, changeType: "ADDED" })),
      },
    });
    const setPrs = (tree, body) => writeFileSync(join(tree, "..", "open-prs.json"), body);
    const fileIn = (tree, extra = [], title = "freshness fixture") => {
      const base = join(tree, "..");
      if (!existsSync(join(base, "open-prs.json"))) setPrs(tree, prsData([]));
      return runCli(
        ["file", title, "--location", "x.ts", "--severity", "low", ...extra],
        join(tree, PFX),
        undefined,
        {
          BUGS_FRESHNESS_REPO: tree,
          BUGS_ID_CLAIMS_DIR: join(base, "claims"),
          BUGS_OPEN_PRS_FILE: join(base, "open-prs.json"),
        },
      );
    };
    const claimsOf = (tree) => {
      const d = join(tree, "..", "claims");
      return existsSync(d) ? readdirSync(d).sort() : [];
    };
    const catalogueOf = (tree) => readFileSync(join(tree, PFX, "bugs.jsonl"), "utf8");
    const recordsIn = (tree) =>
      readdirSync(join(tree, PFX), { recursive: true }).filter(
        (n) => !/bugs\.jsonl$/.test(String(n)),
      );
    try {
      // 1. fresh tree mints B3
      {
        const { a } = build("fresh");
        const r = fileIn(a);
        check(
          "freshness: a tree level with origin/master mints B3",
          [r.code, /B3/.test(r.out)],
          [0, true],
        );
      }
      // 2. master gained B3 elsewhere; this tree has not pulled
      {
        const { a, b } = build("stale-rows");
        addRows(b, 1, 2, 3);
        sh(b, "push", "-q", "origin", "master");
        const before = catalogueOf(a);
        const filesBefore = recordsIn(a).sort();
        const r = fileIn(a);
        check("freshness: a stale tree is refused (exit 1)", r.code, 1);
        check(
          "freshness: the refusal says the tree is behind origin/master and how to catch up",
          [
            /refusing to mint a bug id/.test(r.out),
            /is behind origin[/]master/.test(r.out),
            /git merge origin[/]master/.test(r.out),
          ],
          [true, true, true],
        );
        check(
          "freshness: a refused file leaves the catalogue byte-identical",
          catalogueOf(a),
          before,
        );
        check("freshness: a refused file creates no record", recordsIn(a).sort(), filesBefore);
        // HEAD contains master but this tree register lacks a row master holds: the id is named.
        sh(a, "pull", "-q", "--ff-only");
        addRows(a, 1, 2);
        const r2 = fileIn(a);
        check(
          "freshness: a row master holds that this tree lacks is refused and named",
          [r2.code, /B3/.test(r2.out), /refusing to mint a bug id/.test(r2.out)],
          [1, true, true],
        );
      }
      // 3. master moved on without touching the register
      {
        const { a, b } = build("stale-head");
        writeFileSync(join(b, "other.txt"), "x\n");
        sh(b, "add", "other.txt");
        sh(b, "commit", "-q", "-m", "other");
        sh(b, "push", "-q", "origin", "master");
        const r = fileIn(a);
        check(
          "freshness: HEAD behind origin/master is refused even when the register matches",
          [r.code, /does not contain origin\/master/.test(r.out)],
          [1, true],
        );
      }
      // 4. origin unreachable: fail closed
      {
        const { a } = build("no-origin");
        sh(a, "remote", "set-url", "origin", join(tmp, "no-origin", "missing.git"));
        const r = fileIn(a);
        check(
          "freshness: an unreachable origin is refused, naming the fetch",
          [
            r.code,
            /git fetch origin master failed/.test(r.out),
            /could not be checked against origin[/]master/.test(r.out),
            /is behind/.test(r.out),
          ],
          [1, true, true, false],
        );
      }
      // 5. feature branch containing origin/master plus its own commit mints
      {
        const { a } = build("feature");
        sh(a, "checkout", "-q", "-b", "feat/x");
        writeFileSync(join(a, "own.txt"), "x\n");
        sh(a, "add", "own.txt");
        sh(a, "commit", "-q", "-m", "own");
        const r = fileIn(a);
        check(
          "freshness: a feature branch ahead of origin/master mints",
          [r.code, /B3/.test(r.out)],
          [0, true],
        );
      }
      // 6. --id on a stale tree
      {
        const { a, b } = build("stale-id");
        addRows(b, 1, 2, 3);
        sh(b, "push", "-q", "origin", "master");
        const r = fileIn(a, ["--id", "B9"]);
        check(
          "freshness: --id on a stale tree is refused",
          [r.code, /behind origin\/master/.test(r.out)],
          [1, true],
        );
      }
      // 8. B1585: two trees level with origin/master used to mint the SAME id (B1580 three times on
      // 12-02). The machine-local claim ledger hands the second tree the next id.
      {
        const { a, b } = build("two-trees");
        const ra = fileIn(a, [], "tree a's bug");
        const rb = fileIn(b, [], "tree b's bug");
        check(
          "REG-B1585 two trees current with master mint different ids (B3, then B4)",
          [ra.code, /filed B3\b/.test(ra.out), rb.code, /filed B4\b/.test(rb.out)],
          [0, true, 0, true],
        );
        check("REG-B1585 both mints are claimed on this machine", claimsOf(a), ["B3", "B4"]);
        const claimB4 = join(a, "..", "claims", "B4");
        check(
          "REG-B1585 a claim names the tree that took it",
          existsSync(claimB4) && JSON.parse(readFileSync(claimB4, "utf8")).tree,
          b,
        );
      }
      // 9. an open PR (another machine) adds B3 and B5: the next id is B6, never a hole below it.
      {
        const { a } = build("open-pr");
        setPrs(a, prsData([prNode(4700, "B3"), prNode(4701, "B5")]));
        const r = fileIn(a);
        check(
          "REG-B1585 ids open PRs add are taken: a fresh tree mints B6 past #4701's B5",
          [r.code, /filed B6\b/.test(r.out)],
          [0, true],
        );
      }
      // 10. --id that an open PR adds is refused, naming the PR; one no PR holds is still accepted.
      {
        const { a } = build("open-pr-id");
        setPrs(a, prsData([prNode(4700, "B7")]));
        const before = catalogueOf(a);
        const r = fileIn(a, ["--id", "B7"]);
        check(
          "REG-B1585 --id an open PR adds is refused, naming the PR",
          [r.code, /B7/.test(r.out), /#4700/.test(r.out), catalogueOf(a) === before],
          [1, true, true, true],
        );
        const ok = fileIn(a, ["--id", "B8"]);
        check(
          "REG-B1585 --id no one holds is accepted",
          [ok.code, /filed B8\b/.test(ok.out)],
          [0, true],
        );
      }
      // 11. --id another tree on this machine already claimed is refused.
      {
        const { a, b } = build("claimed-id");
        const ra = fileIn(a, ["--id", "B9"], "tree a's bug");
        const before = catalogueOf(b);
        const rb = fileIn(b, ["--id", "B9"], "tree b's bug");
        check(
          "REG-B1585 --id claimed by another tree on this machine is refused",
          [ra.code, rb.code, /B9 is already claimed/.test(rb.out), catalogueOf(b) === before],
          [0, 1, true, true],
        );
      }
      // 12. fail closed: the open-PR read fails, so nothing is minted or claimed.
      {
        const { a } = build("prs-down");
        setPrs(a, JSON.stringify({ errors: [{ message: "rate limited" }] }));
        const before = catalogueOf(a);
        const r = fileIn(a);
        check(
          "REG-B1585 an open-PR read that fails refuses the mint (catalogue and ledger untouched)",
          [
            r.code,
            /could not read the ids open PRs hold/.test(r.out),
            catalogueOf(a) === before,
            claimsOf(a),
          ],
          [1, true, true, []],
        );
      }
      // 13. more than 100 open PRs: every page is read (R-1122), so an id on the newest page counts.
      {
        const { a } = build("prs-pages");
        setPrs(a, JSON.stringify([page([prNode(4700, "B4")], true), page([prNode(4801, "B9")])]));
        const r = fileIn(a);
        check(
          "REG-B1585 more than 100 open PRs: the next page is read too, so B9 on it counts (mints B10)",
          [r.code, /filed B10\b/.test(r.out)],
          [0, true],
        );
      }
      // 14. past the page cap the mint refuses (fail closed) rather than skip the newest PRs.
      {
        const { a } = build("prs-cap");
        setPrs(
          a,
          JSON.stringify(Array.from({ length: 11 }, (_, i) => page([prNode(5000 + i)], true))),
        );
        const before = catalogueOf(a);
        const r = fileIn(a);
        check(
          "REG-B1585 more open PRs than the page cap refuses the mint (catalogue and ledger untouched)",
          [r.code, /more than 1000 open PRs/.test(r.out), catalogueOf(a) === before, claimsOf(a)],
          [1, true, true, []],
        );
      }
      // 15. R-1006: every argument is checked before the claim; a tree retakes its own claim.
      {
        const { a } = build("claim-late");
        const bad = fileIn(a, ["--id", "B9", "--batch", "F01"]);
        check(
          "REG-B1585 a refused --batch without --tier claims nothing",
          [bad.code, /--tier T1\|T2\|T3 is required/.test(bad.out), claimsOf(a)],
          [1, true, []],
        );
        mkdirSync(join(a, "..", "claims"), { recursive: true });
        writeFileSync(join(a, "..", "claims", "B11"), JSON.stringify({ id: "B11", tree: a }));
        const again = fileIn(a, ["--id", "B11"]);
        check(
          "REG-B1585 --id a claim this tree already holds is accepted (a re-run)",
          [again.code, /filed B11\b/.test(again.out)],
          [0, true],
        );
      }
      // 16. a lead reservation (tree "lead") is taken by the first tree that files it, and only that one.
      {
        const { a, b } = build("lead-claim");
        mkdirSync(join(a, "..", "claims"), { recursive: true });
        const claim = join(a, "..", "claims", "B12");
        writeFileSync(claim, JSON.stringify({ id: "B12", tree: "lead", pid: 0 }));
        const ra = fileIn(a, ["--id", "B12"], "tree a's bug");
        const taken = JSON.parse(readFileSync(claim, "utf8"));
        const rb = fileIn(b, ["--id", "B12"], "tree b's bug");
        check(
          "REG-B1585 a lead reservation is taken by its tree and then refused to another",
          [ra.code, taken.tree, taken.assignedBy, rb.code, /B12 is already claimed/.test(rb.out)],
          [0, a, "lead", 1, true],
        );
      }
      // 7. which repo is checked: a fixture BUGS_ROOT skips, but a BUGS_ROOT that is this repo's own
      // register (plane-intake --apply always sets it so) is checked like no BUGS_ROOT at all.
      {
        const p = PFX;
        const own = join(REPO_ROOT, PFX);
        const seam = { BUGS_ROOT: tmp, BUGS_FRESHNESS_REPO: "seam" };
        check(
          "freshness: freshnessRepoFor checks the real register however it is reached",
          [
            freshnessRepoFor({}, REPO_ROOT, p),
            freshnessRepoFor({ BUGS_ROOT: own }, REPO_ROOT, p),
            freshnessRepoFor({ BUGS_ROOT: tmp }, REPO_ROOT, p),
            freshnessRepoFor({ ...seam, BUGS_SELF_TEST: "1" }, REPO_ROOT, p),
            freshnessRepoFor(seam, REPO_ROOT, p),
          ],
          [REPO_ROOT, REPO_ROOT, null, "seam", null],
        );
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T3/R3: `list --tag` AND-filters alongside `--open` — a tagged row is
  // included, an untagged sibling is not, and a DONE row is excluded by
  // `--open` even though it carries the tag.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    try {
      process.env.BUGS_ROOT = tmp;
      cmds.file([
        "Tagged fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
        "--tag",
        "security",
      ]);
      cmds.file([
        "Untagged fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      const tagListOut = capture(() => cmds.list(["--tag", "security"]));
      check(
        "T3/R3: list --tag security includes the tagged id, excludes the untagged one",
        { hasB1: /\bB1\b/.test(tagListOut), hasB2: /\bB2\b/.test(tagListOut) },
        { hasB1: true, hasB2: false },
      );

      // Flip B1's ledger row to `done` directly (bypassing prove/discharge,
      // exactly like the sync-revisit fixture above) so `--open` --tag proves
      // an AND-filter, not just `list --tag` alone.
      mkdirSync(STATUS_DIR(), { recursive: true });
      writeFileSync(
        shardPath("F01"),
        JSON.stringify({
          id: "B1",
          batch: "F01",
          tier: "T1",
          state: "done",
          pr: null,
          proof: "REG-B1",
          evidence: null,
        }) + "\n",
      );
      const doneOpenOut = capture(() => cmds.list(["--tag", "security", "--open"]));
      const tagOnlyAfterDone = capture(() => cmds.list(["--tag", "security"]));
      check(
        "T3/R3: list --tag AND-filters with --open",
        {
          openTaggedHasB1: /\bB1\b/.test(doneOpenOut),
          tagOnlyHasB1: /\bB1\b/.test(tagOnlyAfterDone),
          tagOnlyHasB2: /\bB2\b/.test(tagOnlyAfterDone),
        },
        { openTaggedHasB1: false, tagOnlyHasB1: true, tagOnlyHasB2: false },
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T4/R4: `stats` reports a `byTag` count for a filed row's tag.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    try {
      process.env.BUGS_ROOT = tmp;
      cmds.file([
        "byTag fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
        "--tag",
        "security",
      ]);
      const statsOut = capture(() => cmds.stats());
      // Parse the printed `byTag` object rather than substring-matching the
      // rendered JSON: a correct implementation that spaces it differently
      // (`{ "security": 1 }`) must still pass, and an unrelated future stats
      // line that happens to contain the substring must not make it pass.
      const byTagLine = /^tags\s*:\s*(\{.*\})\s*$/m.exec(statsOut);
      let byTag = byTagLine ? `unparseable: ${byTagLine[1]}` : "no byTag line in stats output";
      if (byTagLine) {
        try {
          byTag = JSON.parse(byTagLine[1]);
        } catch {
          /* keep the unparseable marker as the got value */
        }
      }
      check(
        "T4/R4: stats reports a parsed byTag count of 1 for the one row carrying that tag",
        byTag,
        { security: 1 },
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T5/R2,R5: `tag <id> add|remove` — idempotent, validated, and reflected by
  // `show`. The `tag` subcommand does not exist today, so every step here
  // goes through runCli (an "unknown command" refusal, not a thrown error).
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      runCli(
        ["file", "Tag cmd fixture", "--location", "apps/api/src/self-test.ts", "--severity", "low"],
        tmp,
      );
      const catPath = join(tmp, "bugs.jsonl");
      const readCat = () =>
        existsSync(catPath)
          ? readFileSync(catPath, "utf8")
              .split(/\r?\n/)
              .filter(Boolean)
              .map((l) => JSON.parse(l))
          : [];

      runCli(["tag", "B1", "add", "security"], tmp);
      runCli(["tag", "B1", "add", "security"], tmp); // repeat: must stay idempotent
      const shownWithTag = runCli(["show", "B1"], tmp);
      check(
        "T5/R2,R5: tag add is idempotent, and show prints the tag while it is present",
        {
          tagsAfterTwoAdds: readCat().find((r) => r.id === "B1")?.tags,
          // A tags LINE, not the bare word: `show` renders the title,
          // location and body too, so `includes("security")` could pass with
          // no tags rendering at all.
          showIncludesTag: /^tags:\s*\[[^\]]*"security"[^\]]*\]\s*$/m.test(shownWithTag.out),
        },
        { tagsAfterTwoAdds: ["security"], showIncludesTag: true },
      );

      const afterAdd = readCat().find((r) => r.id === "B1")?.tags;
      runCli(["tag", "B1", "remove", "security"], tmp);
      check(
        "T5/R2: tag add then remove drops the key",
        {
          afterAdd,
          afterRemove: "tags" in (readCat().find((r) => r.id === "B1") ?? {}),
        },
        { afterAdd: ["security"], afterRemove: false },
      );

      const unknownId = runCli(["tag", "B999", "add", "x"], tmp);
      const knownId = runCli(["tag", "B1", "add", "security"], tmp);
      check(
        "T5/R2: tag refuses an unknown id but accepts a filed one",
        {
          unknownCode: unknownId.code,
          namesId: unknownId.out.includes("B999"),
          notUnknownCommand: !/unknown command/i.test(unknownId.out),
          knownCode: knownId.code,
        },
        { unknownCode: 1, namesId: true, notUnknownCommand: true, knownCode: 0 },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // T6/R6: `sync` must preserve an existing `tags` field in front matter —
  // `frontFor`'s output set does not include `tags`, so the pass-through merge
  // (`{...rec.front, ...frontFor(bug, st)}`) must leave it exactly as read.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    try {
      process.env.BUGS_ROOT = tmp;
      cmds.file([
        "Sync tags fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      // The `tags` front matter is written HERE, by hand (the same way the T3
      // block hand-writes a ledger shard), NOT by `file --tag`: R6 is only
      // about sync's merge, so a broken `--tag` (R1) must not be able to
      // masquerade as a broken merge.
      const filed = readRecord("B1");
      writeRecord("B1", { ...filed.front, tags: ["security"] }, filed.body);
      cmds.sync(["--quiet"]);
      const rec = readRecord("B1");
      check(
        "T6/R6: sync preserves an existing tags field via the pass-through merge",
        rec?.front?.tags,
        ["security"],
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // Item 642: `close <B###> --sha <sha> --why "<>=20 chars>" [--batch F## --tier T#]` — the verb a
  // bug closed outside the ledger was missing. An uncampaigned bug (no ledger row) reads "state:
  // uncampaigned" forever when it is closed only by a History note; `close` writes the registry
  // state (already-fixed + the proof sha) so `show`/`stats`/`sync` tell the truth. The sha must be a
  // real commit reachable from origin/master (a fixture repo here), never a made-up string.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const repo = mkdtempSync(join(tmpdir(), "bugs-self-test-repo-"));
    try {
      const g = (c) => execSync(c, { cwd: repo, encoding: "utf8", env: scrubbedGitEnv() }).trim();
      g("git init -q");
      g('git config user.email "self-test@routeflow.local"');
      g('git config user.name "Self Test"');
      const commit = (name) => {
        writeFileSync(join(repo, name), name);
        g(`git add ${name}`);
        g(`git commit -q -m ${name}`);
        return g("git rev-parse HEAD");
      };
      const shaA = commit("a.txt");
      const shaA2 = commit("a2.txt");
      g(`git update-ref refs/remotes/origin/master ${shaA2}`);
      g("git checkout -q -b side");
      const shaU = commit("u.txt"); // on a side branch, NOT reachable from origin/master
      const cli = (argv, env) => runCli(argv, tmp, repo, env);
      cli(["file", "Close fixture A", "--location", "apps/api/src/x.ts", "--severity", "low"]);
      cli([
        "file",
        "Close fixture B",
        "--location",
        "apps/api/src/x.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ]);
      cli(["file", "Close fixture C", "--location", "apps/api/src/x.ts", "--severity", "low"]);
      const rowOf = (batch, id) => {
        const shard = join(tmp, "status", `${batch}.jsonl`);
        if (!existsSync(shard)) return null;
        return (
          readFileSync(shard, "utf8")
            .split(/\r?\n/)
            .filter(Boolean)
            .map((l) => JSON.parse(l))
            .find((r) => r.id === id) ?? null
        );
      };
      const why = "closed by the merged fix; verified on master";
      const closeArgs = (id, sha, extra = []) => [
        "close",
        id,
        "--sha",
        sha,
        "--why",
        why,
        ...extra,
      ];

      const noBatch = cli(closeArgs("B1", shaA));
      const unknownId = cli(closeArgs("B99", shaA));
      const badSha = cli(closeArgs("B2", "not-a-sha"));
      const missingSha = cli(closeArgs("B2", "abcdef1234"));
      const unreachable = cli(closeArgs("B2", shaU));
      check(
        "642: close refuses no-batch, unknown id, non-hex, nonexistent and unreachable shas",
        {
          noBatch: [noBatch.code, noBatch.out.includes("--batch")],
          unknownId: [unknownId.code, unknownId.out.includes("unknown id")],
          badSha: badSha.code,
          missingSha: [missingSha.code, missingSha.out.includes("not a commit")],
          unreachable: [unreachable.code, unreachable.out.includes("origin/master")],
          noRowYet: rowOf("F05", "B1"),
          bStillQueued: rowOf("F01", "B2")?.state,
        },
        {
          noBatch: [1, true],
          unknownId: [1, true],
          badSha: 1,
          missingSha: [1, true],
          unreachable: [1, true],
          noRowYet: null,
          bStillQueued: "queued",
        },
      );

      const closeA = cli(closeArgs("B1", shaA, ["--batch", "F05", "--tier", "T1"]));
      const closeB = cli(closeArgs("B2", shaA2.toUpperCase().slice(0, 12)));
      check(
        "642: close sets the registry state + full proof sha (uncampaigned and queued bugs)",
        {
          a: [closeA.code, rowOf("F05", "B1")?.state, rowOf("F05", "B1")?.sha],
          b: [closeB.code, rowOf("F01", "B2")?.state, rowOf("F01", "B2")?.sha],
          aShow: cli(["show", "B1"]).out.includes("state: already-fixed"),
          aEvidenceCitesSha: String(rowOf("F05", "B1")?.evidence).includes(shaA),
        },
        {
          a: [0, "already-fixed", shaA],
          b: [0, "already-fixed", shaA2],
          aShow: true,
          aEvidenceCitesSha: true,
        },
      );

      const replaySame = cli(closeArgs("B1", shaA));
      const replayOther = cli(closeArgs("B1", shaA2));
      check(
        "642: close is idempotent for the same sha and refuses a different one",
        {
          same: [replaySame.code, rowOf("F05", "B1")?.sha],
          other: [replayOther.code, rowOf("F05", "B1")?.sha],
        },
        { same: [0, shaA], other: [1, shaA] },
      );

      const partial = cli(closeArgs("B3", shaA, ["--batch", "F06", "--tier", "T1"]), {
        BUGS_TEST_CLOSE_FAIL_AFTER_MOVE: "1",
      });
      check(
        "642: a failure after the triage-move leaves no queued row behind (rolled back)",
        {
          code: partial.code,
          row: rowOf("F06", "B3"),
          show: cli(["show", "B3"]).out.includes("state: uncampaigned"),
        },
        { code: 1, row: null, show: true },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // B1615: `correct-close --id <B###> --sha <sha> --reason "<>=20 chars>"` — the audited way to
  // replace a wrong close sha. A second `close` is refused and `reopen` marks a regression, so a bug
  // closed against an unrelated commit had no honest correction. The row keeps already-fixed, takes
  // the new sha, and carries every correction (old sha, new sha, reason, who, when) in
  // `closeCorrections`; the record's History gains one event; `sync --check` still passes.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const repo = mkdtempSync(join(tmpdir(), "bugs-self-test-repo-"));
    try {
      const g = (c) => execSync(c, { cwd: repo, encoding: "utf8", env: scrubbedGitEnv() }).trim();
      g("git init -q");
      g('git config user.email "self-test@routeflow.local"');
      g('git config user.name "Self Test"');
      const commit = (name) => {
        writeFileSync(join(repo, name), name);
        g(`git add ${name}`);
        g(`git commit -q -m ${name}`);
        return g("git rev-parse HEAD");
      };
      const shaWrong = commit("wrong.txt");
      const shaRight = commit("right.txt");
      g(`git update-ref refs/remotes/origin/master ${shaRight}`);
      g("git checkout -q -b side");
      const shaSide = commit("side.txt"); // NOT reachable from origin/master
      const cli = (argv, env) => runCli(argv, tmp, repo, env);
      const fileArgs = (title) => [
        "file",
        title,
        "--location",
        "apps/api/src/x.ts",
        "--severity",
        "low",
        "--batch",
        "F01",
        "--tier",
        "T1",
      ];
      cli(fileArgs("Correct-close fixture closed")); // B1
      cli(fileArgs("Correct-close fixture open")); // B2
      cli(["close", "B1", "--sha", shaWrong, "--why", "closed against the wrong commit by triage"]);
      const rowOf = (id) =>
        readFileSync(join(tmp, "status", "F01.jsonl"), "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .find((r) => r.id === id) ?? null;
      const reason = "the real fix is the scanner widening, not the rate recompute";
      const cc = (id, sha, why = reason, env) =>
        cli(["correct-close", "--id", id, "--sha", sha, "--reason", why], env);

      const before = rowOf("B1");
      const shortReason = cc("B1", shaRight, "too short");
      const notClosed = cc("B2", shaRight);
      const unreachable = cc("B1", shaSide);
      const badSha = cc("B1", "not-a-sha");
      const unknownId = cc("B99", shaRight);
      const sameSha = cc("B1", shaWrong);
      check(
        "B1615: correct-close refuses a short reason, an open row, an unreachable/non-hex sha, an unknown id and the same sha, writing nothing",
        {
          shortReason: [shortReason.code, shortReason.out.includes("--reason")],
          notClosed: [notClosed.code, notClosed.out.includes("close")],
          unreachable: [unreachable.code, unreachable.out.includes("origin/master")],
          badSha: badSha.code,
          unknownId: unknownId.code,
          sameSha: [sameSha.code, sameSha.out.includes("already")],
          b1Unchanged: JSON.stringify(rowOf("B1")) === JSON.stringify(before),
          b2State: rowOf("B2")?.state,
        },
        {
          shortReason: [1, true],
          notClosed: [1, true],
          unreachable: [1, true],
          badSha: 1,
          unknownId: 1,
          sameSha: [1, true],
          b1Unchanged: true,
          b2State: "queued",
        },
      );

      const fixed = cc("B1", shaRight.slice(0, 12), reason, { RF_CLAIM_ID: "lane-test" });
      const after = rowOf("B1");
      const corr = after?.closeCorrections ?? [];
      const shown = cli(["show", "B1"]).out;
      check(
        "B1615: correct-close moves the sha, keeps already-fixed, and audits old sha, new sha, reason and who",
        {
          code: fixed.code,
          state: after?.state,
          sha: after?.sha,
          evidenceCitesNew: String(after?.evidence).includes(shaRight),
          corrections: corr.map((c) => [c.from, c.to, c.reason, c.by]),
          at: /^\d{4}-\d{2}-\d{2}T/.test(String(corr[0]?.at)),
          historyEvent:
            shown.includes("close-corrected") &&
            shown.includes(shaWrong) &&
            shown.includes(shaRight),
          stillClosed: shown.includes("state: already-fixed") && shown.includes("closed: yes"),
        },
        {
          code: 0,
          state: "already-fixed",
          sha: shaRight,
          evidenceCitesNew: true,
          corrections: [[shaWrong, shaRight, reason, "lane-test"]],
          at: true,
          historyEvent: true,
          stillClosed: true,
        },
      );

      const check1 = cli(["sync", "--check"]);
      const replay = cc("B1", shaRight);
      const closeReplay = cli([
        "close",
        "B1",
        "--sha",
        shaRight,
        "--why",
        "closing again at the corrected sha",
      ]);
      check(
        "B1615: sync --check accepts a corrected close; a replay at the new sha is refused and adds no entry; close at the new sha is a no-op",
        {
          syncCheck: check1.code,
          replay: [replay.code, rowOf("B1")?.closeCorrections?.length],
          closeReplay: [closeReplay.code, rowOf("B1")?.sha],
        },
        { syncCheck: 0, replay: [1, 1], closeReplay: [0, shaRight] },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
      rmSync(repo, { recursive: true, force: true });
    }
  }

  // T7/R7: `already-fixed <id> --pr --why` — a locked state transition, only
  // from queued/in-flight, gated by a >=20-char --why, and refused on replay.
  // The subcommand does not exist today, so every call goes through runCli.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      runCli(
        [
          "file",
          "already-fixed fixture",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ],
        tmp,
      );
      const readRow = () => {
        const shard = join(tmp, "status", "F01.jsonl");
        if (!existsSync(shard)) return null;
        const lines = readFileSync(shard, "utf8").split(/\r?\n/).filter(Boolean);
        const rows = lines.map((l) => JSON.parse(l));
        return rows.find((r) => r.id === "B1") ?? null;
      };

      const first = runCli(
        ["already-fixed", "B1", "--pr", "84", "--why", "fixed in PR #84 adopt-orphans guard"],
        tmp,
      );
      check(
        "T7/R7: already-fixed transitions a queued row, recording pr + evidence",
        {
          code: first.code,
          state: readRow()?.state,
          pr: readRow()?.pr,
          evidence: readRow()?.evidence,
        },
        {
          code: 0,
          state: "already-fixed",
          pr: 84,
          evidence: "fixed in PR #84 adopt-orphans guard",
        },
      );

      const replay = runCli(
        ["already-fixed", "B1", "--pr", "84", "--why", "fixed in PR #84 adopt-orphans guard"],
        tmp,
      );
      check(
        "T7/R7: already-fixed applies once then refuses a replay",
        {
          firstCode: first.code,
          replayCode: replay.code,
          stateAfterReplay: readRow()?.state,
          replayNotUnknownCommand: !/unknown command/i.test(replay.out),
        },
        {
          firstCode: 0,
          replayCode: 1,
          stateAfterReplay: "already-fixed",
          replayNotUnknownCommand: true,
        },
      );

      runCli(
        [
          "file",
          "already-fixed short-why fixture",
          "--location",
          "apps/api/src/self-test.ts",
          "--severity",
          "low",
          "--batch",
          "F01",
          "--tier",
          "T1",
        ],
        tmp,
      );
      const readB2Row = () => {
        const shard = join(tmp, "status", "F01.jsonl");
        const rows = readFileSync(shard, "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        return rows.find((r) => r.id === "B2");
      };
      const shortWhy = runCli(["already-fixed", "B2", "--pr", "85", "--why", "short"], tmp);
      // Read the row BEFORE the valid call runs — otherwise the long-why write
      // is what this assertion sees, and the rejection proves nothing.
      const stateAfterShort = readB2Row()?.state;
      const longWhy = runCli(
        ["already-fixed", "B2", "--pr", "85", "--why", "verified already fixed upstream in PR #85"],
        tmp,
      );
      check(
        "T7/R7: --why gate rejects <20 chars and accepts a valid one",
        {
          shortCode: shortWhy.code,
          stateAfterShort,
          namesWhy: /--why/.test(shortWhy.out),
          longCode: longWhy.code,
          stateAfterLong: readB2Row()?.state,
        },
        {
          shortCode: 1,
          stateAfterShort: "queued",
          namesWhy: true,
          longCode: 0,
          stateAfterLong: "already-fixed",
        },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B426: a row `prove`n by mistake (mis-tiered, wrong proof) had no lawful way to reach
  // `already-fixed` — the verb refuses anything but queued/in-flight and `reopen` forces
  // `regressed`. `--was-proven "<why the proof was wrong>"` is the one explicit opt-in; without
  // it the old refusal stays word for word, and no new state exists.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      const fileRow = (title) =>
        runCli(
          [
            "file",
            title,
            "--location",
            "apps/api/src/self-test.ts",
            "--severity",
            "low",
            "--batch",
            "F01",
            "--tier",
            "T1",
          ],
          tmp,
        );
      fileRow("B426 mis-proven fixture");
      fileRow("B426 queued fixture");
      runCli(["sync", "--quiet"], tmp); // baseline: the records mirror the ledger before we move one
      const rowOf = (id) =>
        readFileSync(join(tmp, "status", "F01.jsonl"), "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .find((r) => r.id === id);
      const why = "the proof asserted the wrong behaviour; fixed earlier in PR #91";
      const proved = runCli(
        ["prove", "B1", "--pr", "90", "--proof", "REG-B1 asserts the wrong thing"],
        tmp,
      );
      const plain = runCli(["already-fixed", "B1", "--pr", "91", "--why", why], tmp);
      check(
        "B426: already-fixed on a proven row without --was-proven keeps the old refusal verbatim",
        { proved: proved.code, code: plain.code, state: rowOf("B1")?.state },
        { proved: 0, code: 1, state: "proven" },
      );
      check(
        "B426: the refusal text is unchanged",
        plain.out.includes(
          'B1 is "proven" — already-fixed only applies to a queued or in-flight row (it is not a replacement for reopen)',
        ),
        true,
      );
      const shortWas = runCli(
        ["already-fixed", "B1", "--pr", "91", "--why", why, "--was-proven", "wrong"],
        tmp,
      );
      check(
        "B426: --was-proven needs a real reason (>=20 chars) and writes nothing when short",
        {
          code: shortWas.code,
          state: rowOf("B1")?.state,
          namesFlag: /--was-proven/.test(shortWas.out),
        },
        { code: 1, state: "proven", namesFlag: true },
      );
      const queuedWas = runCli(
        [
          "already-fixed",
          "B2",
          "--pr",
          "91",
          "--why",
          why,
          "--was-proven",
          "the proof was recorded against the wrong tier",
        ],
        tmp,
      );
      check(
        "B426: --was-proven on a row that was never proven is refused",
        { code: queuedWas.code, state: rowOf("B2")?.state },
        { code: 1, state: "queued" },
      );
      const lawful = runCli(
        [
          "already-fixed",
          "B1",
          "--pr",
          "91",
          "--why",
          why,
          "--was-proven",
          "the proof was recorded against the wrong tier",
        ],
        tmp,
      );
      const after = rowOf("B1");
      check(
        "B426: --was-proven moves a proven row to already-fixed, erasing the wrong proof",
        {
          code: lawful.code,
          state: after?.state,
          pr: after?.pr,
          proof: after?.proof ?? null,
          evidence: after?.evidence,
        },
        { code: 0, state: "already-fixed", pr: 91, proof: null, evidence: why },
      );
      const rec = readFileSync(join(tmp, "bugs", "B1.md"), "utf8");
      check(
        "B426: the history line records that the row was proven and why that was wrong",
        {
          event: rec.includes("**already-fixed**"),
          reason: rec.includes("the proof was recorded against the wrong tier"),
          front: rec.includes("state: already-fixed"),
        },
        { event: true, reason: true, front: true },
      );
      const mirror = runCli(["sync", "--check"], tmp);
      check(
        "B426: after the transition the record still mirrors the ledger",
        { code: mirror.code, mirrors: /\d+ record\(s\) mirror the ledger/.test(mirror.out) },
        { code: 0, mirrors: true },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B840: `note --section` used to REPLACE the section body, destroying an earlier analyst's text
  // (it caused a real loss). It now APPENDS under the existing body; a section still holding the
  // placeholder is replaced by the text; `--replace` is the explicit opt-in for the old behaviour.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    const prevRoot = process.env.BUGS_ROOT;
    process.env.BUGS_ROOT = tmp;
    try {
      cmds.file([
        "note append fixture",
        "--location",
        "apps/api/src/self-test.ts",
        "--severity",
        "low",
      ]);
      const section = (name) =>
        readRecord("B1").body.match(new RegExp(`## ${name}\\n\\n([\\s\\S]*?)(?=\\n## |$)`))?.[1] ??
        null;
      // A fresh record carries the placeholder in every section; seed Summary with one analysis.
      cmds.note(["B1", "OLD TEXT", "--section", "Summary"]);
      cmds.note(["B1", "SECOND TEXT", "--section", "Summary"]);
      check(
        "B840: note --section appends under the existing body (blank line between)",
        section("Summary"),
        "OLD TEXT\n\nSECOND TEXT\n",
      );
      cmds.note(["B1", "THIRD $& TEXT", "--section", "Summary"]);
      check(
        "B840: a second append keeps every earlier paragraph and $-patterns verbatim",
        section("Summary"),
        "OLD TEXT\n\nSECOND TEXT\n\nTHIRD $& TEXT\n",
      );
      cmds.note(["B1", "FIRST ANALYSIS", "--section", "Root cause"]);
      check(
        "B840: a section still holding the placeholder is replaced, not appended to",
        section("Root cause"),
        "FIRST ANALYSIS\n",
      );
      cmds.note(["B1", "ONLY THIS", "--section", "Summary", "--replace"]);
      check(
        "B840: --replace is the explicit opt-in for the old replace behaviour",
        section("Summary"),
        "ONLY THIS\n",
      );
      check(
        "B840: an unrelated section is left alone by every note",
        section("Root cause"),
        "FIRST ANALYSIS\n",
      );
      const strayReplace = runCli(["note", "B1", "x", "--replace"], tmp);
      check(
        "B840: --replace without --section is refused (nothing to replace)",
        {
          code: strayReplace.code,
          namesFlag: /--replace/.test(strayReplace.out),
          summary: section("Summary"),
        },
        { code: 1, namesFlag: true, summary: "ONLY THIS\n" },
      );
    } finally {
      if (prevRoot === undefined) delete process.env.BUGS_ROOT;
      else process.env.BUGS_ROOT = prevRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  // B1193: a row minted from a fixture error could only be noted, never withdrawn. `invalid <id>
  // --why` closes it in the existing evidence-only terminal state `refuted` (campaign-check and
  // plane-sync already understand it; no new state value), from queued/in-flight only.
  {
    const tmp = mkdtempSync(join(tmpdir(), "bugs-self-test-"));
    try {
      const fileRow = (title) =>
        runCli(
          [
            "file",
            title,
            "--location",
            "apps/api/src/self-test.ts",
            "--severity",
            "low",
            "--batch",
            "F01",
            "--tier",
            "T1",
          ],
          tmp,
        );
      fileRow("B1193 fixture error row");
      fileRow("B1193 second row");
      runCli(["sync", "--quiet"], tmp); // baseline: records mirror the ledger before we move one
      const rowOf = (id) =>
        readFileSync(join(tmp, "status", "F01.jsonl"), "utf8")
          .split(/\r?\n/)
          .filter(Boolean)
          .map((l) => JSON.parse(l))
          .find((r) => r.id === id);
      const why = "minted from a fixture error: the repro row never existed in the tenant";

      const shortWhy = runCli(["invalid", "B1", "--why", "typo"], tmp);
      check(
        "B1193: invalid needs a real --why (>=20 chars) and writes nothing when short",
        {
          code: shortWhy.code,
          state: rowOf("B1")?.state,
          namesWhy: /--why/.test(shortWhy.out),
          notUnknownCommand: !/unknown command/i.test(shortWhy.out),
        },
        { code: 1, state: "queued", namesWhy: true, notUnknownCommand: true },
      );

      const first = runCli(["invalid", "B1", "--why", why], tmp);
      const row = rowOf("B1");
      check(
        "B1193: invalid closes a queued row in the existing terminal state, keeping the reason",
        { code: first.code, state: row?.state, evidence: row?.evidence },
        { code: 0, state: "refuted", evidence: why },
      );
      const rec = readFileSync(join(tmp, "bugs", "B1.md"), "utf8");
      check(
        "B1193: the record front matter and History carry the withdrawal",
        {
          front: rec.includes("state: refuted"),
          history: rec.includes("**refuted**") && rec.includes(why),
        },
        { front: true, history: true },
      );
      const mirror = runCli(["sync", "--check"], tmp);
      check(
        "B1193: after invalid the records still mirror the ledger (sync --check)",
        { code: mirror.code, mirrors: /\d+ record\(s\) mirror the ledger/.test(mirror.out) },
        { code: 0, mirrors: true },
      );

      const replay = runCli(["invalid", "B1", "--why", why], tmp);
      check(
        "B1193: invalid on an already closed row is refused and changes nothing",
        { code: replay.code, state: rowOf("B1")?.state, namesState: /refuted/.test(replay.out) },
        { code: 1, state: "refuted", namesState: true },
      );
      runCli(
        ["already-fixed", "B2", "--pr", "92", "--why", "verified fixed upstream in PR #92 already"],
        tmp,
      );
      const afterFixed = runCli(["invalid", "B2", "--why", why], tmp);
      check(
        "B1193: invalid on an already-fixed row is refused too",
        { code: afterFixed.code, state: rowOf("B2")?.state },
        { code: 1, state: "already-fixed" },
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }

  console.log(failures ? `\nself-test: ${failures} FAILURE(S)` : "\nself-test: all checks passed");
  if (failures) process.exit(1);
};

// Re-batching is a first-class registry operation, not a hand edit. The analysis
// pass routinely concludes a bug is in the wrong batch (F11's synthesis said
// exactly that about B32), and doing it by hand means editing two shards, the
// record front matter and the catalogue — four places, each an opportunity to
// leave the ledger holding two rows for one id.
cmds.move = (args) => {
  const typed = (args[0] ?? "").toUpperCase();
  const why = flag(args, "why");
  if (!BUG_ID_RE.test(typed))
    fail('usage: move <B###> --to <F##> [--tier T1|T2|T3] [--why "<reason>"]');
  const id = resolveId(typed);
  const to = normBatch(flag(args, "to"));

  const from = findShardOf(id);
  if (!from) {
    // TRIAGE PATH (R10): this id has never had a ledger row anywhere — filed
    // without `--batch` (or, in principle, dropped from its last shard with no
    // replacement). Mirror `file --batch`'s own rule rather than default one:
    // a ledger tier is a ruling, not a default, so this refuses just as `file`
    // does when the id is otherwise real. An id absent from the catalogue
    // entirely is a different failure (there is nothing here to triage) and is
    // checked first so it can never be masked by the --tier message.
    const catalogue = readCatalogue();
    const bug = catalogue.find((r) => r.id === id);
    if (!bug) fail(`${id}: unknown id`);
    const tierArg = flag(args, "tier");
    if (!tierArg) fail(`${id} has no ledger row yet — --tier is required to create it`);
    const tier = tierArg.toUpperCase();
    if (!/^T[123]$/.test(tier)) fail("--tier must be one of T1|T2|T3");

    // Same lock order as `file`: catalogue outermost, with `upsertLedgerRow`
    // taking the shard lock internally — the static lock-order self-test
    // parses this file's own source for exactly that nesting.
    withCatalogueLock(() => {
      const row = {
        id,
        batch: to,
        tier,
        state: "queued",
        pr: null,
        proof: null,
        evidence: null,
      };
      // mustBeNew: `findShardOf` just confirmed this id has no row anywhere. A
      // row appearing between that check and this write means another process
      // triaged it first — refuse loudly rather than silently merge into it.
      const { row: landed } = upsertLedgerRow(to, row, { mustBeNew: true });
      if (landed?.batch !== to || landed?.tier !== tier || landed?.state !== "queued")
        fail(
          `ledger write for ${id} did not land as intended — re-read row is ${JSON.stringify(landed)}`,
        );

      // Snapshot BEFORE the catalogue write, same shape as `file`'s catch
      // (bugs.mjs:440-466): anything below that throws restores the catalogue
      // to this pre-write state rather than leave a dangling row with a
      // ledger entry and no matching catalogue/record.
      const before = readCatalogue();
      try {
        const rows = readCatalogue();
        const cat = rows.find((r) => r.id === id);
        if (cat) {
          cat.batch = to;
          writeCatalogue(rows);
        }

        const rec = readRecord(id);
        if (rec) {
          // Same key/text `expand` uses when it first bakes a ledger row's batch
          // into a freshly created record, so a triaged id's History reads no
          // differently than one that had a batch from the moment it was filed.
          const body = appendEvent(
            rec.body,
            `batch-${to}`,
            "batched",
            `assigned to ${to}${why ? ` — ${why}` : ""}`,
          );
          writeRecord(id, { ...rec.front, ...frontFor(bug, landed) }, body);
        }

        // Read back and assert (L-067): a write that silently failed to land
        // must not be reported as having succeeded.
        if (!readShard(to).rows.some((r) => r.id === id))
          fail(`${id} is missing from ${to}.jsonl after the triage-move`);
      } catch (e) {
        writeCatalogue(before);
        // The ledger row this call just ADDED (mustBeNew:true guarantees it
        // was an add, never an update) is not this catch's to leave behind —
        // left in place, it is an orphan with no catalogue row and no
        // record, and no gate or command can see it.
        dropLedgerRow(to, id);
        fail(
          `move: ${id} failed after the ledger write (${e.message}) — catalogue and ledger restored to their pre-write state`,
        );
      }

      console.log(`move: ${id} -> ${to} (first ledger row, tier ${tier})${why ? ` (${why})` : ""}`);
    });
    return;
  }
  if (from === to) fail(`${id} is already in ${to}`);

  // The catalogue lock is OUTERMOST, exactly like `file`'s — `move` is a
  // catalogue writer too (it patches the row's `batch` field) and used to
  // read-modify-write bugs.jsonl with no lock of its own at all, so a
  // concurrent `file` landing between this read and this write silently lost
  // its own catalogue row. BOTH shards are then held for the whole transfer —
  // the duplicate check, the additive write to `to` and the drop from `from`
  // are one atomic unit, or a concurrent writer can observe (or create) the
  // transient duplicate. Taken in sorted order by `withShardLocks`, so two
  // opposite moves cannot deadlock against EACH OTHER; ordering against the
  // catalogue lock is one-way (catalogue, then shard — same as `file`), so
  // there is no cycle to deadlock on there either.
  withCatalogueLock(() =>
    withShardLocks([from, to], () => {
      const row = readShard(from).rows.find((r) => r.id === id);
      if (!row) fail(`${id} vanished from ${from}.jsonl while this move waited for the lock`);
      if (row.state !== "queued")
        fail(
          `${id} is ${row.state}, not queued — moving a bug that already carries a proof would orphan it from its batch's evidence`,
        );

      // Every check runs BEFORE any write. `findShardOf` alone only reports the
      // FIRST shard holding an id (readdir order), so a genuine duplicate landed
      // in some OTHER shard hides behind `from` whenever `from` happens to sort
      // first — this must still catch it, or a refused move turns one duplicate
      // into two instead of leaving the authoritative row untouched.
      const holders = readdirSync(STATUS_DIR())
        .filter((n) => n.endsWith(".jsonl"))
        .map((n) => n.replace(/\.jsonl$/, ""))
        .filter((b) => readShard(b).rows.some((r) => r.id === id));
      if (holders.length !== 1 || holders[0] !== from)
        fail(
          `refusing to move ${id}: it has a row in ${holders.join(", ")}, not only ${from} — this is ` +
            `the duplicate campaign-check rejects; repair the shards by hand before moving`,
        );

      // Write the TARGET first, additive. A refusal past this point (a duplicate
      // that slipped in between the check above and here) must never have
      // touched the source — `upsertLedgerRow`'s cross-shard guard would
      // otherwise reject this legitimate in-flight duplicate (the row still
      // lives in `from` until the drop below), so it is told explicitly that
      // `id` is allowed to exist in `from` for the length of this one call.
      const { row: landed } = upsertLedgerRow(to, { ...row, batch: to }, { allowExistingIn: from });
      if (landed?.batch !== to)
        fail(
          `ledger write for ${id} did not land in ${to} as intended — re-read row is ${JSON.stringify(landed)}`,
        );

      // Only NOW drop it from the source — the target write already landed and
      // was verified, so anything going wrong past this point leaves a loud,
      // campaign-check-visible duplicate rather than a vanished authoritative row.
      const old = readShard(from);
      const kept = old.rows.filter((r) => r.id !== id);
      writeFileSync(
        shardPath(from),
        kept.map((r) => JSON.stringify(r)).join(old.eol) + (kept.length ? old.eol : ""),
      );
      if (readShard(from).rows.some((r) => r.id === id))
        fail(`${id} is still present in ${shardPath(from)} after the drop — inspect it by hand`);

      const rows = readCatalogue();
      const cat = rows.find((r) => r.id === id);
      if (cat) {
        cat.batch = to;
        writeCatalogue(rows);
      }

      const rec = readRecord(id);
      if (rec) {
        const body = appendEvent(
          rec.body,
          `move-${from}-${to}`,
          "re-batched",
          `${from} → ${to}${why ? ` — ${why}` : ""}`,
        );
        writeRecord(id, { ...rec.front, batch: to }, body);
      }

      console.log(`${id}: ${from} → ${to}${why ? ` (${why})` : ""}`);
      console.log(
        `  ${from} now holds ${kept.length} row(s); verify with: node scripts/campaign-check.mjs`,
      );
    }),
  );
};

// ── enrich: pull the register's DETAIL into every record ──────────────────
// `import` only ever read the register's summary TABLE — id, title, area,
// severity, status — so 207 of 211 records carried a one-line title and nothing
// else. The register's detail blocks hold what an agent actually needs (what the
// feature was meant to do, what it does instead, the gap, file:line evidence, a
// suggested fix and the verifier's note) AND, in 209 of 210 cases, the file
// paths that make a dependency graph computable at all. Leaving that in a
// gitignored HTML file was the same mistake the catalogue was built to fix.
//
// Writes ONLY the front-matter `files` list and a `## Reported evidence`
// section. The six analysis sections stay reserved for the analysis pass, so
// "analysed" keeps meaning "a model reasoned about this", not "we have prose".
const FILE_RX =
  /(?:apps|packages|scripts)\/[A-Za-z0-9_.\/()\[\]@-]*\.(?:tsx|jsx|mjs|cjs|prisma|ts|js)/g;

function registerDetail(html, id) {
  const i = html.indexOf(`<span class="bug-id">${id}</span>`);
  if (i < 0) return null;
  const j = html.indexOf('<span class="bug-id">', i + 10);
  const block = html.slice(i, j > 0 ? j : html.length);
  const pick = (rx) => {
    const m = rx.exec(block);
    return m ? stripTags(m[1]) : null;
  };
  return {
    meant: pick(/<dt>Meant to do<\/dt>\s*<dd>([\s\S]*?)<\/dd>/),
    actual: pick(/<dt>Actually does<\/dt>\s*<dd>([\s\S]*?)<\/dd>/),
    gap: pick(/<dt[^>]*>The gap<\/dt>\s*<dd>([\s\S]*?)<\/dd>/),
    evidence: pick(/<div class="evidence">([\s\S]*?)<\/div>/),
    suggested: pick(/<strong>Suggested fix:<\/strong>([\s\S]*?)<\/p>/),
    verifier: pick(/<strong>Verifier's note:<\/strong>([\s\S]*?)<\/p>/),
    provenance: pick(/<p class="verinote">([\s\S]*?)<\/p>/),
    files: [...new Set(block.match(FILE_RX) || [])].sort(),
  };
}

cmds.enrich = () => {
  if (!existsSync(REGISTER()))
    fail(
      `register not found at ${REGISTER()} (gitignored — this runs on the owner's machine only)`,
    );
  const html = readFileSync(REGISTER(), "utf8");
  let enriched = 0;
  let noDetail = 0;
  let files = 0;

  for (const bug of readCatalogue()) {
    const rec = readRecord(bug.id);
    if (!rec) continue;
    const d = registerDetail(html, bug.id);
    if (!d || (!d.actual && !d.evidence)) {
      noDetail++;
      continue;
    }

    const parts = [
      "_Imported verbatim from the bug register — this is the ORIGINAL report, not analysis._",
      "",
    ];
    if (d.meant) parts.push(`**Meant to do.** ${d.meant}`, "");
    if (d.actual) parts.push(`**Actually does.** ${d.actual}`, "");
    if (d.gap) parts.push(`**The gap.** ${d.gap}`, "");
    if (d.evidence) parts.push(`**Evidence.** ${d.evidence}`, "");
    if (d.suggested)
      parts.push(
        `**Suggested fix (register).** ${d.suggested}`,
        "",
        "> ⚠️ Treat this as a hypothesis, not a plan. On F11 the adversarial pass refuted the",
        "> suggested fix for every one of the four bugs while confirming every diagnosis.",
        "",
      );
    if (d.verifier) parts.push(`**Verifier's note.** ${d.verifier}`, "");
    if (d.provenance) parts.push(`_${d.provenance}_`, "");
    if (d.files.length)
      parts.push(
        `**Files implicated (${d.files.length}):**`,
        ...d.files.map((f) => `- \`${f}\``),
        "",
      );

    const contentCore = parts
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const before = rec.body;
    let body;
    if (before.includes("## Reported evidence")) {
      // Bounded by the next heading OF ANY KIND, not a specific one — an
      // anchor bound to "## History" specifically deleted every section in
      // between when a different heading came first (proved: it deleted the
      // analysed Summary out from under a record that had one).
      body = replaceSection(before, "Reported evidence", contentCore);
    } else if (before.includes("\n## History")) {
      body = before.replace(
        /(\n## History)/,
        (_m, h) => `\n## Reported evidence\n\n${contentCore}\n${h}`,
      );
    } else {
      // No History heading to anchor on at all — append rather than silently
      // no-op (both branches used to fall through unchanged here).
      body = `${before.replace(/\s*$/, "")}\n\n## Reported evidence\n\n${contentCore}\n`;
    }
    if (body === null || !body.includes(contentCore))
      fail(
        `enrich: "## Reported evidence" for ${bug.id} did not take effect — write path produced no change`,
      );

    writeRecord(bug.id, { ...rec.front, files: d.files.join(" ") || null }, body);
    enriched++;
    files += d.files.length;
  }
  console.log(
    `enriched ${enriched} record(s) with the register detail; ${files} file references captured.`,
  );
  if (noDetail) console.log(`  ${noDetail} record(s) had no detail block in the register.`);
};

// ── deps: the dependency graph, computed not maintained ───────────────────
// Two bugs conflict when they touch the same file: they must land in one batch
// or be serialised, never worked in parallel. That is set intersection over the
// `files` list enrich captured, so waves can be COMPUTED rather than argued
// about. Every hand-maintained index here has drifted (the board by three cards,
// the ledger by thirteen rows); a derived graph cannot.
//
// ⚠️ HUB FILES ARE THE WHOLE DIFFICULTY. A naive "shares a file ⇒ conflicts"
// rule reported that NO batch was ever parallel-safe, which is useless. The
// cause: six god-files dominate the repo — measured today, orders.service.ts is
// touched by 36 bugs, invoices.service.ts 30, routes.service.ts 29, schema.prisma 28.
// Two bugs in a 5,000-line service almost always touch different methods, so a
// hub overlap is a REVIEW signal, not a conflict. Only a shared NON-hub file is
// treated as hard. The threshold is data, not a constant, and `--hub-threshold`
// exposes it because the right cut-off is a judgement the repo may change.
const HUB_DEFAULT = 10;

const fileSet = (id) => {
  const raw = readRecord(id)?.front?.files;
  return new Set(raw ? raw.split(" ").filter(Boolean) : []);
};

function buildGraph(hubThreshold) {
  const state = readState();
  const bugs = [...state.keys()].filter((id) => existsSync(recordPath(id)));
  const files = new Map(bugs.map((id) => [id, fileSet(id)]));

  const freq = new Map();
  for (const set of files.values()) for (const f of set) freq.set(f, (freq.get(f) || 0) + 1);
  const hubs = new Set([...freq].filter(([, n]) => n >= hubThreshold).map(([f]) => f));

  const batchOf = new Map(bugs.map((id) => [id, state.get(id).batch]));
  const edges = new Map(bugs.map((id) => [id, new Map()]));
  for (let a = 0; a < bugs.length; a++)
    for (let b = a + 1; b < bugs.length; b++) {
      const shared = [...files.get(bugs[a])].filter((f) => files.get(bugs[b]).has(f));
      if (!shared.length) continue;
      const hard = shared.filter((f) => !hubs.has(f));
      const edge = { shared, hard };
      edges.get(bugs[a]).set(bugs[b], edge);
      edges.get(bugs[b]).set(bugs[a], edge);
    }
  return { bugs, files, batchOf, edges, state, hubs, freq };
}

cmds.deps = (args) => {
  const hubThresholdRaw = flag(args, "hub-threshold", HUB_DEFAULT);
  const hubThreshold = Number(hubThresholdRaw);
  // A bad or missing value used to become NaN, silently inverting the answer:
  // `n >= NaN` is always false, so the hub set went empty and every shared
  // file became a hard conflict instead.
  if (!Number.isFinite(hubThreshold) || hubThreshold < 1)
    fail(`--hub-threshold must be a positive integer (got "${hubThresholdRaw}")`);
  const g = buildGraph(hubThreshold);
  const bugFlag = flag(args, "bug");
  const one = bugFlag ? resolveId(bugFlag.toUpperCase()) : "";
  const openOnly = !args.includes("--all");
  // `=== "queued"` dropped the two states that matter most to a conflict
  // report: a REGRESSED row is open work, and an IN-FLIGHT row is being edited
  // right now. Claiming F11 used to delete the F11<->F12 pair from this output
  // at the exact moment someone needed to see it.
  const isOpen = (id) => CONFLICTING.has(g.state.get(id)?.state);

  if (one) {
    if (!g.edges.has(one)) fail(`${one} has no record or no ledger row`);
    console.log(`${one} — ${g.files.get(one).size} file(s), batch ${g.batchOf.get(one)}`);
    const conflicts = [...g.edges.get(one)].sort((x, y) => y[1].hard.length - x[1].hard.length);
    const hard = conflicts.filter(([, e]) => e.hard.length);
    if (!hard.length)
      console.log(
        "  no HARD conflict with any other bug — only god-file overlap, safe to fix alone.",
      );
    for (const [other, e] of hard)
      console.log(
        `    ${other.padEnd(5)} ${g.batchOf.get(other) === g.batchOf.get(one) ? "same batch" : "BATCH " + String(g.batchOf.get(other)).padEnd(4)} ` +
          `${e.hard.length} shared: ${e.hard.slice(0, 2).join(", ")}${e.hard.length > 2 ? " …" : ""}`,
      );
    const soft = conflicts.filter(([, e]) => !e.hard.length).length;
    if (soft) console.log(`  (+ ${soft} bug(s) sharing only god-files — review, not conflict)`);
    return;
  }

  console.log(
    `Hub files (touched by >= ${hubThreshold} bugs, treated as shared surface not conflict):`,
  );
  for (const f of [...g.hubs].sort((a, b) => g.freq.get(b) - g.freq.get(a)))
    console.log(`  ${String(g.freq.get(f)).padStart(3)}  ${f}`);

  const batches = new Map();
  for (const id of g.bugs) {
    if (openOnly && !isOpen(id)) continue;
    const b = g.batchOf.get(id);
    if (!batches.has(b)) batches.set(b, []);
    batches.get(b).push(id);
  }

  console.log(
    "\nBATCH COHESION — a bug sharing no NON-hub file with its batch-mates is an outlier\n",
  );
  const outliers = [];
  for (const b of [...batches.keys()].sort()) {
    const ids = batches.get(b);
    const inner = ids.filter((id) =>
      ids.some((o) => o !== id && (g.edges.get(id).get(o)?.hard.length ?? 0) > 0),
    );
    const out = ids.filter((id) => !inner.includes(id));
    outliers.push(...out.map((id) => ({ id, batch: b })));
    console.log(
      `${b.padEnd(4)} ${String(inner.length + "/" + ids.length).padStart(6)} cohesive` +
        (out.length ? `   outliers: ${out.join(", ")}` : ""),
    );
  }

  console.log(
    "\nCROSS-BATCH HARD CONFLICTS — these share a non-hub file and MUST NOT run in parallel\n",
  );
  const pairs = new Map();
  for (const id of g.bugs) {
    if (openOnly && !isOpen(id)) continue;
    for (const [other, e] of g.edges.get(id)) {
      if (openOnly && !isOpen(other)) continue;
      if (!e.hard.length) continue;
      const a = g.batchOf.get(id);
      const b = g.batchOf.get(other);
      if (a === b || !a || !b) continue;
      const key = [a, b].sort().join(" <-> ");
      if (!pairs.has(key)) pairs.set(key, new Set());
      e.hard.forEach((f) => pairs.get(key).add(f));
    }
  }
  const ranked = [...pairs].sort((x, y) => y[1].size - x[1].size);
  for (const [key, fs2] of ranked)
    console.log(
      `  ${key.padEnd(15)} ${String(fs2.size).padStart(2)}: ${[...fs2].slice(0, 2).join(", ")}${fs2.size > 2 ? " …" : ""}`,
    );
  if (!ranked.length) console.log("  none.");

  const conflicted = new Set(ranked.flatMap(([k]) => k.split(" <-> ")));
  const free = [...batches.keys()].filter((b) => !conflicted.has(b)).sort();
  console.log(
    `\nPARALLEL-SAFE BATCHES (no hard conflict with any other open batch):\n  ${free.length ? free.join(" ") : "none"}`,
  );
  if (outliers.length)
    console.log(
      `\nOUTLIERS worth re-batching:\n  ${outliers.map((o) => `${o.id}(${o.batch})`).join(" ")}`,
    );
};

// ── render: the one-page view, DERIVED ────────────────────────────────────
// The register HTML used to be the source of truth, which is why it could only
// be republished by the owner and why no agent could write a bug. Now it is a
// projection of the records, regenerated on demand — so it can never drift, and
// losing it costs one command.
//
// ⚠️ Writes to routeflow-bug-registry.html, NOT the original
// routeflow-bug-register.html. `enrich` still parses the original's markup as
// the historical import source; overwriting it would destroy that and break
// re-import. Both live in gitignored local-assets/.
// Overridable via BUGS_RENDER_OUT so the self-test can exercise the real
// cmds.render without clobbering the real 211-bug dashboard with a 1-bug
// fixture render.
const RENDER_OUT = () =>
  process.env.BUGS_RENDER_OUT || "local-assets/docs/routeflow-bug-registry.html";

const esc = (s) =>
  String(s ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

// Minimal markdown → HTML for the record bodies. Deliberately small: the records
// only ever use headings, bold, code, list items and blockquotes.
function mdToHtml(md) {
  const out = [];
  let inList = false;
  for (const raw of md.split("\n")) {
    const line = raw.replace(/\s+$/, "");
    if (/^## /.test(line)) {
      if (inList) (out.push("</ul>"), (inList = false));
      out.push(`<h4>${esc(line.slice(3))}</h4>`);
      continue;
    }
    if (/^# /.test(line)) continue; // the record's own title; the card already shows it
    if (/^- /.test(line)) {
      if (!inList) (out.push("<ul>"), (inList = true));
      out.push(`<li>${inline(line.slice(2))}</li>`);
      continue;
    }
    if (inList) (out.push("</ul>"), (inList = false));
    if (/^> /.test(line)) out.push(`<blockquote>${inline(line.slice(2))}</blockquote>`);
    else if (line.trim()) out.push(`<p>${inline(line)}</p>`);
  }
  if (inList) out.push("</ul>");
  return out.join("\n");
}

// Code spans are pulled out to placeholders BEFORE the emphasis rule runs, and
// restored last -- the emphasis regex used to run over the whole string AFTER
// code-span replacement, so it fired INSIDE <code> too: records are full of
// snake_case DB columns/paths, and a code span like order_items_tenant_id
// rendered with the middle word wrapped in <em> inside the code tag. The
// marker below is plain ASCII on purpose -- an escape-sequence-based marker
// silently became a real non-printable byte the last time this was written,
// which is exactly the failure this comment now warns against.
const CODE_MARK = "ZZZBUGSCODESPANZZZ";
const inline = (s) => {
  const codeSpans = [];
  const withPlaceholders = esc(s).replace(/`([^`]+)`/g, (_m, code) => {
    codeSpans.push(code);
    return CODE_MARK + (codeSpans.length - 1) + CODE_MARK;
  });
  const codeMarkRx = new RegExp(CODE_MARK + "(\\d+)" + CODE_MARK, "g");
  return withPlaceholders
    .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
    .replace(/&lt;!--.*?--&gt;/g, "")
    .replace(/_([^_]{2,}?)_/g, "<em>$1</em>")
    .replace(codeMarkRx, (_m, i) => `<code>${codeSpans[Number(i)]}</code>`);
};

cmds.render = (args) => {
  const state = readState();
  const rows = readCatalogue()
    .map((b) => ({ b, rec: readRecord(b.id), st: state.get(b.id) }))
    .filter((r) => r.rec);
  if (!rows.length) fail("no records to render — run `expand` first");

  const sev = (r) => r.rec.front.severity ?? "none";
  rows.sort(
    (x, y) =>
      (SEVERITY_RANK[sev(x)] ?? 4) - (SEVERITY_RANK[sev(y)] ?? 4) ||
      Number(x.b.id.slice(1)) - Number(y.b.id.slice(1)),
  );

  const stateOf = (r) => r.st?.state ?? "unbatched";
  const isDone = (r) => ["done", "already-fixed", "refuted"].includes(stateOf(r));
  const counts = rows.reduce((a, r) => ((a[sev(r)] = (a[sev(r)] || 0) + 1), a), {});
  const open = rows.filter((r) => !isDone(r)).length;
  const analysed = rows.filter((r) => !r.rec.body.includes(UNANALYSED)).length;

  const summary = rows
    .map(
      (
        r,
      ) => `<tr class="r" data-s="${esc(sev(r))}" data-state="${isDone(r) ? "done" : "open"}" data-b="${esc(r.st?.batch ?? "")}">
<td><a href="#${esc(r.b.id.toLowerCase())}">${esc(r.b.id)}</a></td>
<td>${esc(r.rec.front.title)}</td>
<td class="dim">${esc(r.rec.front.location ?? "")}</td>
<td>${esc(r.st?.batch ?? "—")}</td>
<td><span class="chip ${esc(sev(r))}">${esc(sev(r))}</span></td>
<td><span class="chip ${isDone(r) ? "done" : "open"}">${esc(stateOf(r))}</span></td></tr>`,
    )
    .join("\n");

  const details = rows
    .map(
      (
        r,
      ) => `<article class="bug" id="${esc(r.b.id.toLowerCase())}" data-s="${esc(sev(r))}" data-state="${isDone(r) ? "done" : "open"}">
<h3><span class="bid">${esc(r.b.id)}</span> ${esc(r.rec.front.title)}
<span class="chips"><span class="chip ${esc(sev(r))}">${esc(sev(r))}</span><span class="chip ${isDone(r) ? "done" : "open"}">${esc(stateOf(r))}</span>${r.rec.front.sensitive === "true" ? '<span class="chip carve">carve-out</span>' : ""}</span></h3>
<p class="area">${esc(r.rec.front.location ?? "")} · batch ${esc(r.st?.batch ?? "—")} · tier ${esc(r.st?.tier ?? "—")}${r.st?.pr ? ` · PR #${r.st.pr}` : ""}</p>
${mdToHtml(r.rec.body)}
</article>`,
    )
    .join("\n");

  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>RouteFlow bug registry</title>
<style>
:root{color-scheme:light dark;--bg:#fbfbfd;--fg:#14161a;--dim:#5d6470;--line:#e3e6ec;--card:#fff;--accent:#2b5cd9}
@media(prefers-color-scheme:dark){:root{--bg:#0f1115;--fg:#e6e8ec;--dim:#98a0ae;--line:#242832;--card:#161922;--accent:#7aa2f7}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:14px/1.55 ui-sans-serif,system-ui,-apple-system,Segoe UI,sans-serif}
.wrap{max-width:1180px;margin:0 auto;padding:32px 20px 80px}
h1{font-size:22px;margin:0 0 4px}.sub{color:var(--dim);margin:0 0 20px}
.stats{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:20px}
.stat{background:var(--card);border:1px solid var(--line);border-radius:8px;padding:8px 12px}
.stat b{font-size:17px}.stat span{color:var(--dim);font-size:12px;display:block}
.controls{display:flex;flex-wrap:wrap;gap:8px;margin-bottom:14px;position:sticky;top:0;background:var(--bg);padding:10px 0;z-index:5;border-bottom:1px solid var(--line)}
input,select{background:var(--card);color:var(--fg);border:1px solid var(--line);border-radius:7px;padding:7px 10px;font:inherit}
input{flex:1;min-width:220px}
table{width:100%;border-collapse:collapse;margin-bottom:36px}
th,td{text-align:left;padding:7px 9px;border-bottom:1px solid var(--line);vertical-align:top}
th{color:var(--dim);font-weight:600;font-size:12px;text-transform:uppercase;letter-spacing:.04em}
td a{color:var(--accent);text-decoration:none;font-weight:600}
.dim{color:var(--dim)}
.chip{display:inline-block;padding:1px 8px;border-radius:99px;font-size:11px;font-weight:600;border:1px solid var(--line)}
.chip.critical{background:#f8d7da;color:#842029}.chip.high{background:#ffe0c2;color:#8a4b08}
.chip.medium{background:#fff3cd;color:#7a5d00}.chip.low{background:#e2e3e5;color:#41464b}
.chip.done{background:#d1e7dd;color:#0f5132}.chip.open{background:#e7eaf0;color:#3b4252}
.chip.carve{background:#e0d4f7;color:#4b2d80}
@media(prefers-color-scheme:dark){.chip{border-color:transparent;filter:saturate(.8) brightness(.92)}}
.bug{background:var(--card);border:1px solid var(--line);border-radius:11px;padding:16px 20px;margin-bottom:14px}
.bug h3{margin:0 0 3px;font-size:15px;display:flex;gap:9px;align-items:baseline;flex-wrap:wrap}
.bid{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;color:var(--accent)}
.chips{display:inline-flex;gap:5px}.area{color:var(--dim);margin:0 0 12px;font-size:12.5px}
.bug h4{margin:16px 0 5px;font-size:12px;text-transform:uppercase;letter-spacing:.05em;color:var(--dim)}
.bug p{margin:0 0 8px}.bug ul{margin:0 0 10px;padding-left:20px}
blockquote{margin:8px 0;padding:7px 12px;border-left:3px solid var(--accent);background:color-mix(in srgb,var(--accent) 7%,transparent);border-radius:0 6px 6px 0}
code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12.5px;background:color-mix(in srgb,var(--fg) 8%,transparent);padding:1px 5px;border-radius:4px;word-break:break-word}
.hide{display:none!important}
</style></head><body><div class="wrap">
<h1>RouteFlow bug registry</h1>
<p class="sub">Generated from <code>${esc(shownRoot())}/bugs/</code> — a derived view. Edit the records, not this file.</p>
<div class="stats">
<div class="stat"><b>${rows.length}</b><span>bugs</span></div>
<div class="stat"><b>${open}</b><span>open</span></div>
<div class="stat"><b>${rows.length - open}</b><span>closed</span></div>
<div class="stat"><b>${analysed}</b><span>analysed</span></div>
${["critical", "high", "medium", "low"].map((s) => `<div class="stat"><b>${counts[s] ?? 0}</b><span>${s}</span></div>`).join("")}
</div>
<div class="controls">
<input id="q" placeholder="Search id, title, location, evidence…" autocomplete="off">
<select id="sev"><option value="">all severities</option>${["critical", "high", "medium", "low"].map((s) => `<option>${s}</option>`).join("")}</select>
<select id="st"><option value="">all states</option><option value="open">open</option><option value="done">closed</option></select>
</div>
<table><thead><tr><th>ID</th><th>Title</th><th>Location</th><th>Batch</th><th>Severity</th><th>State</th></tr></thead>
<tbody id="tb">${summary}</tbody></table>
<h2 style="font-size:17px;margin:0 0 12px">Details</h2>
${details}
</div>
<script>
const q=document.getElementById('q'),sv=document.getElementById('sev'),st=document.getElementById('st');
const rows=[...document.querySelectorAll('tr.r')],bugs=[...document.querySelectorAll('article.bug')];
function apply(){
  const t=q.value.toLowerCase(),s=sv.value,x=st.value;
  for(const r of rows){
    const ok=(!s||r.dataset.s===s)&&(!x||r.dataset.state===x)&&(!t||r.textContent.toLowerCase().includes(t));
    r.classList.toggle('hide',!ok);
  }
  for(const b of bugs){
    const ok=(!s||b.dataset.s===s)&&(!x||b.dataset.state===x)&&(!t||b.textContent.toLowerCase().includes(t));
    b.classList.toggle('hide',!ok);
  }
}
[q,sv,st].forEach(e=>e.addEventListener('input',apply));
</script></body></html>`;

  mkdirSync("local-assets/docs", { recursive: true });
  writeFileSync(RENDER_OUT(), html);
  console.log(
    `rendered ${rows.length} bug(s) -> ${RENDER_OUT()} (${(html.length / 1024).toFixed(0)} KB)`,
  );
  console.log(`  ${open} open · ${rows.length - open} closed · ${analysed} analysed`);
  if (args.includes("--open")) console.log(`  open it: start ${RENDER_OUT()}`);
};

const [, , cmd, ...rest] = process.argv;
if (!cmd || !cmds[cmd])
  fail(`unknown command '${cmd ?? ""}' — try: ${Object.keys(cmds).join(", ")}`);
// Fail closed: a missing register is never "0 rows". `self-test` builds its own fixtures.
if (cmd !== "self-test") {
  try {
    // The creators (file, import) may start from an EMPTY existing directory (a fixture); every
    // other command needs the register itself (bugs.jsonl), so an empty dir is never "0 rows".
    if (cmd === "file" || cmd === "import") {
      const dir = registryRoot({ allowMissing: true });
      if (!existsSync(dir)) throw new Error(registryMissingMessage(dir));
    } else registryRoot();
  } catch (e) {
    console.error(`bugs: ${e.message}`);
    process.exit(2);
  }
  sweepStrayTemps();
}
// An exception `fail()` did not anticipate (an IO error, a malformed shard a
// command forgot to guard) used to surface as a raw Node stack trace — this
// is a CLI a hook shells out to, and that reads as a crash rather than the
// one-line `bugs:` refusal every other failure prints. Set BUGS_DEBUG=1 to
// see the real stack while debugging.
try {
  cmds[cmd](rest);
} catch (e) {
  if (process.env.BUGS_DEBUG === "1") throw e;
  fail(`unexpected failure in ${cmd} — ${e.message}`);
}
