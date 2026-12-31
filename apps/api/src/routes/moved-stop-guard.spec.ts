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
      select: { id: true },
    });
  });

  it("lets a stop with no move row through", async () => {
    await expect(assertStopNotMoved(tx(null), "s1")).resolves.toBeUndefined();
  });

  it("W-3620: refuses a finished stop that kept its customer while one of its orders was moved", async () => {
    const stop = (...ids: string[]) =>
      tx(null, { customerId: "a", orders: ids.map((customerId) => ({ customerId })) });
    await expect(assertStopNotMoved(stop("a", "b"), "s1")).rejects.toThrow(STOP_MOVED_MESSAGE);
    await expect(assertStopNotMoved(stop("a", "a"), "s1")).resolves.toBeUndefined();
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
