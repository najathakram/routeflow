/** W-3064: the credit memo and estimate lists and undated orders are filtered on the business's own day. */
import { AnalyticsService } from "../analytics/analytics.service";
import { CreditNotesService } from "../credit-notes/credit-notes.service";
import { EstimatesService } from "../estimates/estimates.service";
import { createMockPrisma } from "../testing/prisma-mock";
import { dateWhereMatches } from "./testing/date-where-match";

const at = (iso: string) => new Date(iso);
const made = (id: string, createdAt: string, issueDate: string | null = null) => ({
  id,
  createdAt: at(createdAt),
  issueDate: issueDate ? at(`${issueDate}T00:00:00.000Z`) : null,
});
// Chicago in December is UTC-6: the 24th runs from 06:00Z to 06:00Z.
const ROWS = [
  made("evening-23", "2026-12-24T02:00:00.000Z"),
  made("morning-24", "2026-12-24T15:00:00.000Z"),
  made("evening-24", "2026-12-25T02:00:00.000Z"),
  made("last-second-24", "2026-12-25T05:59:59.999Z"),
  made("midnight-25", "2026-12-25T06:00:00.000Z"),
];

function setup(timezone: string | null, model: "creditNote" | "estimate", rows = ROWS) {
  const prisma = createMockPrisma();
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone });
  prisma[model].findMany.mockImplementation(async ({ where }: any) =>
    rows.filter((r) => dateWhereMatches(r, where)),
  );
  prisma[model].count.mockResolvedValue(0);
  const Service = model === "creditNote" ? CreditNotesService : EstimatesService;
  const service = Object.assign(Object.create(Service.prototype), { prisma });
  return {
    prisma,
    ids: async (from?: string, to?: string, search?: string): Promise<string[]> =>
      (await service.findAll(undefined, undefined, search, from, to)).data.map(
        (r: { id: string }) => r.id,
      ),
  };
}

describe.each(["creditNote", "estimate"] as const)("%s list (W-3064)", (model) => {
  it("Chicago, 24 Dec: that day's rows, not the evening before", async () => {
    const { ids } = setup("America/Chicago", model);
    expect(await ids("2026-12-24", "2026-12-24")).toEqual([
      "morning-24",
      "evening-24",
      "last-second-24",
    ]);
  });

  it("a lone from or to stays open on the other side", async () => {
    const { ids } = setup("America/Chicago", model);
    expect(await ids("2026-12-25")).toEqual(["midnight-25"]);
    expect(await ids(undefined, "2026-12-23")).toEqual(["evening-23"]);
    expect(await ids()).toHaveLength(ROWS.length);
  });

  it("no zone: the UTC day, as before", async () => {
    const { ids } = setup(null, model);
    expect(await ids("2026-12-24", "2026-12-24")).toEqual(["evening-23", "morning-24"]);
  });

  it("a search is asked for beside the days, never instead of them", async () => {
    const { ids } = setup("America/Chicago", model);
    expect(await ids("2026-12-25", "2026-12-25", "acme")).toEqual(["midnight-25"]);
  });
});

it("an estimate with its own date is found under that date, the one the list shows", async () => {
  const { ids } = setup("America/Chicago", "estimate", [
    made("dated-20", "2026-12-24T15:00:00.000Z", "2026-12-20"),
    made("dated-24", "2026-12-20T15:00:00.000Z", "2026-12-24"),
  ]);
  expect(await ids("2026-12-24", "2026-12-24")).toEqual(["dated-24"]);
  expect(await ids("2026-12-20", "2026-12-20")).toEqual(["dated-20"]);
});

it("sales by category: an order without a date counts on the business's day it was entered", async () => {
  const prisma = createMockPrisma();
  prisma.tenantConfig.findUnique.mockResolvedValue({ timezone: "America/Chicago" });
  prisma.orderItem.findMany.mockResolvedValue([]);
  const service = Object.assign(Object.create(AnalyticsService.prototype), {
    prisma,
    tobaccoExclusionActive: async () => false,
  });
  await service.getSalesByCategory("2026-12-24", "2026-12-24");
  const { OR } = prisma.orderItem.findMany.mock.calls[0][0].where.order;
  const found = ROWS.map((r) => ({ id: r.id, createdAt: r.createdAt, orderDate: null })).filter(
    (r) => dateWhereMatches(r, { OR }),
  );
  expect(found.map((r) => r.id)).toEqual(["morning-24", "evening-24", "last-second-24"]);
});
