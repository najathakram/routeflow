/**
 * W-1504 PR-5b (R10): the staff-account row builder. One row per event whose fields moved, before/after holding those
 * fields only; unlock and reset always record; a permission change carries its version in refs; the snapshot select
 * names no secret column; every live `user.*` PEOPLE row except `user.created` has exactly one event here.
 */
import { writeAuditEvent, type AuditTx } from "../audit/audit-event";
import { AUDIT_EVENT_REGISTRY } from "../audit/audit-event-registry";
import {
  USER_AUDIT_SELECT,
  USER_EVENTS,
  auditUserChanges,
  auditUserCreated,
  type UserAuditRow,
} from "./people-audit";

const actor = { userId: "admin-1", impersonatedBy: null, via: "STAFF" as const };
const base: UserAuditRow = {
  role: "OPERATOR",
  status: "ACTIVE",
  isAdmin: false,
  canActAsDriver: false,
  deniedPermissionGroups: ["BAD_DEBT"],
  deniedCapabilities: [],
  grantedCapabilities: [],
  permissionsVersion: 1,
  forcePasswordChange: false,
  failedLoginAttempts: 0,
  lockedUntil: null,
};

function fakeTx() {
  const create = jest.fn().mockResolvedValue({});
  return {
    tx: { auditLog: { create } } as AuditTx,
    rows: () => create.mock.calls.map((c) => c[0].data),
  };
}

const run = (
  tx: AuditTx,
  after: Partial<UserAuditRow>,
  events: Parameters<typeof auditUserChanges>[1]["events"],
  before: UserAuditRow = base,
) =>
  auditUserChanges(tx, {
    tenantId: "t-1",
    userId: "u-1",
    actor,
    before,
    after: { ...before, ...after },
    events,
  });

