/** W-3064: the payments list filter and the CSV export name the business's own day (the same one the reports use). */
import { BadRequestException } from "@nestjs/common";
import { dateWhereMatches } from "../common/testing/date-where-match";
import { exportPayments, listAllPayments } from "./payment-list-query";

const row = (paymentNumber: string, paidAt: string, settledAt: string | null = null) => ({
  paymentNumber,
  paidAt: new Date(paidAt),
  settledAt: settledAt ? new Date(settledAt) : null,
  amount: 10,
  method: "CASH",
  status: "PAID",
});
const ROWS = [
  row("typed", "2026-12-24T00:00:00.000Z"),
  row("evening", "2026-12-25T02:00:00.000Z", "2026-12-25T02:00:00.000Z"),
  row("next-morning", "2026-12-25T15:00:00.000Z"),
  row("day-before", "2026-12-24T03:00:00.000Z"),
];

function deps(timezone: string | null) {
  const findMany = jest.fn(({ where }: any) =>
    Promise.resolve(ROWS.filter((r) => dateWhereMatches(r, where))),
  );
  const db = {
    invoicePayment: { findMany, count: jest.fn().mockResolvedValue(0) },
    advancePayment: { findMany: jest.fn().mockResolvedValue([]) },
  };
  return {
    findMany,
    deps: {
      prisma: { forTenant: () => db } as any,
      resolveTenantInvoiceDefaults: async () => ({ timezone }),
    },
  };
}
const csvDays = async (zone: string | null, filters: { dateFrom?: string; dateTo?: string }) =>
  (await exportPayments(deps(zone).deps, filters))
    .split("\n")
    .slice(1)
    .map((l) => l.split(",").slice(0, 3).join(" ").trim());

describe("payments list and export days (W-3064)", () => {
  it("Chicago, 24 Dec: the typed day and the 8 PM payment, both printed as the 24th", async () => {
    expect(
      await csvDays("America/Chicago", { dateFrom: "2026-12-24", dateTo: "2026-12-24" }),
    ).toEqual(["typed 2026-12-24", "evening 2026-12-24 2026-12-24"]);
  });

  it("a lone from or to stays open on the other side", async () => {
    expect(await csvDays("America/Chicago", { dateFrom: "2026-12-25" })).toEqual([
      "next-morning 2026-12-25",
    ]);
    expect(await csvDays("America/Chicago", { dateTo: "2026-12-23" })).toEqual([
      "day-before 2026-12-23",
    ]);
  });

  it("no zone: the UTC day, as before", async () => {
    expect(await csvDays(null, { dateFrom: "2026-12-24", dateTo: "2026-12-24" })).toEqual([
      "typed 2026-12-24",
      "day-before 2026-12-24",
    ]);
  });

  it("the search's OR does not replace the day filter, and the received tile keeps both", async () => {
    const { deps: d, findMany } = deps("America/Chicago");
    await listAllPayments(d, { dateFrom: "2026-12-24", dateTo: "2026-12-24", search: "acme" });
    for (const [{ where }] of findMany.mock.calls.slice(0, 2)) {
      expect(where.OR).toHaveLength(3); // search
      expect(where.AND[0].OR).toHaveLength(2); // the day
    }
  });

  it.each(["dateFrom", "dateTo"])("a bad %s is still a 400", async (field) => {
    await expect(csvDays("America/Chicago", { [field]: "soon" })).rejects.toThrow(
      BadRequestException,
    );
  });
});
