jest.mock("../invoices/invoices.service", () => ({
  InvoicesService: jest.fn().mockImplementation(() => ({})),
}));
jest.mock("../notifications/notifications.service", () => ({
  NotificationsService: jest.fn().mockImplementation(() => ({})),
}));

import { OrdersService } from "./orders.service";

/** W-3138: staff read which lines something was credited or returned on; a customer and a driver never do. */
const line = (n: number) => ({
  id: `l${n}`,
  productId: `p${n}`,
  qty: 1,
  status: "PENDING",
  product: {
    id: `p${n}`,
    name: `F${n}`,
    parentProductId: "fam",
    parent: { name: "Cola", tenantId: "t-1" },
  },
});

async function read(role: string) {
  const none = async () => [];
  const db = {
    order: {
      findUnique: async () => ({
        id: "o-1",
        status: "PENDING",
        customerId: "c-1",
        routeRun: { status: "PLANNED", driverId: "d-1" },
        lineItems: [line(1), line(2)],
        invoices: [],
      }),
    },
    customer: { findFirst: async () => ({ id: "c-1" }) },
    driver: { findFirst: async () => ({ id: "d-1" }) },
    invoice: { findMany: none },
    invoiceItem: { findMany: none },
    creditNote: { findMany: none },
    returnItem: { findMany: none },
    return: { findMany: async () => [{ items: [{ productId: "p2", qty: 1 }] }] },
    productPackChange: { findMany: none },
    auditLog: { findMany: none, findFirst: async () => null },
    orderRevision: { findFirst: async () => null },
  };
  const service = Object.assign(Object.create(OrdersService.prototype), {
    prisma: { forTenant: () => db, getTenantId: () => "t-1" },
  }) as OrdersService;
  return service.findOne("o-1", { sub: "u-1", role, status: "ACTIVE" } as never);
}

describe("OrdersService.findOne creditedLineIds", () => {
  it.each(["OPERATOR", "TENANT_ADMIN"])("%s reads the returned line", async (role) => {
    expect(await read(role)).toMatchObject({ creditedLineIds: ["l2"] });
  });

  it.each(["CUSTOMER", "DRIVER"])("%s never reads it", async (role) => {
    expect(await read(role)).not.toHaveProperty("creditedLineIds");
  });
});
