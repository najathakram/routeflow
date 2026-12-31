/** W-3037: a new customer's sales agent starts on the business's day, so that day's invoice gets them. */
import { Test } from "@nestjs/testing";
import { CustomersService } from "./customers.service";
import { PrismaService } from "../prisma/prisma.service";
import { MeterService } from "../billing/meter.service";
import { createMockPrisma } from "../testing/prisma-mock";

// W-3827: the number itself is proved on a real database (customers/customer-number.db.spec.ts)
jest.mock("./customer-number", () => ({
  ...jest.requireActual("./customer-number"),
  nextCustomerNumber: async () => "1001",
}));

afterEach(() => jest.useRealTimers());

it("8 PM in Chicago: the assignment starts on Dec 25, not at the moment", async () => {
  jest
    .useFakeTimers({ doNotFake: ["nextTick", "setImmediate"] })
    .setSystemTime(new Date("2026-12-26T02:00:00.000Z"));
  const prisma = createMockPrisma();
  const create = jest.fn();
  Object.assign(prisma.forTenant(), {
    salesAgent: { findFirst: jest.fn().mockResolvedValue({ id: "a1" }) },
    agentAssignment: { create },
    tenantSubscription: { findUnique: jest.fn().mockResolvedValue(null), upsert: jest.fn() },
  });
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: "America/Chicago" });
  prisma.user.create.mockResolvedValue({ id: "u1", username: "acme", email: "placeholder" });
  prisma.customer.create.mockResolvedValue({ id: "c1" });
  const module = await Test.createTestingModule({
    providers: [CustomersService, { provide: PrismaService, useValue: prisma }],
  })
    .useMocker((token) =>
      token === MeterService
        ? { read: jest.fn().mockResolvedValue({ used: 0, included: null }) }
        : {},
    )
    .compile();

  await module.get(CustomersService).create({
    username: "acme",
    businessName: "Acme",
    contactName: "Jane",
    salesAgentId: "a1",
  } as any);

  expect(create.mock.calls[0][0].data.effectiveFrom).toEqual(new Date("2026-12-25T00:00:00.000Z"));
});
