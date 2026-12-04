import { NotFoundException } from "@nestjs/common";
import { plainToInstance } from "class-transformer";
import { validate } from "class-validator";
import { UserRole } from "@prisma/client";
import { ROLES_KEY } from "../auth/decorators/roles.decorator";
import { InvoicesController } from "./invoices.controller";
import { UpdateFromOrderApplyDto } from "./dto/update-from-order.dto";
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

// B1659 PR-C1, C1-5: the apply body must carry the review sheet's three expected values; an absent one is a 400 from
// the global ValidationPipe, never a silent skip of the stale-sheet check.
describe("Update from order apply DTO (B1659 C1-5)", () => {
  const full = {
    choices: {},
    expectedUpdatedAt: "2026-12-04T04:00:00.000Z",
    expectedNewTotal: 10,
    expectedOrderTotal: 12.5,
  };
  const errorsFor = async (body: Record<string, unknown>) =>
    (await validate(plainToInstance(UpdateFromOrderApplyDto, body))).map((e) => e.property);

  it("a complete body is valid", async () => {
    expect(await errorsFor(full)).toEqual([]);
  });

  it.each(["expectedUpdatedAt", "expectedNewTotal", "expectedOrderTotal", "choices"])(
    "an absent %s is rejected",
    async (field) => {
      const { [field]: _dropped, ...rest } = full as Record<string, unknown>;
      expect(await errorsFor(rest)).toEqual([field]);
    },
  );

  it("a non-numeric total or a malformed timestamp is rejected", async () => {
    expect(await errorsFor({ ...full, expectedNewTotal: "10" })).toEqual(["expectedNewTotal"]);
    expect(await errorsFor({ ...full, expectedUpdatedAt: "yesterday" })).toEqual([
      "expectedUpdatedAt",
    ]);
  });
});
