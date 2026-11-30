// board-alert.test.mjs: a red scheduled marketing nightly posts on the newest open board issue,
// with the job's own token. Pure text checks on the workflow, no YAML package: plain `node --test`.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { alertBody, pickBoard } from "./board-alert.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const nightly = () =>
  fs
    .readFileSync(path.join(repoRoot, ".github", "workflows", "e2e-marketing-nightly.yml"), "utf8")
    .replace(/\r\n/g, "\n");

/** The text of the step named `name` (from its `- name:` line to the next step or the end). */
export function stepText(text, name) {
  const lines = text.split("\n");
  const at = lines.findIndex((l) => l.trim() === `- name: ${name}`);
  if (at < 0) return null;
  const indent = lines[at].search(/\S/);
  let end = at + 1;
  while (end < lines.length) {
    const l = lines[end];
    if (l.trim() !== "" && l.search(/\S/) <= indent && !l.trim().startsWith("#")) break;
    end++;
  }
  return lines.slice(at, end).join("\n");
}

const STEP = "Post the failure on the board";

test("pickBoard takes the highest board number, not the highest issue number or a look-alike", () => {
  const issues = [
    { number: 4456, title: "Verdict board 3 (continues #3686)" },
    { number: 4608, title: "Verdict board 4 (continues #4456)" },
    { number: 4700, title: "Re: Verdict board notes" },
    { number: 4701, title: "Verdict boards, a proposal" },
  ];
  assert.equal(pickBoard(issues), 4608);
  assert.equal(
    pickBoard([...issues, { number: 4800, title: "Verdict board 5 (continues #4608)" }]),
    4800,
  );
});

test("pickBoard returns null with no open board", () => {
  assert.equal(pickBoard([]), null);
  assert.equal(pickBoard([{ number: 1, title: "Something else" }]), null);
  assert.equal(pickBoard(undefined), null);
});

test("alertBody names what failed and links the run; refuses an empty one", () => {
  assert.equal(
    alertBody("Marketing E2E nightly", "https://github.com/o/r/actions/runs/1"),
    "ALERT: Marketing E2E nightly failed. Run: https://github.com/o/r/actions/runs/1",
  );
  assert.throws(() => alertBody("", "u"));
  assert.throws(() => alertBody("x", ""));
});

test("the nightly posts on a red or timed-out scheduled run only, as its last step", () => {
  const text = nightly();
  const step = stepText(text, STEP);
  assert.ok(step, `e2e-marketing-nightly.yml has a "${STEP}" step`);
  assert.match(
    step,
    /^\s+if: \(failure\(\) \|\| cancelled\(\)\) && github\.event_name == 'schedule'$/m,
  );
  assert.match(
    step,
    /^\s+run: node scripts\/ci\/board-alert\.mjs "Marketing E2E nightly" "\$RUN_URL"$/m,
  );
  const names = [...text.matchAll(/^\s+- name: (.+)$/gm)].map((m) => m[1]);
  assert.equal(names.at(-1), STEP, "the alert step runs after the report upload");
});

test("the alert uses the job's own token (no secret) and the job may write issues", () => {
  const text = nightly();
  const step = stepText(text, STEP);
  assert.match(step, /^\s+GH_TOKEN: \$\{\{ github\.token \}\}$/m);
  assert.doesNotMatch(step, /secrets\./, "no secret in the alert step");
  const job = text.slice(text.indexOf("\njobs:"));
  assert.match(job, /^ {4}permissions:\n {6}contents: read\n {6}issues: write$/m);
  // the workflow-wide default stays read-only
  assert.match(text, /^permissions:\n {2}contents: read$/m);
});
