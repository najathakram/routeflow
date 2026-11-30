// workflows.test.mjs: pins on .github/workflows (infra-l2, 2026-11-29).
//   1. every third-party action is pinned to a full commit sha with its version in a comment;
//   2. light-check covers every path ci.yml's paths-ignore hides from Verify;
//   3. the new check names stay exactly as the merge script requires them.
// Pure text checks, no YAML package, so this runs with plain `node --test` and no install.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const wfDir = path.join(repoRoot, ".github", "workflows");
const workflows = fs
  .readdirSync(wfDir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({
    file: f,
    text: fs.readFileSync(path.join(wfDir, f), "utf8").replace(/\r\n/g, "\n"),
  }));

const USES_RE = /^\s*(?:-\s*)?uses:\s*["']?([^\s"'#]+)["']?\s*(#.*)?$/;
const PINNED_RE = /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/;

// -> [{ file, line, ref, comment }] for every `uses:` line
export function usesRefs(files) {
  const out = [];
  for (const { file, text } of files) {
    text.split("\n").forEach((l, i) => {
      const m = USES_RE.exec(l);
      if (m) out.push({ file, line: i + 1, ref: m[1], comment: (m[2] || "").trim() });
    });
  }
  return out;
}

// -> list of offending refs (empty = every action pinned)
export function floatingRefs(refs) {
  return refs.filter(({ ref, comment }) => {
    if (ref.startsWith("./")) return false; // local action, versioned with the repo
    if (ref.startsWith("docker://")) return !/@sha256:[0-9a-f]{64}$/.test(ref);
    return !PINNED_RE.test(ref) || !/^#\s*v\d+(\.\d+){0,2}\b/.test(comment);
  });
}

// the list under `<key>:` inside the `pull_request:` block, as plain strings
export function pullRequestList(text, key) {
  const lines = text.split("\n");
  const pr = lines.findIndex((l) => /^\s{2}pull_request:\s*$/.test(l));
  if (pr < 0) return [];
  const out = [];
  let inKey = false;
  for (let i = pr + 1; i < lines.length; i++) {
    const l = lines[i];
    if (/^\s{0,2}\S/.test(l)) break; // next trigger or top-level key
    if (new RegExp(`^\\s{4}${key}:\\s*$`).test(l)) {
      inKey = true;
      continue;
    }
    if (inKey) {
      const m = /^\s{6}-\s*["']?([^"'#]+?)["']?\s*(#.*)?$/.exec(l);
      if (m) out.push(m[1]);
      else if (/^\s{4}\S/.test(l)) inKey = false;
    }
  }
  return out;
}

test("every third-party action is pinned to a commit sha with its version in a comment", () => {
  const refs = usesRefs(workflows);
  assert.ok(refs.length > 0, "found no `uses:` lines at all; the parser is broken");
  const bad = floatingRefs(refs).map((r) => `${r.file}:${r.line} ${r.ref} ${r.comment}`);
  assert.deepEqual(bad, [], `floating action references:\n${bad.join("\n")}`);
});

test("the pin check rejects tags, branches, short shas and a missing version comment", () => {
  const mk = (ref, comment = "# v1.2.3") => ({ file: "x.yml", line: 1, ref, comment });
  const sha = "3d3c42e5aac5ba805825da76410c181273ba90b1";
  assert.equal(floatingRefs([mk(`actions/checkout@${sha}`)]).length, 0);
  assert.equal(floatingRefs([mk("./.github/actions/local", "")]).length, 0);
  assert.equal(floatingRefs([mk("actions/checkout@v7")]).length, 1);
  assert.equal(floatingRefs([mk("actions/checkout@main")]).length, 1);
  assert.equal(floatingRefs([mk("actions/checkout@3d3c42e")]).length, 1);
  assert.equal(floatingRefs([mk(`actions/checkout@${sha}`, "")]).length, 1);
  assert.equal(floatingRefs([mk("docker://alpine:3")]).length, 1);
  assert.equal(
    usesRefs([{ file: "y.yml", text: `      - uses: a/b@v1\n        uses: "c/d@v2" # x` }]).length,
    2,
  );
});

test("light-check runs on every path ci.yml's paths-ignore hides from Verify", () => {
  const ci = workflows.find((w) => w.file === "ci.yml");
  const light = workflows.find((w) => w.file === "light-check.yml");
  assert.ok(ci && light, "ci.yml and light-check.yml must exist");
  const ignored = pullRequestList(ci.text, "paths-ignore");
  assert.ok(ignored.length > 0, "could not read ci.yml paths-ignore");
  const covered = new Set(pullRequestList(light.text, "paths"));
  // every ignored path, local-assets/** included: it is gitignored, but a force-added file can still be in a diff
  const missing = ignored.filter((p) => !covered.has(p));
  assert.deepEqual(missing, [], `light-check paths miss: ${missing.join(", ")}`);
});

test("check names are stable (the merge script requires them by name)", () => {
  const want = {
    "light-check.yml": "light-check",
    "pr-form.yml": "pr-form",
    "secrets-scan.yml": "secrets-scan",
    "tool-tests.yml": "tool-tests",
  };
  for (const [file, name] of Object.entries(want)) {
    const wf = workflows.find((w) => w.file === file);
    assert.ok(wf, `${file} missing`);
    assert.match(
      wf.text,
      new RegExp(`^  ${name}:\\n    name: ${name}$`, "m"),
      `${file}: job ${name}`,
    );
  }
});

test("light-check and tool-tests never install packages", () => {
  for (const f of ["light-check.yml", "tool-tests.yml"]) {
    const text = workflows
      .find((w) => w.file === f)
      .text.split("\n")
      .filter((l) => !/^\s*#/.test(l))
      .join("\n");
    assert.doesNotMatch(text, /npm (ci|install)\b/, `${f} must not run npm ci/install`);
  }
});

test("the four PR checks cancel superseded runs, keyed on the PR number (minutes once private)", () => {
  // light-check and tool-tests also run on the master push, keyed on the commit there so one merge
  // never cancels another merge's run (ci.yml rule 3, 2026-11-30).
  const key = {
    "light-check.yml": "github\\.event\\.pull_request\\.number \\|\\| github\\.sha",
    "pr-form.yml": "github\\.event\\.pull_request\\.number",
    "secrets-scan.yml": "github\\.event\\.pull_request\\.number",
    "tool-tests.yml": "github\\.event\\.pull_request\\.number \\|\\| github\\.sha",
  };
  for (const [f, k] of Object.entries(key)) {
    const text = workflows.find((w) => w.file === f).text;
    assert.match(
      text,
      new RegExp(
        `^concurrency:\\n {2}group: [\\w-]+-\\$\\{\\{ ${k} \\}\\}\\n {2}cancel-in-progress: true$`,
        "m",
      ),
      `${f}: concurrency`,
    );
  }
});

test("light-check, tool-tests and ci.yml run on every master push, unfiltered (rule 3, master-green)", () => {
  for (const f of ["light-check.yml", "tool-tests.yml", "ci.yml"]) {
    const text = workflows.find((w) => w.file === f).text;
    const push = /^ {2}push:\n((?: {4}.*\n|\s*#.*\n)*)/m.exec(text);
    assert.ok(push, `${f}: no push trigger`);
    assert.match(push[1], /^ {4}branches: \[master\]$/m, `${f}: push to master`);
    assert.doesNotMatch(
      push[1],
      /paths(-ignore)?:/,
      `${f}: the master push must not be path-filtered`,
    );
  }
});

test("light-check and tool-tests set up Node 24 with the same setup-node pin as ci.yml", () => {
  const pin = /uses: (actions\/setup-node@[0-9a-f]{40}) # v[\d.]+/;
  const ciPin = pin.exec(workflows.find((w) => w.file === "ci.yml").text)?.[1];
  assert.ok(ciPin, "ci.yml setup-node pin");
  for (const f of ["light-check.yml", "tool-tests.yml"]) {
    const text = workflows.find((w) => w.file === f).text;
    assert.equal(pin.exec(text)?.[1], ciPin, `${f}: setup-node pin`);
    assert.match(text, /node-version: "24"/, `${f}: Node 24`);
  }
});
