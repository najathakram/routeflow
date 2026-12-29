import type { ExecutionContext, INestApplication } from "@nestjs/common";
import { MODULE_METADATA } from "@nestjs/common/constants";
import { Test } from "@nestjs/testing";
import request from "supertest";
import { JwtAuthGuard } from "../auth/guards/jwt-auth.guard";
import { listenOnLoopback } from "../common/testing/listen-loopback";
import { ImportController } from "./import.controller";
import { ImportModule } from "./import.module";
import { ImportService } from "./import.service";

/** W-1504 R9 (#4702 R-588 Q1): the product import hands the token's impersonator to the service, never drops it. */
describe("ImportController.importProducts: the support session reaches the import", () => {
  const build = () => {
    const importService = { importProducts: jest.fn(async () => ({ imported: 0 })) };
    const controller = new ImportController(importService as never, {} as never);
    return { controller, importService };
  };
  const file = { buffer: Buffer.from("Item Name,SKU\n"), originalname: "items.csv" } as never;

  it("a support-run apply passes impersonatedBy with the importing user", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1", impersonatedBy: "sa-1" } as never);
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({
        impersonatedBy: "sa-1",
        fileName: "items.csv",
        allowBackground: true,
      }),
    );
  });

  it("a staff token passes impersonatedBy null", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1" } as never, "true");
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({ impersonatedBy: null, dryRun: true }),
    );
  });

  it("W-3297: the rows chosen as a box cost reach the import", async () => {
    const { controller, importService } = build();
    await controller.importProducts(file, { sub: "user-1" } as never, "true", "3,8");
    expect(importService.importProducts).toHaveBeenCalledWith(
      expect.any(Buffer),
      "user-1",
      expect.objectContaining({ costRows: [3, 8] }),
    );
  });
});

/** W-3471: over HTTP, with every controller of ImportModule and the real RolesGuard; only the sign-in is a stand-in. */
describe("W-3471: import repair routes for a business admin", () => {
  let app: INestApplication;

  beforeAll(async () => {
    const service = Object.fromEntries(
      Object.getOwnPropertyNames(ImportService.prototype)
        .filter((name) => name !== "constructor")
        .map((name) => [name, async () => ({})]),
    );
    const moduleRef = await Test.createTestingModule({
      controllers: Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, ImportModule),
    })
      .useMocker((token) => (token === ImportService ? service : {}))
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest().user = {
            sub: "user-1",
            role: "TENANT_ADMIN",
            tenantId: "tenant-acme",
          };
          return true;
        },
      })
      .compile();
    app = moduleRef.createNestApplication();
    await listenOnLoopback(app);
  });
  afterAll(() => app?.close());

  it.each([
    ["get", "/import/contacts/orphans", 404],
    ["post", "/import/contacts/adopt-orphans", 404],
    ["post", "/import/contacts/mark-supplier-only", 200], // the neighbour stays
  ] as const)("%s %s answers %i", async (method, url, status) => {
    expect((await request(app.getHttpServer())[method](url)).status).toBe(status);
  });
});
