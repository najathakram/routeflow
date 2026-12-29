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
  /** who saved the invoice-first draft under key "k1"; absent = that keyed order has no marker */
  draftBy?: string;
  /** W-3531: a ready-made access (its holder has no group) */
  access?: "INVOICES_ONLY" | "INVOICES_AND_PAYMENTS";
}) {
  const hasAny = jest.fn(async (_u: unknown, groups: readonly string[]) => {
    if (opts.lookupFails) throw new Error("db down");
    return groups.some((g) => (opts.held as string[]).includes(g));
  });
  const getEffectiveMode = jest.fn(async () => (opts.led ? "on" : "off"));
  const db = {
    order: { findFirst: jest.fn(async () => ({ id: "o1" })) },
    auditLog: {
      count: jest.fn(async (args: { where: { userId?: string } }) =>
        opts.draftBy && (args.where.userId ?? opts.draftBy) === opts.draftBy ? 1 : 0,
      ),
    },
  };
  const effective = jest.fn(async () => ({ groups: opts.held, version: 1, access: opts.access }));
  const deps = {
    permissions: { hasAny, effective, mode: () => opts.mode ?? "live" } as never,
    featureConfig: { getEffectiveMode },
    prisma: { forTenant: () => db } as never,
  };
  const user = { sub: "u1", tenantId: "t1", role: opts.role ?? "OPERATOR" } as never;
  return {
    run: () => assertInvoiceFirstSaleDoor(deps, user),
    finish: () => assertInvoiceFirstSaleDoor(deps, user, "k1"),
    hasAny,
    getEffectiveMode,
  };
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

  it("Billing-only staff finish their own saved draft after the switch went off", async () => {
    // W-1805: only a marked draft, and only their own; the sell door itself stays shut
    const own = door({ held: ["FINANCE"], led: false, draftBy: "u1" });
    await expect(own.finish()).resolves.toBeUndefined();
    await expect(own.run()).rejects.toMatchObject({ status: 403 });
    for (const t of [
      door({ held: ["FINANCE"], led: false }), // no marker
      door({ held: ["FINANCE"], led: false, draftBy: "u2" }), // someone else's
      door({ held: ["DISPATCH"], led: false, draftBy: "u1" }),
    ])
      await expect(t.finish()).rejects.toMatchObject({ status: 403 });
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

  it.each([
    ["live", "INVOICES_ONLY"],
    ["shadow", "INVOICES_ONLY"],
    ["live", "INVOICES_AND_PAYMENTS"],
  ] as const)(
    "%s: a person with %s sells and finishes, whether invoices come first or not (W-3531)",
    async (mode, access) => {
      for (const led of [true, false]) {
        const t = door({ held: [], access, led, mode });
        await expect(t.run()).resolves.toBeUndefined();
        await expect(t.finish()).resolves.toBeUndefined();
        expect(t.getEffectiveMode).not.toHaveBeenCalled();
      }
    },
  );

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
