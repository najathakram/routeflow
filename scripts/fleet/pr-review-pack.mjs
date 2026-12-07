#!/usr/bin/env node
/**
 * Review pack for one PR (fleet tooling). A thin wrapper over the dev-pipeline review-pack engine: it reads the PR's head
 * sha, base and files from `gh pr view`, picks the diff range, calls review-pack's main(), and appends the verbatim-move
 * check when a delta read moved functions between files.
 *
 *   node scripts/fleet/pr-review-pack.mjs <PR> [--since <sha>] [--plan <md> --section <heading>] [--out <path>]
 *
 * Full read: diff is origin/<base>...<head>. Delta read (--since): diff is <since>..<head> over the files changed in it.
 * Default out: local-assets/review-packs/<PR>-<sha8>.md. Exit 0 ok, 2 usage, 3 gh/git/pack failure.
 * gh, git, readSource and reviewPack are injectable (main's second argument) so tests never touch the network.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { ghRun, loadConfig } from "./lib.mjs";
import { listFiles, prPaths } from "./read-rule.mjs";
import {
  main as reviewPackMain,
  sliceH2Section,
} from "../../.claude/skills/dev-pipeline/scripts/review-pack.mjs";

const SOURCE_RE = /\.(?:ts|tsx|mjs|js|cjs)$/;

export function defaultOut(cwd, pr, sha) {
  return path.join(cwd, "local-assets", "review-packs", `${pr}-${sha.slice(0, 8)}.md`);
}

/** Functions that left one file and arrived in another between since and head, each checked for a verbatim move. */
export function detectMoves({ files, since, head, readSource, checkMove, functionBodies }) {
  const read = (spec) => {
    try {
      return readSource(spec) ?? "";
    } catch {
      return "";
    }
  };
  const info = files
    .filter((f) => SOURCE_RE.test(f))
    .map((f) => {
      const oldText = read(`${since}:${f}`);
      const newText = read(`${head}:${f}`);
      const o = new Set(functionBodies(f, oldText).keys());
      const n = new Set(functionBodies(f, newText).keys());
      return {
        f,
        oldText,
        newText,
        before: [...o],
        added: [...n].filter((x) => !o.has(x)),
      };
    });
  const moves = [];
  for (const a of info) {
    for (const b of info) {
      if (a === b) continue;
      // a name A had at <since> and B gained: A may keep a same-name delegate (class method -> module function)
      const names = a.before.filter((x) => b.added.includes(x));
      if (!names.length) continue;
      const result = checkMove({
        oldText: a.oldText,
        newText: b.newText,
        oldName: a.f,
        newName: b.f,
        methods: names,
      });
      moves.push({ from: a.f, to: b.f, names, result });
    }
  }
  return moves;
}

function renderMoves(moves) {
  const lines = ["", "## Verbatim move check", ""];
  for (const m of moves) {
    lines.push(`${m.from} -> ${m.to}: ${m.result.ok ? "verbatim" : "DIFFERS"}`);
    for (const r of m.result.rows ?? []) {
      lines.push(`- ${r.name}: ${r.why}${r.diff ? ` (${JSON.stringify(r.diff)})` : ""}`);
    }
  }
  return lines.join("\n") + "\n";
}

function parseArgs(argv) {
  const o = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--since") {
      o.since = argv[++i];
      if (!/^[0-9a-f]{7,40}$/i.test(o.since ?? ""))
        throw new Error("--since needs a commit sha (7-40 hex)");
    } else if (a === "--plan") o.plan = argv[++i];
    else if (a === "--section") o.section = argv[++i];
    else if (a === "--out") o.out = argv[++i];
    else if (a.startsWith("--")) throw new Error(`unknown flag ${a}`);
    else if (o.pr === undefined) o.pr = a;
    else throw new Error(`unexpected argument ${a}`);
  }
  if (!/^\d+$/.test(o.pr ?? "")) throw new Error("a numeric <PR> is required");
  if (o.section && !o.plan) throw new Error("--section needs --plan");
  return o;
}

