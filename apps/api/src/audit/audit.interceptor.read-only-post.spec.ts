import { AuditInterceptor } from "./audit.interceptor";

/**
 * IF-2p (PR 18): `POST /invoices/:id/edit-preview` is a dry run of the invoice save that writes nothing. A POST only
 * because it carries the edit body; the generic mutation row would record an edit that never happened, once per preview.
 */
describe("AuditInterceptor: a read-only POST (the invoice edit preview) writes no generic row", () => {
  const makeCtx = (req: unknown) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as any;
  const next = () => ({ handle: jest.fn().mockReturnValue("handled") });
  const flush = () => new Promise((r) => setImmediate(r));
  const mk = (method: string, url: string, template: string) => ({
    method,
    url,
    route: { path: template },
    ip: "203.0.113.9",
    headers: {},
    socket: {},
    user: { sub: "u1", tenantId: "t1" },
  });

  it("POST /invoices/:id/edit-preview: no generic row, and the handler still runs", async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const req = mk(
      "POST",
      "/api/v1/invoices/inv-1/edit-preview",
      "/api/v1/invoices/:id/edit-preview",
    );
    expect(new AuditInterceptor(audit as any).intercept(makeCtx(req), next())).toBe("handled");
    await flush();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it("the save and every look-alike keep their row", async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const i = new AuditInterceptor(audit as any);
    i.intercept(makeCtx(mk("PATCH", "/api/v1/invoices/inv-1", "/api/v1/invoices/:id")), next());
    i.intercept(
      makeCtx(mk("POST", "/api/v1/invoices/inv-1/send", "/api/v1/invoices/:id/send")),
      next(),
    );
    i.intercept(
      makeCtx(mk("POST", "/api/v1/orders/o-1/edit-preview", "/api/v1/orders/:id/edit-preview")),
      next(),
    );
    i.intercept(
      makeCtx(
        mk("POST", "/api/v1/invoices/inv-1/edit-preview/x", "/api/v1/invoices/:id/edit-preview/x"),
      ),
      next(),
    );
    await flush();
    expect(audit.log.mock.calls.map((c) => c[0].action)).toEqual([
      "PATCH /invoices/:id",
      "POST /invoices/:id/send",
      "POST /orders/:id/edit-preview",
      "POST /invoices/:id/edit-preview/x",
    ]);
  });
});
