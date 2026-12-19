import { prismaFkConstraint } from "./prisma-unique";

describe("prismaFkConstraint (P2003 under the pg driver adapter)", () => {
  it("reads meta.driverAdapterError.cause.constraint.index", () => {
    const e = {
      code: "P2003",
      meta: { driverAdapterError: { cause: { constraint: { index: "A_customerId_fkey" } } } },
    };
    expect(prismaFkConstraint(e)).toBe("A_customerId_fkey");
  });

  it("falls back to the name in the Postgres text", () => {
    const e = {
      code: "P2003",
      meta: {
        driverAdapterError: {
          cause: {
            originalMessage:
              'update or delete on table "Customer" violates foreign key constraint "B_customerId_fkey" on table "B"',
          },
        },
      },
    };
    expect(prismaFkConstraint(e)).toBe("B_customerId_fkey");
  });

  it("is null when nothing names a constraint, or the error is not a P2003", () => {
    expect(prismaFkConstraint({ code: "P2003", meta: { field_name: "x" } })).toBeNull();
    expect(prismaFkConstraint({ code: "P2002", meta: {} })).toBeNull();
    expect(prismaFkConstraint(null)).toBeNull();
  });
});
