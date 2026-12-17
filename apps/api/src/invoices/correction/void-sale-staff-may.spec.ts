import { Test } from "@nestjs/testing";
import { ForbiddenException } from "@nestjs/common";
import { PrismaService } from "../../prisma/prisma.service";
import { createMockPrisma } from "../../testing/prisma-mock";
import { voidSale, type VoidSaleDeps } from "./void-sale";

/**
 * W-2292: the invoice-side sale void checks the void permission (VOID_SALE) on a till invoice, as every other path that
 * voids a till sale does. The check runs before any read, so a refused operator reads and writes nothing.
 */
const operator = { sub: "op-1", role: "OPERATOR", tenantId: "t-1" } as never;
const admin = { sub: "ad-1", role: "TENANT_ADMIN", tenantId: "t-1" } as never;
const REACHED = new Error("reached the sale test");

describe("voidSale: a till invoice needs VOID_SALE (W-2292)", () => {
  let prisma: ReturnType<typeof createMockPrisma>;
  let deps: VoidSaleDeps;
  let findOne: jest.Mock;
  let cancelOrderInTx: jest.Mock;
  let idem: Record<"acquireLock" | "check" | "saveOrThrow" | "hashFor", jest.Mock>;
  let emit: jest.Mock;

  beforeEach(async () => {
    const mod = await Test.createTestingModule({
      providers: [{ provide: PrismaService, useValue: createMockPrisma() }],
    }).compile();
    prisma = mod.get(PrismaService) as never;
    findOne = jest.fn().mockRejectedValue(REACHED); // a call that gets past the door stops here
    cancelOrderInTx = jest.fn();
    emit = jest.fn();
    idem = {
      acquireLock: jest.fn(),
      check: jest.fn().mockResolvedValue({ voided: true }),
      saveOrThrow: jest.fn(),
      hashFor: jest.fn().mockReturnValue("h"),
    };
    deps = {
      prisma: prisma as never,
      featureConfig: {} as never,
      orders: { cancelOrderInTx },
      invoices: { findOne },
      gateway: { emitOrderStatusChanged: emit },
      idempotency: idem,
    } as VoidSaleDeps;
  });

  const till = (o: Record<string, unknown> = { counterSale: true }) =>
    prisma.order.findFirst.mockResolvedValue({ id: "ord-1", registerKey: null, ...o });
  const deny = (groups: string[]) =>
    prisma.user.findFirst.mockResolvedValue({
      deniedPermissionGroups: groups,
      permissionsVersion: 2,
    });
  const run = (user: never, key?: string) =>
    voidSale(deps, "inv-1", { reason: "Rang it twice" } as never, user, key).then(
      () => "ok" as unknown,
      (e: unknown) => e,
    );
  const expectRefusedBeforeAnyRead = async (err: unknown) => {
    expect(err).toBeInstanceOf(ForbiddenException);
    expect((err as ForbiddenException).getResponse()).toMatchObject({
      code: "PERMISSION_DENIED",
      groups: ["ORDERS"],
    });
    expect(findOne).not.toHaveBeenCalled();
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
    expect(cancelOrderInTx).not.toHaveBeenCalled();
    expect(idem.acquireLock).not.toHaveBeenCalled();
    expect(idem.saveOrThrow).not.toHaveBeenCalled();
    expect(emit).not.toHaveBeenCalled();
  };

  it("T1 an operator with Selling & orders off is refused a counter-sale void before any read", async () => {
    till();
    deny(["ORDERS"]);
    await expectRefusedBeforeAnyRead(await run(operator));
  });

  it("T2 the same refusal for a PICKUP order that is not a counter sale", async () => {
    till({ counterSale: false, fulfillPath: "PICKUP" });
    deny(["ORDERS"]);
    await expectRefusedBeforeAnyRead(await run(operator));
  });

  it("T3 a refused operator's keyed retry of an already voided sale gets 403, not the replay", async () => {
    till();
    deny(["ORDERS"]);
    findOne.mockResolvedValue({ id: "inv-1", status: "VOID", orderId: "ord-1" });
    await expectRefusedBeforeAnyRead(await run(operator, "key-1"));
    expect(idem.check).not.toHaveBeenCalled();
  });

  it("T4 a till invoice with no principal is refused", async () => {
    till();
    const err = await run(undefined as never);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(findOne).not.toHaveBeenCalled();
    expect(prisma.tenantTransaction).not.toHaveBeenCalled();
  });

  // Guards: green before and after the fix.
  it("G1 an operator with only Pricing off reaches the sale test", async () => {
    till();
    deny(["PRICING"]);
    expect(await run(operator)).toBe(REACHED);
    expect(findOne).toHaveBeenCalled();
  });

  it("G2 a tenant admin with every group off reaches the sale test", async () => {
    till();
    deny(["ORDERS", "PRICING", "FINANCE"]);
    expect(await run(admin)).toBe(REACHED);
    expect(findOne).toHaveBeenCalled();
  });

  it("G3 an ordinary (non-till) invoice is not judged for an operator with Selling & orders off", async () => {
    prisma.order.findFirst.mockResolvedValue({
      id: "ord-1",
      counterSale: false,
      fulfillPath: "DELIVERY",
    });
    deny(["ORDERS"]);
    expect(await run(operator)).toBe(REACHED);
    expect(findOne).toHaveBeenCalled();
    expect(prisma.user.findFirst).not.toHaveBeenCalled();
  });
});
