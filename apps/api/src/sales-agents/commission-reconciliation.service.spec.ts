// @LeaderCron wraps the job in an advisory lock; no DB here, so a pass-through.
jest.mock("../common/db-locks", () => ({
  withAdvisoryLock: async (_opts: unknown, fn: () => Promise<unknown>) => ({
    acquired: true,
    value: await fn(),
  }),
  LockTimeoutError: class extends Error {},
  LockUnavailableError: class extends Error {},
}));

import { Test } from "@nestjs/testing";
import { EntitlementsService } from "../billing/entitlements.service";
import { PrismaService } from "../prisma/prisma.service";
import { TenantContextService } from "../tenant/tenant-context.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { CommissionEngineService } from "./commission-engine.service";
import { CommissionReconciliationService } from "./commission-reconciliation.service";

it("reconciles the second business after the first one's read throws (W-3672)", async () => {
  const prisma = createMockPrisma();
  prisma.tenant.findMany.mockResolvedValue([{ id: "t1" }, { id: "t2" }]);
  prisma.invoice.findMany
    .mockRejectedValueOnce(new Error("connection lost"))
    .mockResolvedValue([{ id: "inv-2" }]);
  const syncInvoiceCommissionSafe = jest.fn().mockResolvedValue(undefined);
  const mod = await Test.createTestingModule({
    providers: [
      CommissionReconciliationService,
      TenantContextService,
      { provide: PrismaService, useValue: prisma },
      { provide: EntitlementsService, useValue: { hasFlag: async () => true } },
      { provide: CommissionEngineService, useValue: { syncInvoiceCommissionSafe } },
    ],
  }).compile();
  await mod.get(CommissionReconciliationService).reconcileCommissions();
  expect(syncInvoiceCommissionSafe.mock.calls).toEqual([["inv-2"]]);
});