const realGit = (args) => execFileSync("git", args, { encoding: "utf8", maxBuffer: 64 << 20 });

export async function main(argv, deps = {}) {
  const cwd = deps.cwd ?? process.cwd();
  const gh = deps.gh ?? ghRun;
  const repo = deps.repo ?? loadConfig().repo;
  const git = deps.git ?? realGit;
  let moveCheck = null; // verbatim-move-check pulls in typescript: load it only when a delta read needs it
  const loadMoveCheck = async () => (moveCheck ??= await import("../verbatim-move-check.mjs"));
  const readSource = deps.readSource ?? ((s) => moveCheck.readSource(s, { cwd }));
  const reviewPack = deps.reviewPack ?? reviewPackMain;
  let o;
  try {
    o = parseArgs(argv);
  } catch (e) {
    return { code: 2, stdout: [], stderr: [`usage error: ${e.message}`] };
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pr-review-pack-"));
  try {
    const pr = JSON.parse(gh(["pr", "view", o.pr, "--json", "headRefOid,baseRefName,title,body"]));
    const head = pr.headRefOid;
    try {
      git(["cat-file", "-e", `${head}^{commit}`]);
    } catch {
      git(["fetch", "origin", `pull/${o.pr}/head`]);
    }
    let files = prPaths(listFiles(gh, repo, o.pr)); // paginated: old and new path of every rename
    let base = `origin/${pr.baseRefName}...${head}`;
    if (o.since) {
      try {
        git(["cat-file", "-e", `${o.since}^{commit}`]);
      } catch {
        return { code: 3, stdout: [], stderr: [`--since ${o.since} is not a commit here`] };
      }
      base = `${o.since}..${head}`;
      files = git(["diff", "--name-only", "--no-renames", base]).split(/\r?\n/).filter(Boolean);
      if (!files.length) return { code: 0, stdout: [`no change since ${o.since}`], stderr: [] };
    } else {
      git(["fetch", "origin", pr.baseRefName]); // the merge-base must be the PR's own base, not a stale one
      if (!files.length) return { code: 3, stdout: [], stderr: ["the PR lists no files"] };
    }
    const out = o.out ? path.resolve(cwd, o.out) : defaultOut(cwd, o.pr, head);
    let planText;
    if (o.plan) {
      const md = fs.readFileSync(path.resolve(cwd, o.plan), "utf8");
      const sec = o.section ? sliceH2Section(md, o.section) : null;
      if (o.section && sec === null) {
        return { code: 3, stdout: [], stderr: [`no "## ${o.section}" section in ${o.plan}`] };
      }
      planText = sec ? `## Preamble\n\n${sec}\n` : md;
    } else {
      planText = `## Preamble\n\n${pr.title}\n\n${pr.body ?? ""}\n`;
    }
    const planPath = path.join(tmp, `pr-${o.pr}.md`);
    fs.writeFileSync(planPath, planText);
    const res = reviewPack([
      "--plan",
      planPath,
      "--files",
      files.join(","),
      "--base",
      base,
      "--out",
      out,
      "--cwd",
      cwd,
    ]);
    if (res.code !== 0) return res;
    if (o.since) {
      const mc = deps.moveCheck ?? (await loadMoveCheck());
      const moves = detectMoves({
        files,
        since: o.since,
        head,
        readSource,
        checkMove: mc.checkMove,
        functionBodies: mc.functionBodies,
      });
      if (moves.length) fs.appendFileSync(out, renderMoves(moves));
    }
    return { code: 0, stdout: [out, ...res.stdout], stderr: res.stderr };
  } catch (e) {
    return { code: 3, stdout: [], stderr: [`error: ${e.message}`] };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const r = await main(process.argv.slice(2));
  for (const l of r.stdout) console.log(l);
  for (const l of r.stderr) console.error(l);
  process.exitCode = r.code;
}