describe("people-audit (W-1504 PR-5b, R10)", () => {
  it("a changed field writes one row with that field only", async () => {
    const { tx, rows } = fakeTx();
    await run(tx, { status: "SUSPENDED", isAdmin: true }, [USER_EVENTS.status]);
    expect(rows()).toEqual([
      expect.objectContaining({
        tenantId: "t-1",
        userId: "admin-1",
        action: "user.status-changed",
        entityType: "User",
        entityId: "u-1",
        meta: expect.objectContaining({
          before: { status: "ACTIVE" },
          after: { status: "SUSPENDED" },
          refs: [],
        }),
      }),
    ]);
  });

  it("an event whose fields did not move writes nothing; an array reordered is not a change", async () => {
    const { tx, rows } = fakeTx();
    await run(tx, {}, [
      USER_EVENTS.role,
      USER_EVENTS.status,
      USER_EVENTS.admin,
      USER_EVENTS.driverPermit,
    ]);
    await run(tx, { deniedPermissionGroups: ["B", "A"] }, [USER_EVENTS.permissions], {
      ...base,
      deniedPermissionGroups: ["A", "B"],
    });
    expect(rows()).toEqual([]);
  });

  it("a permission change records both arrays (sorted) and the new version in refs", async () => {
    const { tx, rows } = fakeTx();
    await run(tx, { deniedPermissionGroups: ["REPORTS", "BAD_DEBT"], permissionsVersion: 2 }, [
      USER_EVENTS.role,
      USER_EVENTS.permissions,
    ]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toMatchObject({
      action: "user.permissions-changed",
      meta: {
        before: { deniedPermissionGroups: ["BAD_DEBT"] },
        after: { deniedPermissionGroups: ["BAD_DEBT", "REPORTS"] },
        refs: [{ type: "permissionsVersion", id: "2" }],
      },
    });
  });

  it("a ready-made access given alone is a permission change, and only that field is in the row (W-3531)", async () => {
    const { tx, rows } = fakeTx();
    await run(tx, { deniedCapabilities: ["ALL_EXCEPT_INVOICING"], permissionsVersion: 2 }, [
      USER_EVENTS.permissions,
    ]);
    expect(rows()).toHaveLength(1);
    expect(rows()[0].action).toBe("user.permissions-changed");
    expect(rows()[0].meta).toMatchObject({
      refs: [{ type: "permissionsVersion", id: "2" }],
    });
    expect(rows()[0].meta.before).toEqual({ deniedCapabilities: [] });
    expect(rows()[0].meta.after).toEqual({ deniedCapabilities: ["ALL_EXCEPT_INVOICING"] });
  });

  it("unlock and reset always record, with their fields (dates as ISO)", async () => {
    const { tx, rows } = fakeTx();
    const until = new Date("2026-11-30T12:00:00.000Z");
    await run(tx, { failedLoginAttempts: 0, lockedUntil: null }, [USER_EVENTS.unlocked], {
      ...base,
      failedLoginAttempts: 10,
      lockedUntil: until,
    });
    await run(tx, {}, [USER_EVENTS.passwordReset], { ...base, forcePasswordChange: true });
    expect(rows().map((r) => [r.action, r.meta.before, r.meta.after])).toEqual([
      [
        "user.unlocked",
        { failedLoginAttempts: 10, lockedUntil: until.toISOString() },
        { failedLoginAttempts: 0, lockedUntil: null },
      ],
      ["user.password-reset", { mustResetCredential: true }, { mustResetCredential: true }],
    ]);
  });

  it("user.created has no before and never the password", async () => {
    const { tx, rows } = fakeTx();
    await auditUserCreated(tx, {
      tenantId: "t-1",
      userId: "u-2",
      actor,
      after: {
        role: "OPERATOR",
        status: "ACTIVE",
        forcePasswordChange: true,
        password: "$2b$10$x",
      } as never,
    });
    expect(rows()[0]).toMatchObject({
      action: "user.created",
      meta: {
        before: null,
        after: { role: "OPERATOR", status: "ACTIVE", mustResetCredential: true },
      },
    });
    expect(JSON.stringify(rows()[0].meta)).not.toContain("$2b$");
  });

  it("a person added with an access: the row says which, and the switch (W-3599)", async () => {
    const { tx, rows } = fakeTx();
    const after = { role: "OPERATOR", status: "ACTIVE", forcePasswordChange: true };
    const given = {
      deniedCapabilities: ["ALL_EXCEPT_INVOICING"],
      grantedCapabilities: ["EDIT_LINE_PRICE"],
    };
    const add = { tenantId: "t-1", userId: "u-2", actor };
    await auditUserCreated(tx, { ...add, after: { ...after, ...given } });
    await auditUserCreated(tx, {
      ...add,
      after: { ...after, deniedCapabilities: [], grantedCapabilities: [] },
    });
    expect(rows()[0].meta.after).toMatchObject(given);
    expect(Object.keys(rows()[1].meta.after)).toEqual(["role", "status", "mustResetCredential"]);
  });

  it("R-565: every event's row passes #4697's real scanner (the first-sign-in flag is stored as mustResetCredential)", async () => {
    const { tx, rows } = fakeTx();
    const moved: UserAuditRow = {
      role: "TENANT_ADMIN",
      status: "SUSPENDED",
      isAdmin: true,
      canActAsDriver: true,
      deniedPermissionGroups: [],
      deniedCapabilities: [],
      grantedCapabilities: ["EDIT_LINE_PRICE"],
      permissionsVersion: 2,
      forcePasswordChange: true,
      failedLoginAttempts: 0,
      lockedUntil: null,
    };
    await run(tx, moved, Object.values(USER_EVENTS));
    await auditUserCreated(tx, { tenantId: "t-1", userId: "u-2", actor, after: moved });
    expect(
      rows()
        .map((r) => r.action)
        .sort(),
    ).toEqual([...Object.values(USER_EVENTS).map((e) => e.action), "user.created"].sort());
    // each row went through writeAuditEvent, which scans the stored meta and throws on a credential-named key
    expect(JSON.stringify(rows().map((r) => r.meta))).not.toMatch(/password/i);
    // the control: the real scanner refuses the old stored name, so the rename is what keeps a reset from rolling back
    await expect(
      writeAuditEvent(tx, {
        tenantId: "t-1",
        action: "user.password-reset",
        entity: { type: "User", id: "u-1" },
        actor,
        before: { forcePasswordChange: false },
        after: { forcePasswordChange: true },
        refs: [],
      }),
    ).rejects.toThrow(/secret key "forcePasswordChange"/);
    // the select reads the column; only the stored name changes
    expect(USER_AUDIT_SELECT.forcePasswordChange).toBe(true);
  });

  it("every live user.* PEOPLE row except user.created is exactly one event here, on entity User", () => {
    const live = Object.entries(AUDIT_EVENT_REGISTRY)
      .filter(
        ([id, r]) =>
          r.area === "PEOPLE" &&
          r.status === "live" &&
          id.startsWith("user.") &&
          id !== "user.created",
      )
      .map(([id, r]) => (expect(r.entityType).toBe("User"), id))
      .sort();
    expect(
      Object.values(USER_EVENTS)
        .map((e) => e.action)
        .sort(),
    ).toEqual(live);
  });
});
