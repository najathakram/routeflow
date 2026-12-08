import { assertInvoiceFirstSaleDoor } from "./invoice-first-sale-gate";

/**
 * IF-1S.7 7b: the permission door of the invoice-first sale. An OPERATOR who holds ORDERS is unchanged; one who holds
 * FINANCE but not ORDERS (billing) may sell only while the invoice-led switch is on; anyone else is refused. The mode
 * rule is the permission guard's own: live refuses, shadow logs the would-deny and allows (roles.guard.ts checkGroups).
 */
type Group = "ORDERS" | "FINANCE" | "DISPATCH";

function door(opts: {
  held: Group[];
  led?: boolean;
  mode?: "live" | "shadow";
  role?: string;
  lookupFails?: boolean;
}) {
  const hasAny = jest.fn(async (_u: unknown, groups: readonly string[]) => {
    if (opts.lookupFails) throw new Error("db down");
    return groups.some((g) => (opts.held as string[]).includes(g));
  });
  const getEffectiveMode = jest.fn(async () => (opts.led ? "on" : "off"));
  const deps = {
    permissions: { hasAny, mode: () => opts.mode ?? "live" } as never,
    featureConfig: { getEffectiveMode },
  };
  const user = { sub: "u1", tenantId: "t1", role: opts.role ?? "OPERATOR" } as never;
  return { run: () => assertInvoiceFirstSaleDoor(deps, user), hasAny, getEffectiveMode };
}

describe("assertInvoiceFirstSaleDoor", () => {
  it("refuses a FINANCE-only operator while invoice-first is off (403 PERMISSION_DENIED)", async () => {
    const t = door({ held: ["FINANCE"], led: false });
    await expect(t.run()).rejects.toMatchObject({
      status: 403,
      response: { code: "PERMISSION_DENIED", groups: ["ORDERS"] },
    });
  });

  it("lets a FINANCE-only operator through while invoice-first is on", async () => {
    await expect(door({ held: ["FINANCE"], led: true }).run()).resolves.toBeUndefined();
  });

  it("an operator who holds ORDERS is unchanged, on or off, and the switch is never read for them", async () => {
    for (const led of [true, false]) {
      const t = door({ held: ["ORDERS"], led });
      await expect(t.run()).resolves.toBeUndefined();
      expect(t.getEffectiveMode).not.toHaveBeenCalled();
    }
  });

  it("an operator who holds neither ORDERS nor FINANCE is refused even when invoice-first is on", async () => {
    await expect(door({ held: ["DISPATCH"], led: true }).run()).rejects.toMatchObject({
      status: 403,
      response: { code: "PERMISSION_DENIED", groups: ["ORDERS", "FINANCE"] },
    });
  });

  it("an admin is never asked: no permission or switch read", async () => {
    const t = door({ held: [], led: false, role: "TENANT_ADMIN" });
    await expect(t.run()).resolves.toBeUndefined();
    expect(t.hasAny).not.toHaveBeenCalled();
    expect(t.getEffectiveMode).not.toHaveBeenCalled();
  });

  it("shadow mode logs the would-deny and allows (the guard's own contract)", async () => {
    await expect(
      door({ held: ["FINANCE"], led: false, mode: "shadow" }).run(),
    ).resolves.toBeUndefined();
  });

  it("a failed lookup is allowed in shadow and refused (thrown) in live", async () => {
    await expect(
      door({ held: [], mode: "shadow", lookupFails: true }).run(),
    ).resolves.toBeUndefined();
    await expect(door({ held: [], mode: "live", lookupFails: true }).run()).rejects.toThrow(
      "db down",
    );
  });

  it("a bare build with no permissions service skips the door (as the packing-slip rule does)", async () => {
    await expect(
      assertInvoiceFirstSaleDoor({ featureConfig: undefined }, {
        sub: "u1",
        tenantId: "t1",
        role: "OPERATOR",
      } as never),
    ).resolves.toBeUndefined();
  });
});
