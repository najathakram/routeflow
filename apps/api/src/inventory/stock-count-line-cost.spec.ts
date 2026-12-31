import { UserRole } from "@prisma/client";
import { buildCountUnitWorld, CountUnitWorld, D, pid } from "./testing/count-unit-harness";

/** W-3821: a page that was given no cost cannot wipe the one stored on a count line by saving a quantity. */
jest.mock("../common/db-locks", () => ({
  ...jest.requireActual("../common/db-locks"),
  withAdvisoryLock: jest.fn(),
}));

describe("upsertStockCountLine and the stored cost", () => {
  let w: CountUnitWorld;
  let stored: Record<string, unknown>;

  /** Saves through the real service onto one stored line; answers the cost it then holds. */
  const save = async (denied: string[] | "unreadable" | "admin", dto: Record<string, unknown>) => {
    w.prisma.user.findFirst.mockImplementation(async () => {
      if (denied === "unreadable") throw new Error("down");
      return { deniedPermissionGroups: denied, permissionsVersion: 1 };
    });
    const role = denied === "admin" ? UserRole.TENANT_ADMIN : UserRole.OPERATOR;
    await w.service.upsertStockCountLine("sess-1", { productId: pid(1), ...dto } as never, {
      sub: "u-1",
      tenantId: "t1",
      role,
    });
    return stored.unitCostOverride == null ? null : Number(stored.unitCostOverride);
  };

  beforeEach(async () => {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    w = await buildCountUnitWorld(require("../common/db-locks").withAdvisoryLock);
    w.seed([pid(1)], 100);
    stored = {
      id: "line-1",
      sessionId: "sess-1",
      productId: pid(1),
      mode: "REPLACE",
      countedQty: D(100),
      expectedQty: D(100),
      boxes: null,
      pieces: null,
      unitCostOverride: D("4.10"),
    };
    w.prisma.stockCountSession.findFirst.mockResolvedValue({
      id: "sess-1",
      status: "OPEN",
      startedAt: new Date("2026-10-01T00:00:00Z"),
    });
    w.prisma.stockMovement.findFirst.mockResolvedValue(null);
    w.prisma.stockCountLine.findUnique.mockImplementation(async () => stored);
    w.prisma.stockCountLine.update.mockImplementation(async ({ data }: any) =>
      Object.assign(stored, data),
    );
  });

  describe.each([
    ["without Pricing", ["PRICING"]],
    ["whose rights cannot be read", "unreadable"],
  ] as [string, string[] | "unreadable"][])("staff %s", (_n, who) => {
    it.each([
      ["a quantity", { countedQty: 7 }, 4.1],
      ["a mode", { countedQty: 100, mode: "ADD" }, 4.1],
      ["a scan", { countedQty: 1, increment: true }, 4.1],
      [
        "a quantity with a bare null, as an older page sends it",
        { countedQty: 7, unitCostOverride: null },
        4.1,
      ],
      ["a typed cost", { countedQty: 7, unitCostOverride: 5 }, 5],
      ["an emptied cost", { countedQty: 7, unitCostOverride: null, clearUnitCost: true }, null],
    ])("saves %s", async (_name, dto, cost) => {
      expect(await save(who, dto)).toBe(cost);
      if ("countedQty" in dto && !("increment" in dto))
        expect(Number(stored.countedQty)).toBe(dto.countedQty);
    });

    it("types a cost, then clears it", async () => {
      expect(await save(who, { countedQty: 7, unitCostOverride: 5 })).toBe(5);
      expect(
        await save(who, { countedQty: 7, unitCostOverride: null, clearUnitCost: true }),
      ).toBeNull();
    });
  });

  it.each([
    ["an admin", "admin"],
    ["staff with Pricing", []],
  ] as [string, string[] | "admin"][])("%s: a bare null clears as before", async (_n, who) => {
    expect(await save(who, { countedQty: 7, unitCostOverride: null })).toBeNull();
  });

  it("the rights are read only when a bare null arrives", async () => {
    await save(["PRICING"], { countedQty: 7 });
    await save(["PRICING"], { countedQty: 7, unitCostOverride: 5 });
    expect(w.prisma.user.findFirst).not.toHaveBeenCalled();
  });
});
