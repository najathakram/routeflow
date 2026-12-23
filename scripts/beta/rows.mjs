// The capture-row contract: a ```beta-captures JSON block in a PR body. No arbitrary code: six step verbs only.
import { BETA_LOGINS, BETA_MAX_ROWS, BETA_WIDTHS } from "./config.mjs";

/** One exhaustive map: verb -> shape check on its argument. A new verb is one entry here. */
export const STEP_VERBS = {
  goto: (a) => typeof a === "string" && a.startsWith("/"),
  click: (a) => a && typeof a.role === "string" && typeof a.name === "string",
  fill: (a) => a && typeof a.label === "string" && typeof a.value === "string",
  select: (a) =>
    a &&
    typeof a.label === "string" &&
    a.label &&
    typeof a.value === "string" &&
    a.value.length > 0,
  waitFor: (a) => {
    if (!a || typeof a !== "object") return false;
    const keys = Object.keys(a).sort().join();
    if (keys === "text") return typeof a.text === "string";
    return keys === "name,role" && typeof a.role === "string" && typeof a.name === "string";
  },
  press: (a) => typeof a === "string" && a.length > 0,
};

// The back office is apps/web/app/(platform-admin)/admin/**; resolved as a URL so `..` cannot slip past.
const isBackOffice = (p) => /^\/admin(\/|$)/.test(new URL(p, "http://x").pathname);

export function parseRows(body) {
  const m = /```beta-captures\s*\n([\s\S]*?)\n```/.exec(body ?? "");
  if (!m) return [];
  let rows;
  try {
    rows = JSON.parse(m[1]);
  } catch (e) {
    throw new Error(`beta-captures block is not valid JSON: ${e.message}`);
  }
  if (!Array.isArray(rows)) throw new Error("beta-captures block must be a JSON array");
  return rows;
}

/** Throws naming the row on any refusal; returns rows with `{seed.*}` resolved, `surface` defaulted to web and `widths` to BETA_WIDTHS. */
export function validateRows(rows, seedMap) {
  if (rows.length > BETA_MAX_ROWS) throw new Error(`${rows.length} rows: at most ${BETA_MAX_ROWS}`);
  return rows.map((row, i) => {
    const name = row?.name ?? `#${i + 1}`;
    if (typeof row?.name !== "string" || typeof row?.path !== "string")
      throw new Error(`row ${name}: needs a name and a path`);
    if ((row.surface ?? "web") !== "web")
      throw new Error(`row ${name}: surface ${row.surface} is not supported yet`);
    if (row.login !== undefined && !Object.hasOwn(BETA_LOGINS, row.login))
      throw new Error(
        `row ${name}: unknown login ${JSON.stringify(row.login)} (${Object.keys(BETA_LOGINS).join(", ")})`,
      );
    const { widths = BETA_WIDTHS } = row;
    if (
      !Array.isArray(widths) ||
      !widths.length ||
      !widths.every((w) => BETA_WIDTHS.includes(w)) ||
      new Set(widths).size !== widths.length
    )
      throw new Error(`row ${name}: widths must be a non-empty list of ${BETA_WIDTHS.join("/")}`);
    const path = row.path.replace(/\{seed\.([^}]+)\}/g, (_, key) => {
      if (!(key in seedMap)) throw new Error(`row ${name}: unknown seed token {seed.${key}}`);
      // A string value is a literal; an object entry (scripts/beta/seed-map.json) is looked up after the seed, so the token stays.
      return typeof seedMap[key] === "string" ? seedMap[key] : `{seed.${key}}`;
    });
    if (!path.startsWith("/")) throw new Error(`row ${name}: path must start with /`);
    const expect = row.expect ?? [];
    if (!Array.isArray(expect) || expect.length > 3)
      throw new Error(`row ${name}: expect must be an array of at most 3 entries`);
    for (const x of expect)
      if (
        !["GET", "POST", "PUT", "PATCH", "DELETE"].includes(x?.method) ||
        typeof x.path !== "string" ||
        !x.path.startsWith("/") ||
        !Number.isInteger(x.status) ||
        x.status < 400 ||
        x.status > 599
      )
        throw new Error(
          `row ${name}: expect entry ${JSON.stringify(x)} needs method (GET/POST/PUT/PATCH/DELETE), path starting with /, integer status 400-599`,
        );
    for (const step of row.steps ?? []) {
      const verbs = Object.keys(step);
      if (verbs.length !== 1 || !(verbs[0] in STEP_VERBS) || !STEP_VERBS[verbs[0]](step[verbs[0]]))
        throw new Error(
          `row ${name}: step ${JSON.stringify(step)} is not in the vocabulary (${Object.keys(STEP_VERBS).join(", ")})`,
        );
    }
    const gotos = [path, ...(row.steps ?? []).flatMap((s) => s.goto ?? [])];
    const admin = row.login !== "platformAdmin" && gotos.find(isBackOffice);
    if (admin) throw new Error(`row ${name}: ${admin} needs "login": "platformAdmin"`);
    return { ...row, path, surface: "web", steps: row.steps ?? [], widths };
  });
}

/** The BETA line claims every width, so validated rows must cover each one between them. */
export function assertWidthCoverage(rows) {
  const missing = BETA_WIDTHS.filter((w) => !rows.some((r) => r.widths.includes(w)));
  if (missing.length)
    throw new Error(`beta rows together must cover every width; missing ${missing.join("/")}`);
}

/** Fills `{seed.key}` from resolved ids; a key with no id throws naming it. */
export function substitutePath(p, ids) {
  return p.replace(/\{seed\.([^}]+)\}/g, (_, key) => {
    if (!ids[key]) throw new Error(`seed key ${key} did not resolve`);
    return ids[key];
  });
}
