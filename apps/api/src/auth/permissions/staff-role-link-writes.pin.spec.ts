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

const RELATION_WRITE =
  /\bstaffRole\s*:\s*\{\s*(connect|connectOrCreate|disconnect|create|set|update|upsert|delete)\b/;
const ROLE_WRITE_CALL = /\.staffRole\s*\.\s*(create|createMany|update|updateMany|upsert)\s*\(/g;
const USERS_RELATION = /\busers\s*:\s*\{/;

/** The offending snippets in one file's text, or none. */
function linkWriteViolations(text: string): string[] {
  const out: string[] = [];
  const direct = text.match(new RegExp(RELATION_WRITE.source, "g"));
  if (direct) out.push(...direct);
  for (const m of text.matchAll(ROLE_WRITE_CALL)) {
    const body = text.slice(m.index ?? 0, (m.index ?? 0) + 1500);
    if (USERS_RELATION.test(body)) out.push(`${m[0]} ... users: {`);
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
  it("the matcher catches every relation-write form and passes the scalar form", () => {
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
