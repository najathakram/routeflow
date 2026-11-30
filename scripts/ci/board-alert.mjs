#!/usr/bin/env node
// board-alert.mjs (P6 follow-up): a red scheduled workflow posts one comment on the newest open
// "Verdict board N" issue, so nobody has to open the Actions tab to learn about it.
//
// The board rolls over (#3686, then #4456, then #4608), so the issue is looked up when it runs, never
// hard-coded. It posts as github-actions[bot] with the workflow's own GITHUB_TOKEN (job permission
// `issues: write`): no new secret. With no open board it prints a ::error and exits 1 (the run is
// red already).
//
//   GH_TOKEN=… GH_REPO=owner/name node scripts/ci/board-alert.mjs "<what failed>" "<run url>"
//
// Pinned by scripts/ci/board-alert.test.mjs, which also pins the workflow step that calls it.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const BOARD_TITLE = /^Verdict board (\d+)\b/;

/** The newest open board: the highest board number among `[{ number, title }]`; null when none. */
export function pickBoard(issues) {
  let best = null;
  for (const i of issues ?? []) {
    const m = BOARD_TITLE.exec(i?.title ?? "");
    if (!m || !Number.isInteger(i.number)) continue;
    const n = Number(m[1]);
    if (!best || n > best.board) best = { board: n, number: i.number };
  }
  return best ? best.number : null;
}

/** The comment body. One line a phone can read, plus the run link. */
export function alertBody(what, runUrl) {
  if (!what || !runUrl) throw new Error("board-alert: needs <what failed> and <run url>");
  return `ALERT: ${what} failed. Run: ${runUrl}`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [what, runUrl] = process.argv.slice(2);
  const body = alertBody(what, runUrl);
  const gh = (args) => execFileSync("gh", args, { encoding: "utf8" });
  const issues = JSON.parse(
    gh([
      "issue",
      "list",
      "--state",
      "open",
      "--search",
      "Verdict board in:title",
      "--limit",
      "20",
      "--json",
      "number,title",
    ]),
  );
  const number = pickBoard(issues);
  if (number === null) {
    console.log(`::error title=board-alert::no open "Verdict board N" issue; not posted: ${body}`);
    process.exit(1);
  }
  gh(["issue", "comment", String(number), "--body", body]);
  console.log(`board-alert: posted on #${number}`);
}
