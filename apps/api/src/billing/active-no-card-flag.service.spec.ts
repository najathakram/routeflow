import { Test } from "@nestjs/testing";
import { PrismaService } from "../prisma/prisma.service";
import { ACTIVE_NO_CARD_FLAG_KEY, ActiveNoCardFlagService } from "./active-no-card-flag.service";

/**
 * AUTOPAY-1 PR-A1 (A1.9): billing.activeNoCardPayNow, the dark switch that lets an ACTIVE business with no card pay
 * by card. Fails closed: only "on" is on; a missing row or any other value is off; a read error is unknown (never
 * cached), and unknown is off.
 */
async function build(queryRaw: jest.Mock) {
  const mod = await Test.createTestingModule({
    providers: [
      ActiveNoCardFlagService,
      { provide: PrismaService, useValue: { $queryRaw: queryRaw } },
    ],
  }).compile();
  return mod.get(ActiveNoCardFlagService);
}

describe("ActiveNoCardFlagService (AUTOPAY-1 PR-A1, A1.9)", () => {
  it("the key is billing.activeNoCardPayNow", () => {
    expect(ACTIVE_NO_CARD_FLAG_KEY).toBe("billing.activeNoCardPayNow");
  });

  it.each([
    ["on", [{ value: "on" }], "on"],
    ["on (trimmed, any case)", [{ value: " ON " }], "on"],
    ["off", [{ value: "off" }], "off"],
    ["missing", [], "off"],
    ["unrecognised", [{ value: "yes" }], "off"],
  ])("%s -> %s", async (_label, rows, state) => {
    const svc = await build(jest.fn().mockResolvedValue(rows));
    expect(await svc.read()).toBe(state);
    expect(await svc.isEnabled()).toBe(state === "on");
  });

  it("a read error is unknown, isEnabled is false, and unknown is not cached", async () => {
    const q = jest
      .fn()
      .mockRejectedValueOnce(new Error("db down"))
      .mockResolvedValue([{ value: "on" }]);
    const svc = await build(q);
    expect(await svc.read()).toBe("unknown");
    expect(await svc.read()).toBe("on");
    expect(q).toHaveBeenCalledTimes(2);
  });

  it("isEnabled is false on a read error", async () => {
    const svc = await build(jest.fn().mockRejectedValue(new Error("db down")));
    expect(await svc.isEnabled()).toBe(false);
  });

  it("a good read is cached for 5 s per replica", async () => {
    const q = jest.fn().mockResolvedValue([{ value: "on" }]);
    const svc = await build(q);
    await svc.read();
    await svc.read();
    expect(q).toHaveBeenCalledTimes(1);
  });

  it("has no setter: nothing in the app writes this switch", () => {
    expect((ActiveNoCardFlagService.prototype as any).setEnabled).toBeUndefined();
  });
});
