/** Row 556 / SA-970 §2.3 - the interceptor puts the impersonating admin in the request context. */
import { lastValueFrom, of } from "rxjs";
import { currentImpersonatedBy, currentRequestUserId } from "./impersonation-context";
import { requestAuditActor } from "../audit/request-actor";
import { TenantContextService } from "./tenant-context.service";
import { TenantInterceptor } from "./tenant.interceptor";

const run = (user: Record<string, unknown> | undefined) => {
  const interceptor = new TenantInterceptor(new TenantContextService());
  const ctx: any = { switchToHttp: () => ({ getRequest: () => ({ user }) }) };
  const handler: any = { handle: () => of(currentImpersonatedBy()) };
  return lastValueFrom(interceptor.intercept(ctx, handler));
};

describe("TenantInterceptor impersonation context", () => {
  it("exposes impersonatedBy for an impersonation token", async () => {
    expect(await run({ tenantId: "t1", impersonatedBy: "sa-1" })).toBe("sa-1");
  });
  it("is null for a normal user and outside a request", async () => {
    expect(await run({ tenantId: "t1" })).toBeNull();
    expect(currentImpersonatedBy()).toBeNull();
  });
  it("W-1504 PR-5b: exposes the signed-in user (sub) for the audit writers, null outside a request", async () => {
    const interceptor = new TenantInterceptor(new TenantContextService());
    const ctx: any = {
      switchToHttp: () => ({ getRequest: () => ({ user: { tenantId: "t1", sub: "u-1" } }) }),
    };
    const handler: any = { handle: () => of(currentRequestUserId()) };
    expect(await lastValueFrom(interceptor.intercept(ctx, handler))).toBe("u-1");
    expect(currentRequestUserId()).toBeNull();
  });

  it("R-597: a platform admin's own token reaches the audit writers as support (the role is in the context)", async () => {
    const ctx: any = {
      switchToHttp: () => ({
        getRequest: () => ({ user: { tenantId: "t1", sub: "pa-1", role: "SUPER_ADMIN" } }),
      }),
    };
    const handler: any = { handle: () => of(requestAuditActor()) };
    const actor = await lastValueFrom(
      new TenantInterceptor(new TenantContextService()).intercept(ctx, handler),
    );
    expect(actor).toEqual({ userId: null, impersonatedBy: "pa-1", via: "STAFF" });
  });
});
