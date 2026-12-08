/**
 * B1660 PR-2a (test 17): the staff undo routes refuse CUSTOMER and DRIVER (RolesGuard false = 403), carry the ORDERS and
 * FINANCE pair and no add-on gate; the old POST /returns/:id/cancel keeps refusing a REFUNDED return, for a CUSTOMER and
 * an OPERATOR alike, with its message unchanged.
 */
import { BadRequestException, type ExecutionContext } from "@nestjs/common";
import { Reflector } from "@nestjs/core";
import { Test } from "@nestjs/testing";
import { UserRole } from "@prisma/client";
import { RolesGuard } from "../auth/guards/roles.guard";
import { PERMISSION_KEY } from "../auth/permissions/permission.decorators";
import { REQUIRE_ADDON_KEY } from "../billing/require-addon.decorator";
import { ReturnsController } from "./returns.controller";
import { ReturnsService } from "./returns.service";
import { PrismaService } from "../prisma/prisma.service";
import { RouteFlowGateway } from "../gateways/routeflow.gateway";
import { RegulatedLedgerService } from "../regulated/regulated-ledger.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { NumberingService } from "../import/numbering.service";
import { createMockPrisma } from "../testing/prisma-mock";

const handlers = ["undo", "undoPreview"] as const;
const contextFor = (handler: string, role: UserRole) =>
  ({
    getHandler: () => (ReturnsController.prototype as any)[handler],
    getClass: () => ReturnsController,
    switchToHttp: () => ({ getRequest: () => ({ user: { sub: "u-1", role, tenantId: "t-1" } }) }),
  }) as unknown as ExecutionContext;

describe("B1660 PR-2a: the STANDARD undo routes", () => {
  const guard = new RolesGuard(new Reflector());

  it.each(handlers)("%s: CUSTOMER and DRIVER are refused; OPERATOR and TENANT_ADMIN pass", (h) => {
    expect(guard.canActivate(contextFor(h, UserRole.CUSTOMER))).toBe(false);
    expect(guard.canActivate(contextFor(h, UserRole.DRIVER))).toBe(false);
    expect(guard.canActivate(contextFor(h, UserRole.OPERATOR))).toBe(true);
    expect(guard.canActivate(contextFor(h, UserRole.TENANT_ADMIN))).toBe(true);
  });

  it.each(handlers)(
    "%s: ORDERS and FINANCE, and no add-on gate (owner: Undo is never gated)",
    (h) => {
      const fn = (ReturnsController.prototype as any)[h];
      expect(Reflect.getMetadata(PERMISSION_KEY, fn)).toEqual(["ORDERS", "FINANCE"]);
      expect(Reflect.getMetadata(REQUIRE_ADDON_KEY, fn)).toBeUndefined();
    },
  );
});

describe("B1660 PR-2a guard: the old cancel still refuses a REFUNDED return", () => {
  let service: ReturnsService;
  let prisma: ReturnType<typeof createMockPrisma>;

  beforeEach(async () => {
    prisma = createMockPrisma();
    const mod = await Test.createTestingModule({
      providers: [
        ReturnsService,
        { provide: PrismaService, useValue: prisma },
        { provide: RouteFlowGateway, useValue: {} },
        { provide: RegulatedLedgerService, useValue: {} },
        { provide: CreditNotesService, useValue: {} },
        { provide: NumberingService, useValue: {} },
      ],
    }).compile();
    service = mod.get(ReturnsService);
    const db = prisma.forTenant() as any;
    db.return.findUnique.mockResolvedValue({
      id: "ret-1",
      kind: "STANDARD",
      status: "REFUNDED",
      customerId: "cust-1",
      items: [],
    });
    db.customer.findFirst.mockResolvedValue({ id: "cust-1" });
  });

  it.each(["CUSTOMER", "OPERATOR"])(
    "%s gets 400 'Refunded returns cannot be cancelled' and no transaction",
    async (role) => {
      const err = await service.cancel("ret-1", { sub: "u-1", role, tenantId: "t-1" } as any).then(
        () => undefined,
        (e) => e,
      );
      expect(err).toBeInstanceOf(BadRequestException);
      expect(err.message).toBe("Refunded returns cannot be cancelled");
      expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    },
  );
});
