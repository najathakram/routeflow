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

  it("W-3683: the ask writes no audit row, staff or portal", async () => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const i = new AuditInterceptor(audit as any);
    for (const base of ["/api/v1/orders", "/api/v1/buyer/orders"]) {
      i.intercept(
        makeCtx(mk("POST", `${base}/o-1/items/total`, `${base}/:id/items/total`)),
        next(),
      );
      i.intercept(makeCtx(mk("PATCH", `${base}/o-1/items`, `${base}/:id/items`)), next());
      i.intercept(makeCtx(mk("POST", `${base}/o-1/items/x`, `${base}/:id/items/x`)), next());
    }
    await flush();
    expect(audit.log.mock.calls.map((c) => c[0].action)).toEqual([
      "PATCH /orders/:id/items",
      "POST /orders/:id/items/x",
      "PATCH /buyer/orders/:id/items",
      "POST /buyer/orders/:id/items/x",
    ]);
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

/**
 * B1659 C1b (R-1600): `PATCH /orders/:id/items` with `invoiceUpdate.dryRun === true` is a dry run: the edit rolls
 * back and nothing is written, so a generic mutation row would record an edit that never happened.
 */
describe("AuditInterceptor: a dry-run order edit writes no generic row", () => {
  const makeCtx = (req: unknown) => ({ switchToHttp: () => ({ getRequest: () => req }) }) as any;
  const next = () => ({ handle: jest.fn().mockReturnValue("handled") });
  const flush = () => new Promise((r) => setImmediate(r));
  const patch = (
    body: unknown,
    url = "/api/v1/orders/o-1/items",
    tpl = "/api/v1/orders/:id/items",
  ) => ({
    method: "PATCH",
    url,
    route: { path: tpl },
    body,
    ip: "203.0.113.9",
    headers: {},
    socket: {},
    user: { sub: "u1", tenantId: "t1" },
  });
  const run = async (reqs: unknown[]) => {
    const audit = { log: jest.fn().mockResolvedValue(undefined) };
    const i = new AuditInterceptor(audit as any);
    for (const r of reqs) expect(i.intercept(makeCtx(r), next())).toBe("handled");
    await flush();
    return audit.log.mock.calls.map((c) => c[0].action);
  };

  it("a dry run (strict boolean true) logs 0 rows and the handler still runs", async () => {
    expect(await run([patch({ invoiceUpdate: { invoiceId: "i1", dryRun: true } })])).toEqual([]);
  });

  it("a real save still logs 1 row", async () => {
    expect(await run([patch({ invoiceUpdate: { invoiceId: "i1", dryRun: false } })])).toEqual([
      "PATCH /orders/:id/items",
    ]);
    expect(await run([patch({ invoiceUpdate: { invoiceId: "i1" } })])).toEqual([
      "PATCH /orders/:id/items",
    ]);
    expect(await run([patch({ items: [] })])).toEqual(["PATCH /orders/:id/items"]);
    expect(await run([patch(undefined)])).toEqual(["PATCH /orders/:id/items"]);
  });

  it("W-3747: a return's preview (previewReturn: true) logs nothing; the save itself does", async () => {
    const inlineReturn = { items: [], returnKey: "k" };
    expect(await run([patch({ inlineReturn, previewReturn: true })])).toEqual([]);
    expect(await run([patch({ inlineReturn })])).toHaveLength(1);
    expect(await run([patch({ inlineReturn, previewReturn: "true" })])).toHaveLength(1);
  });

  it("a truthy non-boolean dryRun still logs (strict true only)", async () => {
    expect(
      await run([
        patch({ invoiceUpdate: { invoiceId: "i1", dryRun: "true" } }),
        patch({ invoiceUpdate: { invoiceId: "i1", dryRun: 1 } }),
        patch({ invoiceUpdate: "dryRun" }),
        patch({ dryRun: true }),
      ]),
    ).toEqual([
      "PATCH /orders/:id/items",
      "PATCH /orders/:id/items",
      "PATCH /orders/:id/items",
      "PATCH /orders/:id/items",
    ]);
  });

  it("only that exact path: look-alikes with a dry-run body keep their row", async () => {
    const body = { invoiceUpdate: { invoiceId: "i1", dryRun: true } };
    expect(
      await run([
        patch(body, "/api/v1/orders/o-1", "/api/v1/orders/:id"),
        patch(body, "/api/v1/orders/o-1/items/x", "/api/v1/orders/:id/items/x"),
        patch(body, "/api/v1/invoices/i-1/items", "/api/v1/invoices/:id/items"),
        { ...patch(body), method: "POST" },
      ]),
    ).toEqual([
      "PATCH /orders/:id",
      "PATCH /orders/:id/items/x",
      "PATCH /invoices/:id/items",
      "POST /orders/:id/items",
    ]);
  });
});
