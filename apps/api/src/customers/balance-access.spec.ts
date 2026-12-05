import * as fs from "fs";
import * as path from "path";
import { handlersIn } from "../auth/permissions/permission-discovery";
import {
  STATEMENT_READ_GROUPS,
  customerBalanceReadable,
  mayReadCustomerBalance,
} from "./balance-access";

/** IF-5a: who sees a customer's open balance on the list and the CSV. The same people who may open the statement. */
describe("customer balance access (IF-5a)", () => {
  it("the statement routes carry exactly STATEMENT_READ_GROUPS (one rule, two places)", () => {
    const file = path.join(__dirname, "customers.controller.ts");
    const handlers = handlersIn("customers/customers.controller.ts", fs.readFileSync(file, "utf8"));
    const statementRoutes = [
      "CustomersController.getStatement",
      "CustomersController.getAccountStatement",
      "CustomersController.getAccountStatementPdf",
      "CustomersController.sendAccountStatementEmail",
      "CustomersController.getStatementMonths",
      "CustomersController.getStatementPdf",
    ];
    for (const key of statementRoutes) {
      const h = handlers.find((x) => x.key === key);
      expect({ key, permission: h?.permission }).toEqual({
        key,
        permission: { kind: "GROUPS", groups: [...STATEMENT_READ_GROUPS] },
      });
    }
  });

  it.each([
    ["TENANT_ADMIN", ["FINANCE", "CUSTOMERS"], true],
    ["SUPER_ADMIN", ["FINANCE", "CUSTOMERS"], true],
    ["OPERATOR", [], true],
    ["OPERATOR", ["CUSTOMERS"], true],
    ["OPERATOR", ["FINANCE"], true],
    ["OPERATOR", ["FINANCE", "CUSTOMERS"], false],
    ["DRIVER", [], false],
    ["CUSTOMER", [], false],
    [undefined, [], false],
  ])("%s denied %j may read: %s", (role, denied, expected) => {
    expect(mayReadCustomerBalance(role as string | undefined, denied as string[])).toBe(expected);
  });

  it("reads the deny list live for an operator, never for an admin, and fails closed with no principal or row", async () => {
    const findFirst = jest.fn();
    const prisma = { user: { findFirst } } as never;
    const op = { sub: "op-1", tenantId: "t-1", role: "OPERATOR" as const };

    expect(await customerBalanceReadable(prisma, null)).toBe(false);
    expect(
      await customerBalanceReadable(prisma, { sub: "a", tenantId: "t-1", role: "TENANT_ADMIN" }),
    ).toBe(true);
    expect(findFirst).not.toHaveBeenCalled();

    findFirst.mockResolvedValueOnce(null);
    expect(await customerBalanceReadable(prisma, op)).toBe(false);
    findFirst.mockResolvedValueOnce({ deniedPermissionGroups: ["FINANCE"], permissionsVersion: 2 });
    expect(await customerBalanceReadable(prisma, op)).toBe(true);
    findFirst.mockResolvedValueOnce({
      deniedPermissionGroups: ["FINANCE", "CUSTOMERS"],
      permissionsVersion: 3,
    });
    expect(await customerBalanceReadable(prisma, op)).toBe(false);
  });
});
