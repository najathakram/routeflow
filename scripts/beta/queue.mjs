// The label queue. The count rule (v) is NEVER re-implemented here: it comes from scripts/fleet/gate-delta.jq.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { UI_GLOBS, BETA_HOSTS, BETA_MIN_V, CLAIM_TTL_MIN, LABELS, REPO } from "./config.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));

function globToRe(g) {
  const re = g
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*\//g, "\u0001")
    .replace(/\*\*/g, "\u0002")
    .replace(/\*/g, "[^/]*")
    .replace(/\u0001/g, "(?:.*/)?")
    .replace(/\u0002/g, ".*");
  return new RegExp(`^${re}$`);
}
const UI_RES = UI_GLOBS.map(globToRe);
export const touchesUi = (files) => files.some((f) => UI_RES.some((r) => r.test(f)));
export const carryDecision = (filesSinceLastBeta) =>
  touchesUi(filesSinceLastBeta) ? "rerun" : "carry";
export const shouldMark = ({ v, ciGreen, files, betaAtHead = false }) =>
  !betaAtHead && v >= BETA_MIN_V && ciGreen && touchesUi(files);

/** MF1: any BETA line (PASS or FAIL) at this exact head means it was already run; never queue it again. */
export const hasBetaAtHead = (comments, n, head) =>
  comments.some((c) => (c.body ?? "").startsWith(`BETA · #${n} at ${head}`));

/**
 * MF2: carry only when the diff since the last BETA is readable. The host checkout has neither commit, so fetch the PR head
 * and the old sha first; anything that cannot be fetched or diffed re-runs instead of throwing (a throw held the claim).
 * deps: { fetch(ref) -> bool, diff(old, head) -> string[] }.
 */
export function carryOrRerun({ n, old, head }, deps) {
  try {
    if (!deps.fetch(`pull/${n}/head`) || !deps.fetch(old)) return "rerun";
    return carryDecision(deps.diff(old, head));
  } catch {
    return "rerun";
  }
}

/** MF3: the claim/queue time is the newest `labeled` event for one of these labels, never the PR's updatedAt. */
export function labelTimeOf(events, names) {
  const hits = events.filter((e) => e.event === "labeled" && names.includes(e.label?.name));
  return (
    hits
      .map((e) => e.created_at)
      .sort()
      .at(-1) ?? null
  );
}

const minutes = (iso, now) => (now - Date.parse(iso)) / 60000;
const runningLabel = (labels) => labels.find((l) => l.startsWith(LABELS.running));

/** prs: [{number, labelAt, labels}]. Oldest queued first; held PRs are skipped; a stale claim counts as queued. */
export function pickNext(host, prs, now = Date.now()) {
  const policy = BETA_HOSTS[host];
  if (!policy || policy.role === "refused") throw new Error(`host ${host} may not run betas`);
  const eligible = prs.filter((p) => {
    const held = runningLabel(p.labels);
    const queued = p.labels.includes(LABELS.queued);
    if (held && minutes(p.labelAt, now) <= CLAIM_TTL_MIN) return false;
    if (!held && !queued) return false;
    return !(policy.minAgeMin && minutes(p.labelAt, now) < policy.minAgeMin);
  });
  eligible.sort((a, b) => Date.parse(a.labelAt) - Date.parse(b.labelAt));
  return eligible[0] ?? null;
}
/** After swapping the label and re-reading: we won only when ours is the one running label. */
export const claimWon = (labels, host) => {
  const running = labels.filter((l) => l.startsWith(LABELS.running));
  return running.length === 1 && running[0] === `${LABELS.running}${host}`;
};

const gh = (args, input) => spawnSync("gh", args, { encoding: "utf8", input });
const ghJson = (args) => {
  const r = gh(args);
  if (r.status !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};

export function gateState(n) {
  const jq = readFileSync(path.join(HERE, "..", "fleet", "gate-delta.jq"), "utf8");
  const r = gh([
    "pr",
    "view",
    String(n),
    "-R",
    REPO,
    "--json",
    "number,headRefOid,statusCheckRollup,comments",
    "--jq",
    jq,
  ]);
  if (r.status !== 0) throw new Error(r.stderr);
  const line = r.stdout.trim();
  const head = line.split(" ")[1];
  const full = ghJson(["pr", "view", String(n), "-R", REPO, "--json", "headRefOid,comments"]);
  return {
    line,
    v: Number(/ v=(\d+)/.exec(line)?.[1] ?? 0),
    ciGreen: / open= red=0 /.test(line),
    betaAtHead: hasBetaAtHead(full.comments, n, full.headRefOid || head),
  };
}
const filesOf = (n) =>
  ghJson(["pr", "view", String(n), "-R", REPO, "--json", "files"]).files.map((f) => f.path);

function ensureLabels() {
  for (const name of [
    LABELS.queued,
    LABELS.missing,
    `${LABELS.running}mac-mini`,
    `${LABELS.running}r2-a`,
  ])
    gh(["label", "create", name, "-R", REPO, "--force", "--color", "ededed"]);
}

function main(argv) {
  const [cmd, ...rest] = argv;
  const opt = (k) => rest[rest.indexOf(k) + 1];
  if (cmd === "ensure-labels") return ensureLabels();
  if (cmd === "next") {
    const host = opt("--host");
    const policy = BETA_HOSTS[host];
    if (!policy || policy.role === "refused") {
      console.error(`queue: host ${host} may not run betas`);
      process.exit(2);
    }
    const prs = ghJson([
      "pr",
      "list",
      "-R",
      REPO,
      "--state",
      "open",
      "--json",
      "number,labels",
      "--limit",
      "100",
    ])
      .map((p) => {
        const labels = p.labels.map((l) => l.name);
        const events = ghJson([
          "api",
          `repos/${REPO}/issues/${p.number}/events`,
          "--paginate",
          "--slurp",
        ]).flat();
        const names = labels.filter((l) => l === LABELS.queued || l.startsWith(LABELS.running));
        return {
          number: p.number,
          labels,
          labelAt: labelTimeOf(events, names) ?? new Date(0).toISOString(),
        };
      })
      .filter((p) => p.labels.some((l) => l === LABELS.queued || l.startsWith(LABELS.running)));
    const pick = pickNext(host, prs);
    if (!pick) return;
    gh([
      "pr",
      "edit",
      String(pick.number),
      "-R",
      REPO,
      "--remove-label",
      pick.labels.filter((l) => l.startsWith(LABELS.running)).join(",") || LABELS.queued,
      "--add-label",
      `${LABELS.running}${host}`,
    ]);
    const now = ghJson([
      "pr",
      "view",
      String(pick.number),
      "-R",
      REPO,
      "--json",
      "labels",
    ]).labels.map((l) => l.name);
    if (!claimWon(now, host)) return; // another host won: back off
    console.log(String(pick.number));
    return;
  }
  if (cmd === "mark") {
    for (const p of ghJson([
      "pr",
      "list",
      "-R",
      REPO,
      "--state",
      "open",
      "--json",
      "number,labels",
      "--limit",
      "100",
    ])) {
      if (p.labels.some((l) => l.name === LABELS.queued || l.name.startsWith(LABELS.running)))
        continue;
      const g = gateState(p.number);
      if (shouldMark({ ...g, files: filesOf(p.number) }))
        gh(["pr", "edit", String(p.number), "-R", REPO, "--add-label", LABELS.queued]);
    }
    return;
  }
  console.error("usage: queue.mjs ensure-labels | next --host <h> | mark");
  process.exit(2);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  main(process.argv.slice(2));
