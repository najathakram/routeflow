import { AUDIT_EVENT_REGISTRY, type AuditEventRule } from "./audit-event-registry";
import { AUDIT_RELEASE_COUNT_SQL, auditReleaseReport } from "./audit-release-check";

/** W-1504 PR-7b (T25): the release check's report. Every `live` action needs one v1 row; reserved rows are not counted. */
const live = Object.entries(AUDIT_EVENT_REGISTRY as Record<string, AuditEventRule>).filter(
  ([, r]) => r.status === "live",
);

describe("audit release check (T25)", () => {
  it("no rows: every live action is missing, and no reserved row is listed", () => {
    const { lines, missing } = auditReleaseReport([]);
    expect(lines.map((l) => l.id)).toEqual(live.map(([id]) => id));
    expect(missing).toEqual(live.map(([id]) => id));
    expect(lines.some((l) => l.id === "payment.recorded-by-support")).toBe(false); // reserved for H-5
  });

  it("one row per live action: nothing missing", () => {
    const rows = live.map(([, r]) => ({ entityType: r.entityType, action: r.action, count: 1 }));
    expect(auditReleaseReport(rows).missing).toEqual([]);
  });

  it("a row under the wrong entity type does not count (credit-note VOIDED is not an invoice's)", () => {
    const rows = live
      .filter(([id]) => id !== "credit-note.voided")
      .map(([, r]) => ({ entityType: r.entityType, action: r.action, count: 1 }));
    rows.push({ entityType: "invoice", action: "VOIDED", count: 3 });
    expect(auditReleaseReport(rows).missing).toEqual(["credit-note.voided"]);
  });

  it("the count reads v1 envelope rows of one tenant only (a bound parameter, never interpolated)", () => {
    expect(AUDIT_RELEASE_COUNT_SQL).toMatch(/"tenantId" = \$1/);
    expect(AUDIT_RELEASE_COUNT_SQL).toMatch(/"meta"->>'v' = '1'/);
  });
});
