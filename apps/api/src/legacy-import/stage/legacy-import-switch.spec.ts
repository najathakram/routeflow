import "reflect-metadata";
import type { INestApplication } from "@nestjs/common";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { JwtAuthGuard } from "../../auth/guards/jwt-auth.guard";
import { RolesGuard } from "../../auth/guards/roles.guard";
import { listenOnLoopback } from "../../common/testing/listen-loopback";
import { LegacyBatchService } from "./legacy-batch.service";
import { LegacyImportController } from "./legacy-import.controller";
import { LegacyImportSwitchGuard, LEGACY_IMPORT_SWITCH_ENV } from "./legacy-import-switch";

/**
 * SA-1343 (d): the history import is unfinished surface (it cannot post yet), so every route answers 404 until
 * LEGACY_IMPORT_ENABLED="true". Over HTTP, with the real controller and the real guard: with the switch off nothing
 * reaches the service and nothing is written to disk; with it on the routes work as they did.
 */
describe("SA-1343 (d): the history-import routes are behind a default-off switch", () => {
  let app: INestApplication;
  const calls = jest.fn();
  const svc = {
    create: jest.fn(async (...a: unknown[]) => (calls(...a), { id: "b-1" })),
    list: jest.fn(async () => (calls(), [])),
    view: jest.fn(async () => (calls(), { id: "b-1" })),
    addFile: jest.fn(async () => (calls(), { fileId: "f-1" })),
    start: jest.fn(async () => (calls(), { batchId: "b-1", status: "PARSING" })),
    issues: jest.fn(async () => (calls(), { items: [], nextCursor: null })),
    issueCsv: jest.fn(async function* () {
      calls();
      yield "File\r\n";
    }),
    confirm: jest.fn(async () => (calls(), { id: "b-1" })),
    remove: jest.fn(async () => (calls(), { id: "b-1", status: "DISCARDED" })),
  };
  const allow = {
    canActivate: (ctx: any) => {
      ctx.switchToHttp().getRequest().user = { sub: "u1", tenantId: "t1" };
      return true;
    },
  };
  const saved = process.env[LEGACY_IMPORT_SWITCH_ENV];
  const req = () => request(app.getHttpServer());
  const routes: Array<[string, () => request.Test]> = [
    ["POST /batches", () => req().post("/legacy-import/batches").send({})],
    ["GET /batches", () => req().get("/legacy-import/batches")],
    ["GET /batches/:id", () => req().get("/legacy-import/batches/b-1")],
    [
      "POST /batches/:id/files",
      () =>
        req()
          .post("/legacy-import/batches/b-1/files")
          .attach("file", Buffer.from("a,b\r\n1,2\r\n"), "acme.csv"),
    ],
    ["POST /batches/:id/start", () => req().post("/legacy-import/batches/b-1/start")],
    ["GET /batches/:id/issues", () => req().get("/legacy-import/batches/b-1/issues")],
    ["GET /batches/:id/issues.csv", () => req().get("/legacy-import/batches/b-1/issues.csv")],
    ["POST /batches/:id/confirm", () => req().post("/legacy-import/batches/b-1/confirm")],
    ["DELETE /batches/:id", () => req().delete("/legacy-import/batches/b-1")],
  ];

  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [LegacyImportController],
      providers: [LegacyImportSwitchGuard, { provide: LegacyBatchService, useValue: svc }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(allow)
      .overrideGuard(RolesGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = mod.createNestApplication();
    await app.init();
    await listenOnLoopback(app);
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env[LEGACY_IMPORT_SWITCH_ENV];
    else process.env[LEGACY_IMPORT_SWITCH_ENV] = saved;
    await app.close();
  });
  beforeEach(() => calls.mockClear());

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["false", "false"],
    ["1", "1"],
    ["TRUE (only the exact word turns it on)", "TRUE"],
  ])("switch %s: every route is a 404 and no service method runs", async (_l, value) => {
    if (value === undefined) delete process.env[LEGACY_IMPORT_SWITCH_ENV];
    else process.env[LEGACY_IMPORT_SWITCH_ENV] = value;
    for (const [name, call] of routes) {
      // eslint-disable-next-line no-await-in-loop
      const res = await call();
      expect([name, res.status]).toEqual([name, 404]);
    }
    expect(calls).not.toHaveBeenCalled();
  });

  it("switch on: the routes answer as before", async () => {
    process.env[LEGACY_IMPORT_SWITCH_ENV] = "true";
    expect((await req().get("/legacy-import/batches")).status).toBe(200);
    expect((await req().post("/legacy-import/batches").send({})).status).toBe(201);
    expect((await req().get("/legacy-import/batches/b-1")).status).toBe(200);
    expect((await req().post("/legacy-import/batches/b-1/start")).status).toBe(202);
    expect((await req().post("/legacy-import/batches/b-1/confirm")).status).toBe(200);
    expect((await req().delete("/legacy-import/batches/b-1")).status).toBe(200);
    expect((await req().get("/legacy-import/batches/b-1/issues.csv")).status).toBe(200);
    // the upload route and the issues list too: every one of the 9 routes answers with the switch on
    expect((await routes[3][1]()).status).toBe(201);
    expect((await req().get("/legacy-import/batches/b-1/issues")).status).toBe(200);
    expect(calls).toHaveBeenCalledTimes(9);
  });

  it("the switch guard runs before the auth guards, so even an anonymous caller sees a plain 404", () => {
    const guards = Reflect.getMetadata("__guards__", LegacyImportController) as unknown[];
    expect(guards[0]).toBe(LegacyImportSwitchGuard);
  });
});
