/**
 * W-1504 T25 release check (read-only). Counts v1 audit envelope rows per `live` registry action on ONE test business
 * and exits 1 when any live action has none. Run it after each live action has been exercised once on that business.
 *
 *   DATABASE_URL=... npx ts-node -r tsconfig-paths/register scripts/audit-release-check.ts --tenant qa-audit-<run>
 *
 * Only an approved test tenant is accepted (`assertTestTenant`); nothing is written.
 */
import { Client } from "pg";
import { AUDIT_RELEASE_COUNT_SQL, auditReleaseReport } from "../src/audit/audit-release-check";

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { assertTestTenant } = require("../../../scripts/lib/test-tenants.cjs");

async function main(): Promise<number> {
  const i = process.argv.indexOf("--tenant");
  const slug = assertTestTenant(i > 0 ? process.argv[i + 1] : undefined, "audit-release-check.ts");
  const url = process.env.DATABASE_URL;
  if (!url) throw new Error("DATABASE_URL is not set");
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    const t = await db.query<{ id: string }>(`SELECT "id" FROM "Tenant" WHERE "slug" = $1`, [slug]);
    if (t.rowCount !== 1) throw new Error(`no business with slug ${slug}`);
    const { rows } = await db.query(AUDIT_RELEASE_COUNT_SQL, [t.rows[0].id]);
    const { lines, missing } = auditReleaseReport(rows);
    for (const l of lines)
      console.log(
        `${l.count > 0 ? "ok  " : "MISS"} ${l.id} (${l.entityType} ${l.action}): ${l.count}`,
      );
    console.log(
      `${lines.length - missing.length} of ${lines.length} live actions have an envelope row`,
    );
    return missing.length ? 1 : 0;
  } finally {
    await db.end();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exit(2);
  },
);
