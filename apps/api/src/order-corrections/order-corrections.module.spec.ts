import "reflect-metadata";
import { Test } from "@nestjs/testing";
import { ModulesContainer } from "@nestjs/core";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { OrderCorrectionsModule } from "./order-corrections.module";
import { ensureScriptEnv } from "./order-corrections.runner";
import { OrderCorrectionsService, silentSocketServer } from "./order-corrections.service";

const prismaStub = {
  $connect: jest.fn().mockResolvedValue(undefined),
  $disconnect: jest.fn().mockResolvedValue(undefined),
  $on: jest.fn(),
  $transaction: jest.fn(),
  getTenantId: jest.fn().mockReturnValue(null),
};

describe("OrderCorrectionsModule (script-only graph)", () => {
  it("resolves the service without AppModule, ScheduleModule, BullModule or ThrottlerModule", async () => {
    process.env.JWT_SECRET = "test-only-order-corrections-module-secret-0123456789abcdef";
    process.env.JWT_REFRESH_SECRET = "test-only-order-corrections-module-refresh-0123456789abcdef";
    const moduleRef = await Test.createTestingModule({ imports: [OrderCorrectionsModule] })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .compile();
    expect(moduleRef.get(OrderCorrectionsService)).toBeInstanceOf(OrderCorrectionsService);
    const names = new Set(
      [...moduleRef.get(ModulesContainer).values()].map((m) => m.metatype?.name),
    );
    for (const banned of ["AppModule", "ScheduleModule", "BullModule", "ThrottlerModule"])
      expect(names.has(banned)).toBe(false);
    await moduleRef.close();
  }, 60000);

  it("gives the gateway a silent server when there is none, so a post-commit emit cannot throw after a write", async () => {
    process.env.JWT_SECRET = "test-only-order-corrections-module-secret-0123456789abcdef";
    process.env.JWT_REFRESH_SECRET = "test-only-order-corrections-module-refresh-0123456789abcdef";
    const moduleRef = await Test.createTestingModule({ imports: [OrderCorrectionsModule] })
      .overrideProvider(PrismaService)
      .useValue(prismaStub)
      .compile();
    await moduleRef.init();
    const gateway = moduleRef.get(RouteFlowGateway);
    expect(() =>
      gateway.emitInvoiceUpdated("t", {
        invoiceId: "i",
        invoiceNumber: "n",
        customerId: "c",
        status: "SENT",
        total: 1,
      } as never),
    ).not.toThrow();
    await moduleRef.close();
  }, 60000);

  it("silentSocketServer answers every chained call with itself and is never thenable", () => {
    const s = silentSocketServer() as any;
    expect(s.to("room").to("other").emit("x", { a: 1 })).toBe(s);
    expect(s.then).toBeUndefined();
  });

  it("boots from a bare environment (no JWT secret) once the runner has filled the script env", () => {
    const env: NodeJS.ProcessEnv = {};
    ensureScriptEnv(env);
    expect(env.JWT_SECRET).toHaveLength(64);
    expect(env.JWT_REFRESH_SECRET).toHaveLength(64);
    const kept: NodeJS.ProcessEnv = { JWT_SECRET: "keep" };
    ensureScriptEnv(kept);
    expect(kept.JWT_SECRET).toBe("keep");
  });
});
