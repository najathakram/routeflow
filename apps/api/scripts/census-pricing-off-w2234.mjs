/**
 * READ-ONLY, counts-only census for W-2234: per tenant class (test, other, no_tenant), how many tenants have at least one
 * active OPERATOR who may not see cost (`maySeeCost` false), how many such operators, and how many operators in all.
 *
 * Predicate (the SQL form of `maySeeCost` over `OperatorPermissionsService.effective`; a DB spec proves them equal):
 *   active operator = role OPERATOR, status ACTIVE, deletedAt NULL
 *   may NOT see cost = no tenant (effective() holds nothing), or PRICING is in the user's deniedPermissionGroups.
 * (PRICING is not a grant-required group, `OPERATOR_GRANT_REQUIRED_GROUPS` holds only PAYMENT_SPLIT; the spec fails if
 * that ever changes.) TENANT_ADMIN and SUPER_ADMIN always see cost and are never counted.
 *
 * The SQL selects no id, email, name, username, slug or tenant id: counts only.
 *
 *   railway run --service postgres node apps/api/scripts/census-pricing-off-w2234.mjs
 *   optional: --timeout-s=<1-1800, default 120>
 *
 * Exit 0 ok, 1 failure, 2 bad argument or not read-only. See scripts/lib/count-report.mjs for the safety rules.
 */
import { fileURLToPath } from "node:url";
import { runReportMain, tenantClassSql } from "./lib/count-report.mjs";

const NAME = "census-pricing-off-w2234";

export const PRICING_OFF_SQL = `-- W-2234 census. SELECT only. Counts only: no id, email, name, username, slug or tenant id.
SELECT
  ${tenantClassSql("t.slug")} AS tenant_class,
  count(DISTINCT u."tenantId") FILTER (WHERE u."tenantId" IS NULL OR 'PRICING' = ANY(u."deniedPermissionGroups"::text[])) AS tenants_with_pricing_off_operator,
  count(*) FILTER (WHERE u."tenantId" IS NULL OR 'PRICING' = ANY(u."deniedPermissionGroups"::text[])) AS operators_pricing_off,
  count(*) AS operators
FROM "User" u
LEFT JOIN "Tenant" t ON t.id = u."tenantId"
WHERE u.role::text = 'OPERATOR' AND u.status::text = 'ACTIVE' AND u."deletedAt" IS NULL
GROUP BY tenant_class
ORDER BY tenant_class;
`;

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  runReportMain(NAME, { pricing_off: PRICING_OFF_SQL }, process.argv.slice(2)).then(
    (c) => process.exit(c),
    (e) => {
      console.error(e.message);
      process.exit(1);
    },
  );
}
