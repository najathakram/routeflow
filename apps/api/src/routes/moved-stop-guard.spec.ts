import { readFileSync } from "fs";
import { join } from "path";
import { BadRequestException } from "@nestjs/common";
import { STOP_MOVED_MESSAGE, assertStopNotMoved } from "./moved-stop-guard";

describe("assertStopNotMoved (W-1913 PR-B S4)", () => {
  const tx = (row: unknown, stop: unknown = null) => ({
    auditLog: { findFirst: jest.fn().mockResolvedValue(row) },
    routeRunStop: { findUnique: jest.fn().mockResolvedValue(stop) },
  });

  it("refuses a stop that carries the move row, with the plain-words message", async () => {
    const t = tx({ id: "a1" });
    await expect(assertStopNotMoved(t, "s1")).rejects.toThrow(BadRequestException);
    await expect(assertStopNotMoved(t, "s1")).rejects.toThrow(STOP_MOVED_MESSAGE);
    expect(t.auditLog.findFirst).toHaveBeenCalledWith({
      where: { entityType: "route-stop", entityId: "s1", action: "route-stop.customer-moved" },
      orderBy: { createdAt: "desc" },
      select: { createdAt: true, userId: true, meta: true },
    });
  });

  it.each([
    ["a", true], // moved and back (Undo): as if it never moved
    ["b", false],
    ["c", false],
  ])("W-3620: delivered to a, now %s's after its moves: open again is %s", async (now, open) => {
    const t = tx(null);
    t.auditLog.findFirst.mockImplementation(async ({ where, orderBy }: any) => {
      if (where.entityType !== "route-stop") return null;
      const [before, after] = orderBy.createdAt === "asc" ? ["a", "b"] : ["b", now];
      return { meta: { before: { customerId: before }, after: { customerId: after } } };
    });
    const asked = assertStopNotMoved(t, "s1");
    await (open
      ? expect(asked).resolves.toBeUndefined()
      : expect(asked).rejects.toThrow(STOP_MOVED_MESSAGE));
  });

  it("lets a stop with no move row through", async () => {
    await expect(assertStopNotMoved(tx(null), "s1")).resolves.toBeUndefined();
  });

  it("W-3620: refuses a finished stop that kept its customer while one of its orders was moved", async () => {
    const stop = (theirs: string, invoiceMoved: boolean) => {
      const orders = ["a", theirs].map((customerId) => ({ customerId, invoices: [{ id: "i1" }] }));
      const t = tx(null, { customerId: "a", orders });
      t.auditLog.findFirst.mockImplementation(async ({ where }: any) =>
        invoiceMoved && where.entityType === "invoice" ? { id: "m1" } : null,
      );
      return t;
    };
    await expect(assertStopNotMoved(stop("b", true), "s1")).rejects.toThrow(STOP_MOVED_MESSAGE);
    // a re-delivery riding another customer's stop was never moved; an order moved back is its customer's again
    await expect(assertStopNotMoved(stop("b", false), "s1")).resolves.toBeUndefined();
    await expect(assertStopNotMoved(stop("a", true), "s1")).resolves.toBeUndefined();
  });

  it("every stop writer calls it: reopenStop, completeStop and completeWithPayment", () => {
    const src = readFileSync(join(__dirname, "routes.service.ts"), "utf8");
    for (const fn of ["completeStop", "completeWithPayment", "reopenStop"]) {
      const start = src.indexOf(`  async ${fn}(`);
      const next = src.indexOf("\n  async ", start + 10);
      expect(start).toBeGreaterThan(-1);
      expect(src.slice(start, next)).toContain("await assertStopNotMoved(tx, stopId);");
    }
  });
});
