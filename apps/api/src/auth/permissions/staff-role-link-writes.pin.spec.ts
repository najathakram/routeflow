import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";

/**
 * W-1496 T3a-1 (SA-1550 #4): the user -> staff role link is written only as the scalar `staffRoleId`, in a tenant-scoped
 * update, after a tenant-scoped read of the role. Never as a Prisma relation write (`staffRole: { connect | disconnect | ... }`
 * on a user, or `users: { ... }` on a role): the relation's key is (tenantId, staffRoleId), so a relation write sets the
 * user's tenantId as well. The database refuses the writes that would change it (trigger "User_staffRole_tenant_lock": a
 * tenantId change while a link is set before or after, and any direct tenantId -> NULL; only the Tenant delete cascade may
 * clear it); this pin keeps the idiom out of the code so nobody builds on it. Specs are exempt (the DB spec probes the
 * refusals on purpose).
 */
const API_ROOT = join(__dirname, "..", "..", "..");
const ROOTS = ["src", "scripts", "prisma"].map((d) => join(API_ROOT, d));
const SOURCE = /\.(ts|js|mjs|cjs)$/;
const SKIP_DIR = new Set(["node_modules", "dist", "migrations", "__fixtures__"]);

/** A property key, bare or quoted ("staffRole", 'staffRole', `staffRole`), as a regex source. */
const key = (name: string) =>
  String.raw`(?:\b${name}\b|["'` + "`" + String.raw`]${name}["'` + "`" + "])";
// Any staffRole property on an object literal, wherever the object is built (a write input assembled elsewhere and passed in
// as `data` is caught where it is built). Only read shapes pass: `true`, `false`, or an object opening with select / include
// / is / isNot.
const STAFF_ROLE_KEY = new RegExp(key("staffRole") + String.raw`\s*:\s*`, "g");
const READ_VALUE = /^(?:true\b|false\b|\{\s*(?:select|include|is|isNot)\b)/;
const STAFF_ROLE_SHORTHAND = /[{,]\s*staffRole\s*(?=[,}])/g;
const STAFF_ROLE_STRING = /["'`]staffRole["'`](?!\s*:)/g;
// Role-side writes: a users write inside a staffRole model call, or inside a nested staffRoles block (the Tenant side).
const ROLE_SIDE_OPENERS = [
  /\.staffRole\s*\.\s*(?:create|createMany|update|updateMany|upsert)\s*\(/g,
  new RegExp(key("staffRoles") + String.raw`\s*:\s*\{`, "g"),
];
const USERS_WRITE = new RegExp(
  key("users") +
    String.raw`\s*:(?!\s*(?:true\b|false\b|\{\s*(?:select|include|where|orderBy|take|skip)\b))`,
);

/** The text from the opening bracket at `open` to its matching close (or the end of the text). */
function balanced(text: string, open: number): string {
  const o = text[open];
  const c = o === "(" ? ")" : "}";
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === o) depth++;
    else if (text[i] === c && --depth === 0) return text.slice(open, i + 1);
  }
  return text.slice(open);
}

/** The offending snippets in one file's text, or none. */
function linkWriteViolations(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(STAFF_ROLE_KEY)) {
    const at = (m.index ?? 0) + m[0].length;
    if (!READ_VALUE.test(text.slice(at, at + 40))) out.push(`${m[0]}${text.slice(at, at + 30)}`);
  }
  for (const m of text.matchAll(STAFF_ROLE_SHORTHAND)) {
    const close = text.indexOf("}", (m.index ?? 0) + m[0].length);
    const destructuring = close >= 0 && /^\s*=(?![=>])/.test(text.slice(close + 1));
    if (!destructuring) out.push(`shorthand ${m[0].trim()}`);
  }
  for (const m of text.matchAll(STAFF_ROLE_STRING)) out.push(`string ${m[0]}`);
  for (const opener of ROLE_SIDE_OPENERS) {
    for (const m of text.matchAll(opener)) {
      const block = balanced(text, (m.index ?? 0) + m[0].length - 1);
      if (USERS_WRITE.test(block)) out.push(`${m[0]} ... users: {`);
    }
  }
  return out;
}

function walk(dir: string, acc: string[] = []): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return acc;
  }
  for (const name of names) {
    if (SKIP_DIR.has(name)) continue;
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, acc);
    else if (SOURCE.test(name) && !/\.spec\.ts$/.test(name)) acc.push(p);
  }
  return acc;
}

describe("staff-role link writes (W-1496 T3a-1, SA-1550 #4)", () => {
  it("the matcher catches every relation-write form (quoted, built elsewhere, Tenant-side) and passes the scalar form and reads", () => {
    for (const op of [
      "connect",
      "connectOrCreate",
      "disconnect",
      "create",
      "set",
      "update",
      "upsert",
      "delete",
    ]) {
      expect(linkWriteViolations(`data: { staffRole: { ${op}: { id } } }`)).toHaveLength(1);
    }
    expect(
      linkWriteViolations(`data: {\n  staffRole: {\n    connect: { id: roleId },\n  },\n}`),
    ).toHaveLength(1);
    expect(
      linkWriteViolations(
        `await tx.staffRole.update({ where: { id }, data: { users: { connect: [{ id: u }] } } })`,
      ),
    ).toHaveLength(1);
    // a quoted key, an input built elsewhere, the shorthand, a string key
    for (const src of [
      `data: { "staffRole": { connect: { id } } }`,
      `data: { 'staffRole': { disconnect: true } }`,
      `const link = { connect: { id: roleId } };\nawait tx.user.update({ where, data: { staffRole: link } })`,
      `const input = { name, staffRole: buildLink(roleId) };`,
      `await tx.user.update({ where, data: { name, staffRole } })`,
      `data["staffRole"] = link;`,
    ]) {
      expect([src, linkWriteViolations(src).length]).toEqual([src, 1]);
    }
    // Tenant-side nesting: staffRoles -> create -> users -> connect
    for (const src of [
      `await tx.tenant.update({ where, data: { staffRoles: { create: { name: "x", users: { connect: [{ id }] } } } } })`,
      `await prisma.tenant.create({ data: { "staffRoles": { create: [{ name, "users": { connect: { id } } }] } } })`,
    ]) {
      expect([src, linkWriteViolations(src).length]).toEqual([src, 1]);
    }
    // reads pass
    for (const src of [
      `select: { staffRole: { select: { name: true } } }`,
      `where: { staffRole: { is: { name } } }`,
      `const { staffRole } = user;`,
      `await tx.staffRole.update({ where: { id }, data: { name }, include: { users: true } })`,
      `await prisma.tenant.create({ data: { users: { create: [{ username }] }, staffRoles: { create: { name } } } })`,
    ]) {
      expect([src, linkWriteViolations(src)]).toEqual([src, []]);
    }
    expect(linkWriteViolations(`data: { staffRoleId: role.id }`)).toEqual([]);
    expect(linkWriteViolations(`include: { staffRole: true }`)).toEqual([]);
    expect(
      linkWriteViolations(`await tx.staffRole.update({ where: { id }, data: { name } })`),
    ).toEqual([]);
  });

  it("no api source, script or seed writes the link through the Prisma relation", () => {
    const files = ROOTS.flatMap((r) => walk(r));
    expect(files.length).toBeGreaterThan(500);
    const hits = files.flatMap((f) =>
      linkWriteViolations(readFileSync(f, "utf8")).map((v) => `${relative(API_ROOT, f)}: ${v}`),
    );
    expect(hits).toEqual([]);
  });
});
