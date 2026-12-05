/**
 * Security test — F9-006: the audit interceptor logged the LEFTMOST
 * X-Forwarded-For entry, which a client can spoof by prepending a fake value,
 * poisoning the audit trail's source IP. It now uses Express's trust-proxy-aware
 * `req.ip` (trust proxy = 2 is set in main.ts), which strips the trusted proxy
 * hops from the RIGHT to resolve the real client IP.
 */
import { AuditInterceptor } from "./audit.interceptor";

describe("AuditInterceptor — F9-006 spoof-resistant client IP", () => {
  const makeCtx = (req: any) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as any;
  const nextHandler = () => ({ handle: jest.fn().mockReturnValue("handled") });

  it("logs req.ip (trust-proxy client IP), NOT the spoofable leftmost X-Forwarded-For", async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = {
      method: "POST",
      url: "/api/v1/orders",
      path: "/orders",
      ip: "203.0.113.9", // Express-resolved real client IP (trust proxy = 2)
      // Attacker prepended "1.2.3.4" — the leftmost entry the OLD code trusted.
      headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.9, 10.0.0.1" },
      socket: { remoteAddress: "10.0.0.1" },
      user: { sub: "u1", tenantId: "t1" },
    };
    const next = nextHandler();

    expect(interceptor.intercept(makeCtx(req), next)).toBe("handled");
    // Flush the fire-and-forget setImmediate log.
    await new Promise((r) => setImmediate(r));

    expect(auditService.log).toHaveBeenCalledWith(expect.objectContaining({ ip: "203.0.113.9" }));
    expect(auditService.log).not.toHaveBeenCalledWith(expect.objectContaining({ ip: "1.2.3.4" }));
  });

  it("does not audit non-mutation (GET) requests", () => {
    const auditService = { log: jest.fn() };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = { method: "GET", url: "/api/v1/orders", headers: {}, socket: {} };
    interceptor.intercept(makeCtx(req), nextHandler());
    expect(auditService.log).not.toHaveBeenCalled();
  });

  it("REG-B165 forwards req.user.impersonatedBy into the audit row (who really wrote)", async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = {
      method: "POST",
      url: "/api/v1/orders",
      ip: "203.0.113.9",
      headers: {},
      socket: {},
      user: { sub: "ta1", tenantId: "t1", impersonatedBy: "sa1" },
    };
    interceptor.intercept(makeCtx(req), nextHandler());
    await new Promise((r) => setImmediate(r));
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "ta1", tenantId: "t1", impersonatedBy: "sa1" }),
    );
  });

  it("REG-B165 a plain (non-impersonated) user is stamped impersonatedBy: null", async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = {
      method: "PATCH",
      url: "/api/v1/orders/o1",
      ip: "203.0.113.9",
      headers: {},
      socket: {},
      user: { sub: "u1", tenantId: "t1" },
    };
    interceptor.intercept(makeCtx(req), nextHandler());
    await new Promise((r) => setImmediate(r));
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ impersonatedBy: null }),
    );
  });

  it("R-597: a platform admin acting directly is recorded as support (userId null, impersonatedBy the admin)", async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = {
      method: "PATCH",
      url: "/api/v1/users/u-9/status",
      ip: "203.0.113.9",
      headers: {},
      socket: {},
      user: { sub: "pa-1", tenantId: "t1", role: "SUPER_ADMIN" },
    };
    interceptor.intercept(makeCtx(req), nextHandler());
    await new Promise((r) => setImmediate(r));
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: null, tenantId: "t1", impersonatedBy: "pa-1" }),
    );
  });

  it("R-636 follow-up: a platform admin's backoffice row (no tenant) keeps userId = the admin, as before", async () => {
    const auditService = { log: jest.fn().mockResolvedValue(undefined) };
    const interceptor = new AuditInterceptor(auditService as any);
    const req = {
      method: "PATCH",
      url: "/api/v1/platform-admin/tenants/t-9/status",
      ip: "203.0.113.9",
      headers: {},
      socket: {},
      user: { sub: "pa-1", tenantId: null, role: "SUPER_ADMIN" },
    };
    interceptor.intercept(makeCtx(req), nextHandler());
    await new Promise((r) => setImmediate(r));
    expect(auditService.log).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "pa-1", tenantId: null, impersonatedBy: null }),
    );
  });
});
