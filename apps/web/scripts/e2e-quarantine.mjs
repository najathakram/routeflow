#!/usr/bin/env node
// LT-5 row 18: the flaky-test quarantine register, `apps/web/e2e/quarantine.json`.
//
//   node apps/web/scripts/e2e-quarantine.mjs [--web <apps/web dir>] [--now <ISO>]
//
// A flaky Playwright test is quarantined by adding "@quarantine" to its title AND an entry to the register:
//   { "entries": [{ "id": "Q-1", "spec": "e2e/42-orders.spec.ts", "title": "<the full title>",
//                   "reason": "...", "addedAt": "YYYY-MM-DD", "expiresAt": "YYYY-MM-DD", "owner": "..." }] }
// playwright.config.ts skips @quarantine titles unless E2E_INCLUDE_QUARANTINE=1 (the nightly run sets it).
//
// The check is red (exit 1) when an entry has expired or lasts over 14 days, a field is missing, an id repeats, a
// tagged test has no entry, or an entry's test no longer carries the tag. Exit 0 when clean, 2 on a usage error.
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const MAX_DAYS = 14;
export const TAG = "@quarantine";
const DAY = 86_400_000;
const FIELDS = ["id", "spec", "title", "reason", "addedAt", "expiresAt", "owner"];
// test(...), test.only/skip/fixme/fail/slow(...), test.describe(...) and its .only/.skip/.serial/.parallel/.fixme
// forms. A title may be a template literal over several lines ([\s\S], not `.`); a quote or backtick inside it can
// only appear escaped. A backslash is consumed only by the escape branch (`(?!\1|\\)`), so the two branches never
// match the same text: an unclosed title full of backslashes fails in linear time, not exponential (R-537).
const TITLE_RE =
  /\btest(?:\.(?:describe|only|skip|fixme|fail|slow|serial|parallel))*\(\s*(["'`])((?:\\[\s\S]|(?!\1|\\)[\s\S])*?)\1/g;

/** Tagged test titles per spec file: [{ spec, title }], in file then source order. */
export function taggedSpecs(specs) {
  const out = [];
  for (const spec of Object.keys(specs ?? {}).sort()) {
    for (const m of String(specs[spec]).matchAll(TITLE_RE)) {
      if (m[2].includes(TAG)) out.push({ spec, title: m[2] });
    }
  }
  return out;
}

function allTitles(text) {
  return [...String(text ?? "").matchAll(TITLE_RE)].map((m) => m[2]);
}

/** Pure. `specs`: { "e2e/<file>": text }. */
export function checkQuarantine({ register, specs, now = Date.now() }) {
  if (!register || typeof register !== "object" || !Array.isArray(register.entries)) {
    return { ok: false, problems: ["the register is missing or not an { entries: [] } object"] };
  }
  const problems = [];
  const ids = new Set();
  for (const e of register.entries) {
    const id = e?.id || "(no id)";
    if (ids.has(id)) problems.push(`duplicate id ${id}`);
    ids.add(id);
    const missing = FIELDS.filter((f) => typeof e?.[f] !== "string" || !e[f].trim());
    for (const f of missing) problems.push(`${id}: missing ${f}`);
    const added = Date.parse(`${e?.addedAt}T00:00:00Z`);
    const expires = Date.parse(`${e?.expiresAt}T00:00:00Z`);
    if (!Number.isFinite(added) || !Number.isFinite(expires)) {
      if (!missing.includes("addedAt") && !missing.includes("expiresAt")) {
        problems.push(`${id}: addedAt / expiresAt are not dates`);
      }
    } else {
      const days = Math.round((expires - added) / DAY);
      // Both can hold at once: an over-long entry that has also run out reports both (R-495).
      if (days > MAX_DAYS) problems.push(`${id} lasts ${days} days (limit ${MAX_DAYS})`);
      if (now >= expires + DAY) {
        problems.push(
          `${id} expired on ${e.expiresAt}: fix the test or remove it, never extend silently`,
        );
      }
    }
    if (typeof e?.spec === "string" && typeof e?.title === "string" && e.title) {
      if (!allTitles(specs?.[e.spec]).includes(e.title)) {
        problems.push(`${id}: ${e.spec} has no test titled "${e.title}" (stale entry)`);
      }
    }
  }
  for (const t of taggedSpecs(specs)) {
    const listed = register.entries.some((e) => e?.spec === t.spec && e?.title === t.title);
    if (!listed) problems.push(`${t.spec}: "${t.title}" is tagged ${TAG} with no register entry`);
  }
  return { ok: problems.length === 0, problems };
}

function readSpecs(webDir) {
  const specs = {};
  const walk = (rel) => {
    for (const n of readdirSync(join(webDir, rel), { withFileTypes: true })) {
      const r = `${rel}/${n.name}`;
      if (n.isDirectory()) {
        if (n.name !== "node_modules" && !n.name.startsWith(".")) walk(r);
      } else if (/\.spec\.[cm]?[jt]s$/.test(n.name))
        specs[r] = readFileSync(join(webDir, r), "utf8");
    }
  };
  walk("e2e");
  return specs;
}

export function main(argv, { log = console.log, err = console.error } = {}) {
  const arg = (n) => {
    const i = argv.indexOf(n);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const webDir = resolve(arg("--web") ?? join(dirname(fileURLToPath(import.meta.url)), ".."));
  const nowArg = arg("--now");
  const now = nowArg ? Date.parse(nowArg) : Date.now();
  if (!Number.isFinite(now)) {
    err("usage: e2e-quarantine.mjs [--web <dir>] [--now <ISO>]");
    return 2;
  }
  let register = null;
  try {
    register = JSON.parse(readFileSync(join(webDir, "e2e", "quarantine.json"), "utf8"));
  } catch {
    /* reported as a problem below */
  }
  const r = checkQuarantine({ register, specs: readSpecs(webDir), now });
  if (r.ok) {
    log(
      `e2e-quarantine: ok (${register.entries.length} entr${register.entries.length === 1 ? "y" : "ies"})`,
    );
    return 0;
  }
  for (const p of r.problems) log(`e2e-quarantine: ${p}`);
  return 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}
