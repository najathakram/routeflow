/** W-1504 PR-5b: the actor of a row written deep in a service comes from the request context, never a guess. */
import { runWithImpersonation } from "../tenant/impersonation-context";
import { requestAuditActor } from "./request-actor";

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

  it("a request with no user (a public route) is SYSTEM, with any impersonator kept", () => {
    expect(runWithImpersonation(null, () => requestAuditActor())).toEqual({
      userId: null,
      impersonatedBy: null,
      via: "SYSTEM",
    });
  });
});
