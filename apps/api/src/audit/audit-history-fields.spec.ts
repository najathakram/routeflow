import { auditReadableActions, isInterceptorAction, toHistoryFields } from "./audit-history-fields";
import { LEGACY_AUDIT_ADAPTERS } from "./audit-legacy-adapters";
import { AUDIT_EVENT_REGISTRY } from "./audit-event-registry";
import { PICKUP_CLAIM_ACTION } from "./audit-actions.constant";

/**
 * W-1504 PR-7a (R12; T31 without the adapter table, which is PR-7b): a v1 row is returned as stored; a row written
 * before v1 is a "Changed" line with no values (its registry label when the action is registered); an unknown action
 * reads "Changed" with `legacy: true`; interceptor rows are recognised so the reader can drop them.
 */
const row = (action: string, entityType: string, meta: unknown) => ({
  id: "r1",
  createdAt: new Date("2026-12-01T10:00:00Z"),
  userId: null,
  impersonatedBy: null,
  action,
  entityType,
  entityId: "e1",
  meta,
});

describe("toHistoryFields (T31, v1 and unknown rows)", () => {
  it("a v1 row is returned as stored, with its registry label and area", () => {
    const f = toHistoryFields(
      row("invoice.voided", "invoice", {
        v: 1,
        via: "STAFF",
        before: { status: "SENT" },
        after: { status: "VOID" },
        reason: " wrong customer ",
        refs: [{ type: "Order", id: "o1", label: "SO-1" }],
      }),
    );
    expect(f).toEqual({
      label: "Invoice voided",
      area: "INVOICES",
      via: "STAFF",
      before: { status: "SENT" },
      after: { status: "VOID" },
      reason: "wrong customer",
      refs: [{ type: "Order", id: "o1", label: "SO-1" }],
      legacy: false,
    });
  });

  it("a v1 row with an unknown via, junk refs and array snapshots keeps only what is sound", () => {
    const f = toHistoryFields(
      row("invoice.voided", "invoice", {
        v: 1,
        via: "TELEPATHY",
        before: ["not", "a", "snapshot"],
        after: null,
        reason: "   ",
        refs: [{ type: "Order", id: "" }, "junk", { type: "Order", id: "o2" }],
      }),
    );
    expect(f).toMatchObject({
      via: null,
      before: null,
      after: null,
      reason: null,
      refs: [{ type: "Order", id: "o2" }],
      legacy: false,
    });
  });

  it("a registered action stored before v1 with no legacy adapter is a Changed line with its label and no values", () => {
    const f = toHistoryFields(row("invoice.voided", "invoice", { status: "VOID", reason: "dup" }));
    expect(f).toEqual({
      label: "Invoice voided",
      area: "INVOICES",
      via: null,
      before: null,
      after: null,
      reason: null,
      refs: [],
      legacy: true,
    });
  });

  it("an unknown action reads Changed with legacy true and no values", () => {
    expect(toHistoryFields(row("something.odd", "invoice", { secret: "x" }))).toEqual({
      label: "Changed",
      area: null,
      via: null,
      before: null,
      after: null,
      reason: null,
      refs: [],
      legacy: true,
    });
  });

  it("a registered action on the wrong entity type is not trusted as v1", () => {
    expect(
      toHistoryFields(row("invoice.voided", "Product", { v: 1, via: "STAFF", before: { a: 1 } })),
    ).toMatchObject({ label: "Changed", before: null, legacy: true });
  });
});

describe("interceptor rows and the feed's action list", () => {
  it("the pickup work row is never an Activity action", () => {
    expect(auditReadableActions()).not.toContain(PICKUP_CLAIM_ACTION);
  });

  it.each(["POST /api/v1/invoices/x/void", "PUT /a", "PATCH /a", "DELETE /a"])(
    "%s is an interceptor row",
    (a) => expect(isInterceptorAction(a)).toBe(true),
  );
  it.each(["invoice.voided", "VOIDED", "POSTED", "post /a"])("%s is not", (a) =>
    expect(isInterceptorAction(a)).toBe(false),
  );

  it("the feed reads every registry action and every legacy adapter's, and only an area's when one is asked", () => {
    const all = auditReadableActions();
    const rules = Object.values(AUDIT_EVENT_REGISTRY);
    const legacy = Object.entries(LEGACY_AUDIT_ADAPTERS);
    expect(all).toEqual(
      [...new Set([...rules.map((r) => r.action), ...legacy.map(([a]) => a)])].sort(),
    );
    expect(auditReadableActions("CREDIT")).toEqual(
      [
        ...new Set([
          ...rules.filter((r) => r.area === "CREDIT").map((r) => r.action),
          ...legacy.filter(([, l]) => l.area === "CREDIT").map(([a]) => a),
        ]),
      ].sort(),
    );
    expect(auditReadableActions("CREDIT")).toContain("VOIDED");
    expect(auditReadableActions("CREDIT")).not.toContain("invoice.voided");
  });
});
