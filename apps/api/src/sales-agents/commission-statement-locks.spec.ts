import { lockCommissionStatement } from "./commission-statement-locks";

describe("lockCommissionStatement (W-1888)", () => {
  it("refuses to lock when the tenant is missing", async () => {
    const tx = { $executeRaw: jest.fn() };
    await expect(lockCommissionStatement(tx as any, null, "s1")).rejects.toThrow(/needs a tenant/);
    await expect(lockCommissionStatement(tx as any, "", "s1")).rejects.toThrow(/needs a tenant/);
    expect(tx.$executeRaw).not.toHaveBeenCalled();
  });

  it("locks the statement row by id and tenant with FOR UPDATE", async () => {
    const tx = { $executeRaw: jest.fn().mockResolvedValue(1) };
    await lockCommissionStatement(tx as any, "t1", "s1");
    expect(tx.$executeRaw).toHaveBeenCalledTimes(1);
    const [strings, ...values] = tx.$executeRaw.mock.calls[0];
    const sql = strings.join("?");
    expect(sql).toContain('"CommissionStatement"');
    expect(sql).toContain('"tenantId"');
    expect(sql).toContain("FOR UPDATE");
    expect(values).toEqual(["s1", "t1"]);
  });
});
