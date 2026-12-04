import { NotFoundException } from "@nestjs/common";
import { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { InvoicesController } from "./invoices.controller";
import { UpdateFromOrderService } from "./update-from-order";

// B1659 PR-C1, C1-17: both routes are staff only (the controller's OPERATOR role; drivers and buyers get a 403 from the
// RolesGuard), and another tenant's invoice id is a 404 before any lock or write.
describe("Update from order routes (B1659 C1-17)", () => {
  const proto = InvoicesController.prototype as any;

  it.each(["updateFromOrderPreview", "updateFromOrder"])("%s is staff only", (method) => {
    const own = Reflect.getMetadata(ROLES_KEY, proto[method]);
    const roles: UserRole[] = own ?? Reflect.getMetadata(ROLES_KEY, InvoicesController);
    expect(roles).toEqual([UserRole.OPERATOR]);
    expect(roles).not.toContain(UserRole.DRIVER);
    expect(roles).not.toContain(UserRole.CUSTOMER);
  });

  it("an invoice outside the caller's tenant is a 404 and opens no transaction", async () => {
    const tenantTransaction = jest.fn();
    const prisma = {
      forTenant: () => ({ invoice: { findFirst: jest.fn().mockResolvedValue(null) } }),
      tenantTransaction,
      getTenantId: () => "t1",
    };
    const svc = new UpdateFromOrderService(prisma as any, {} as any);
    await expect(svc.preview("other-tenant-invoice")).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      svc.apply(
        "other-tenant-invoice",
        { choices: {}, expectedUpdatedAt: "", expectedNewTotal: 0, expectedOrderTotal: 0 },
        null,
      ),
    ).rejects.toBeInstanceOf(NotFoundException);
    expect(tenantTransaction).not.toHaveBeenCalled();
  });
});
