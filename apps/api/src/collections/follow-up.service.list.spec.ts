import { readFileSync } from "fs";
import { join } from "path";
import { FollowUpService } from "./follow-up.service";

/** W-1493 PR-3: the contact list carries who (`by`) and, for a customer, the last contact; names are read within the caller's business. */
const NOW = new Date("2026-12-05T15:00:00.000Z");
const entry = (id: string, userId: string | null, over: Record<string, unknown> = {}) => ({
  id,
  tenantId: "tA",
  customerId: "c1",
  invoiceId: null,
  kind: "CONTACT",
  channel: "EMAIL",
  outcome: null,
  note: "",
  userId,
  createdAt: NOW,
  ...over,
});
// The "table": tenant B's user shares no tenant with the caller (A).
const USERS = [
  { id: "uA", username: "pat", tenantId: "tA" },
  { id: "uB", username: "bea", tenantId: "tB" },
];

function harness(entries: ReturnType<typeof entry>[], lastRows: unknown[] = []) {
  const prisma = {
    getTenantId: () => "tA",
    collectionEntry: { findMany: jest.fn().mockResolvedValue(entries) },
    // Behaves like the database: only the rows that match the asked-for where.
    user: {
      findMany: jest.fn(async ({ where }: { where: { tenantId?: string; id: { in: string[] } } }) =>
        // a lookup with no tenant filter finds every tenant's user, so a dropped filter shows up as a name
        USERS.filter(
          (u) =>
            (where.tenantId === undefined || u.tenantId === where.tenantId) &&
            where.id.in.includes(u.id),
        ),
      ),
    },
    $queryRaw: jest.fn().mockResolvedValue(lastRows),
  };
  return { prisma, svc: new FollowUpService(prisma as never) };
}
const lastRow = (over: Record<string, unknown> = {}) => ({
  customerId: "c1",
  invoiceId: "i1",
  createdAt: NOW,
  channel: "EMAIL",
  userId: "uA",
  username: "pat",
  ...over,
});

describe("FollowUpService.list (W-1493 PR-3)", () => {
  it("every row carries the sender's username as `by`", async () => {
    const h = harness([entry("e1", "uA")]);
    const out = await h.svc.list({ customerId: "c1" });
    expect(out.rows[0].by).toBe("pat");
  });

  it("every user lookup is filtered by the caller's tenant (tenant A, never B)", async () => {
    const h = harness([entry("e1", "uA")], [lastRow()]);
    await h.svc.list({ customerId: "c1" });
    expect(h.prisma.user.findMany).toHaveBeenCalled();
    for (const [arg] of h.prisma.user.findMany.mock.calls) expect(arg.where.tenantId).toBe("tA");
    // The raw last-contact join filters the user's tenant too (SQL names it and binds the caller's tenant).
    const sql = h.prisma.$queryRaw.mock.calls[0][0] as { strings: string[]; values: unknown[] };
    expect(sql.strings.join(" ")).toMatch(/u\."tenantId" = /);
    expect(sql.values.filter((v) => v === "tA").length).toBeGreaterThanOrEqual(2);
    expect(sql.values).not.toContain("tB");
  });

  it("another tenant's user id reads null, not that tenant's name", async () => {
    const h = harness([entry("e1", "uB")]);
    const out = await h.svc.list({ customerId: "c1" });
    expect(out.rows[0].by).toBeNull();
  });

  it("a contact with no sender user reads RouteFlow support", async () => {
    const h = harness([entry("e1", null)]);
    const out = await h.svc.list({ customerId: "c1" });
    expect(out.rows[0].by).toBe("RouteFlow support");
  });

  it("a customer list carries that customer's last contact (invoiceId too), an invoice list does not", async () => {
    const h = harness([entry("e1", "uA")], [lastRow()]);
    const out = await h.svc.list({ customerId: "c1" });
    expect(out.lastContact).toEqual({
      at: NOW.toISOString(),
      by: "pat",
      byId: "uA",
      invoiceId: "i1",
      channel: "EMAIL",
    });
    const inv = await h.svc.list({ invoiceId: "i1" });
    expect(inv).not.toHaveProperty("lastContact");
  });

  it("the last contact is the asked-for customer's, null when it has none; a null sender reads RouteFlow support", async () => {
    const other = lastRow({ customerId: "c2", username: "zed", userId: "uZ" });
    const none = await harness([], [other]).svc.list({ customerId: "c1" });
    expect(none.lastContact).toBeNull();
    const sys = await harness([], [lastRow({ userId: null, username: null })]).svc.list({
      customerId: "c1",
    });
    expect(sys.lastContact).toMatchObject({ by: "RouteFlow support", byId: null });
  });
});

describe("follow-up-worklist user joins (W-1493 PR-3)", () => {
  it("every join to User is filtered by the caller's tenant", () => {
    const src = readFileSync(join(__dirname, "follow-up-worklist.ts"), "utf8");
    const joins = src.match(/JOIN "User" u ON [^W]*/g) ?? [];
    expect(joins.length).toBeGreaterThanOrEqual(2);
    for (const j of joins) expect(j).toMatch(/u\."tenantId" = \$\{tenantId\}/);
  });
});
