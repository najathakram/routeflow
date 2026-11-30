// gitleaks-config.test.mjs: the placeholder allowlist in .gitleaks.toml covers every secret-named example
// value in the tracked .env.example files (infra-l2, R-427 N1). Without it, a PR that edits one of those
// lines could get a false red on the required `secrets-scan` check.

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const SECRET_KEY = /secret|token|key|password/i;

// '''...''' entries of the `regexes = [ ... ]` list, as JS RegExps (a leading (?i) becomes the i flag)
export function placeholderRegexes(toml) {
  const block = /^regexes = \[\n([\s\S]*?)^\]/m.exec(toml.replace(/\r\n/g, "\n"));
  if (!block) return [];
  return [...block[1].matchAll(/^\s*'''(.*)''',?\s*$/gm)].map(([, src]) =>
    src.startsWith("(?i)") ? new RegExp(src.slice(4), "i") : new RegExp(src),
  );
}

// KEY=value pairs of an env file, comments and blank lines skipped, surrounding quotes removed
export function envPairs(text) {
  const out = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (!m || /^\s*#/.test(line)) continue;
    out.push([m[1], m[2].replace(/^(["'])(.*)\1$/, "$2")]);
  }
  return out;
}

export function uncoveredSecrets(files, regexes) {
  const bad = [];
  for (const [file, text] of files) {
    for (const [key, value] of envPairs(text)) {
      if (!SECRET_KEY.test(key)) continue;
      if (!regexes.some((r) => r.test(value))) bad.push(`${file}: ${key}`);
    }
  }
  return bad;
}

const toml = fs.readFileSync(path.join(repoRoot, ".gitleaks.toml"), "utf8");
const regexes = placeholderRegexes(toml);

test("the allowlist parses and covers the known placeholder shapes", () => {
  assert.ok(regexes.length >= 8, `parsed ${regexes.length} regexes`);
  for (const v of [
    "",
    "changeme",
    "your_google_maps_api_key_here",
    "replace-with-32-char-secret",
    "<token>",
    "xxxx",
    "pass",
  ]) {
    assert.ok(
      regexes.some((r) => r.test(v)),
      `placeholder not covered: ${v}`,
    );
  }
  for (const v of ["sk_live_51Habc0123456789abcdef", "ghp_0123456789abcdefABCDEF0123456789abcd"]) {
    assert.ok(!regexes.some((r) => r.test(v)), `a real-looking secret is allowlisted: ${v}`);
  }
});

test("every secret-named value in the tracked .env.example files is a placeholder", () => {
  const tracked = execFileSync("git", ["ls-files", "*.env.example", ".env.example"], {
    cwd: repoRoot,
    encoding: "utf8",
  })
    .split(/\r?\n/)
    .filter(Boolean);
  assert.ok(tracked.length > 0, "no tracked .env.example files found");
  const files = tracked.map((f) => [f, fs.readFileSync(path.join(repoRoot, f), "utf8")]);
  assert.deepEqual(uncoveredSecrets(files, regexes), []);
});

test("the check itself goes red on a real-looking value under a secret-named key", () => {
  const files = [["x/.env.example", 'JWT_SECRET="a8f3k2m9q7w1z5x0c4v6b2n8"\nPORT=3000\n']];
  assert.deepEqual(uncoveredSecrets(files, regexes), ["x/.env.example: JWT_SECRET"]);
});
