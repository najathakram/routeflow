/** W-1504 PR-5b: the actor of a row written deep in a service comes from the request context, never a guess. */
import { runWithImpersonation } from "../tenant/impersonation-context";
import { auditActorOf, auditIdentity, requestAuditActor } from "./request-actor";

describe("requestAuditActor (W-1504 PR-5b)", () => {
  it("outside a request: SYSTEM with no user", () => {
    expect(requestAuditActor()).toEqual({ userId: null, impersonatedBy: null, via: "SYSTEM" });
  });

  it("in a request: the signed-in user, STAFF", () => {
    expect(runWithImpersonation(null, () => requestAuditActor(), "u-1")).toEqual({
      userId: "u-1",
      impersonatedBy: null,
      via: "STAFF",
    });
  });

  it("in a support session: the account and the impersonating platform admin", () => {
    expect(runWithImpersonation("sa-1", () => requestAuditActor(), "u-1")).toEqual({
      userId: "u-1",
      impersonatedBy: "sa-1",
      via: "STAFF",
    });
  });

  it("a request with no user (a public route) is SYSTEM, with no person named", () => {
    expect(runWithImpersonation(null, () => requestAuditActor())).toEqual({
      userId: null,
      impersonatedBy: null,
      via: "SYSTEM",
    });
  });

  it("R-597: a platform admin acting directly (SUPER_ADMIN, not impersonating) is support: no tenant user, the admin as impersonatedBy", () => {
    expect(runWithImpersonation(null, () => requestAuditActor(), "pa-1", "SUPER_ADMIN")).toEqual({
      userId: null,
      impersonatedBy: "pa-1",
      via: "STAFF",
    });
    // a tenant role keeps its own user; an impersonation token keeps both ids as they are
    expect(runWithImpersonation(null, () => requestAuditActor(), "u-1", "TENANT_ADMIN")).toEqual({
      userId: "u-1",
      impersonatedBy: null,
      via: "STAFF",
    });
    expect(auditIdentity("u-1", "SUPER_ADMIN", "sa-1")).toEqual({
      userId: "u-1",
      impersonatedBy: "sa-1",
    });
    expect(auditIdentity(null, "SUPER_ADMIN", null)).toEqual({
      userId: null,
      impersonatedBy: null,
    });
  });
});

describe("auditActorOf via (W-2050)", () => {
  it.each([
    ["DRIVER", "DRIVER"],
    ["CUSTOMER", "BUYER_ONLINE"],
    ["OPERATOR", "STAFF"],
    [null, "STAFF"],
  ])("role %s names via %s", (role, via) => {
    expect(auditActorOf({ sub: "u-1", role }).via).toBe(via);
  });
  it("an explicit via wins; no user is SYSTEM", () => {
    expect(auditActorOf({ sub: "u-1", role: "DRIVER" }, "IMPORT").via).toBe("IMPORT");
    expect(auditActorOf(null).via).toBe("SYSTEM");
  });
});
