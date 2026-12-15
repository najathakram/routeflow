import { UserRole } from "@prisma/client";
import { ProductsController } from "./products.controller";
import { ProductsService } from "./products.service";

/** W-2207: product reads follow the shared cost rule (maySeeCost), nulls never zeros. */
const cost = { averageCost: "4.5000", standardCost: "4.0000" };
const row = () => ({
  id: "p1",
  pricePerUnit: "9.00",
  unitsPerBox: 12,
  ...cost,
  parent: { id: "p0", ...cost },
  variants: [{ id: "v1", pricePerUnit: "9.00", ...cost }],
});

function build(role: UserRole, denied: string[] | Error) {
  const prisma = {} as never;
  const svc = Object.create(ProductsService.prototype) as ProductsService;
  Object.assign(svc, {
    prisma,
    logger: { warn: jest.fn() },
    findAll: jest.fn().mockResolvedValue({ data: [row()], meta: { total: 1 } }),
    findOne: jest.fn().mockResolvedValue(row()),
    create: jest.fn().mockResolvedValue(row()),
    update: jest.fn().mockResolvedValue(row()),
    remove: jest.fn().mockResolvedValue(row()),
    findByBarcode: jest.fn().mockResolvedValue({ ...row(), scanMatch: "barcode" }),
  });
  jest
    .spyOn(require("../auth/permissions/operator-denied-groups"), "operatorDeniedGroups")
    .mockImplementation(async () => {
      if (denied instanceof Error) throw denied;
      return denied;
    });
  const ctl = new ProductsController(svc, {} as never, {} as never);
  return { ctl, user: { role, sub: "u1", tenantId: "t1" } as never };
}

const shapes = async (ctl: ProductsController, user: never) => [
  (await ctl.findAll({} as never, user)).data[0],
  await ctl.findOne("p1", user),
  await ctl.findByBarcode("123", user),
];

describe("product reads and the cost rule (W-2207)", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    ["driver", UserRole.DRIVER, []],
    ["operator with PRICING denied", UserRole.OPERATOR, ["PRICING"]],
  ])("%s gets null cost on row, parent and variants; prices stay", async (_n, role, denied) => {
    const { ctl, user } = build(role, denied);
    for (const p of await shapes(ctl, user)) {
      expect(p.averageCost).toBeNull();
      expect(p.standardCost).toBeNull();
      expect(p.parent.averageCost).toBeNull();
      expect(p.variants[0].standardCost).toBeNull();
      expect(p.pricePerUnit).toBe("9.00");
      expect(p.unitsPerBox).toBe(12);
    }
  });

  it.each([
    ["admin", UserRole.TENANT_ADMIN, []],
    ["operator with PRICING", UserRole.OPERATOR, []],
  ])("%s sees the figures", async (_n, role, denied) => {
    const { ctl, user } = build(role, denied);
    for (const p of await shapes(ctl, user)) {
      expect(p.averageCost).toBe("4.5000");
      expect(p.variants[0].averageCost).toBe("4.5000");
    }
  });

  it("fails closed when the deny list cannot be read", async () => {
    const { ctl, user } = build(UserRole.OPERATOR, new Error("db down"));
    for (const p of await shapes(ctl, user)) expect(p.averageCost).toBeNull();
  });

  const writes = async (ctl: ProductsController, user: never) => [
    await ctl.create({} as never, user),
    await ctl.update("p1", {} as never, user),
    await ctl.remove("p1", undefined, user),
  ];

  it("write responses (create, update, remove) hide cost from an operator without PRICING", async () => {
    const { ctl, user } = build(UserRole.OPERATOR, ["PRICING"]);
    for (const p of await writes(ctl, user)) {
      expect(p.averageCost).toBeNull();
      expect(p.standardCost).toBeNull();
      expect(p.parent.averageCost).toBeNull();
      expect(p.variants[0].averageCost).toBeNull();
      expect(p.pricePerUnit).toBe("9.00");
    }
  });

  it("write responses keep cost for an admin", async () => {
    const { ctl, user } = build(UserRole.TENANT_ADMIN, []);
    for (const p of await writes(ctl, user)) expect(p.averageCost).toBe("4.5000");
  });
});
