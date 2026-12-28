import { render } from "@testing-library/react";
import type { PutBackLine } from "@routeflow/types";
import { PutBackNote } from "./PutBackNote";

let mockZone: string | undefined;
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantTimeZone: () => mockZone,
}));

/** What the order's line counts as delivered now; a line without a unit unless `over` says so. */
const counts = (qty: number, over: Partial<PutBackLine["line"]> = {}): PutBackLine["line"] => ({
  unitLabel: null,
  unitsPerBox: null,
  boxes: null,
  pieces: null,
  qty,
  ...over,
});
const line = (over: Partial<PutBackLine> = {}): PutBackLine => ({
  orderId: "o-1",
  productId: "p-1",
  cutAt: "2026-12-29T03:00:00.000Z", // Dec 28, 9 PM in Chicago
  line: counts(7),
  ...over,
});
const said = (lines: PutBackLine[], orderId?: string, last?: string) =>
  [
    ...render(
      <PutBackNote lines={lines} orderId={orderId} last={last} />,
    ).container.querySelectorAll("p"),
  ].map((p) => p.textContent);
const back = "The pieces taken off are already back on the shelf.";
const end = `${back} Don't count them again, but do count any others that came back.`;

describe("PutBackNote (W-3365)", () => {
  beforeEach(() => (mockZone = "America/Chicago"));

  it("names the sale, the business's own day and what the sale shows as delivered now", () =>
    expect(said([line()], "o-1")).toEqual([
      `This order was changed on Dec 28, 2026, and now shows 7 as delivered.`,
      end,
    ]));

  it("says nothing when nothing was put back", () => expect(said([], "o-1")).toEqual([]));

  it("one sentence per sale and day, twice on one day is said once; what to do stands once, last", () => {
    const lines = [
      line(),
      line({ cutAt: "2026-12-28T18:00:00.000Z" }),
      line({ cutAt: "2026-12-20T18:00:00.000Z" }),
      line({ orderId: "o-0" }),
    ];
    expect(said(lines, "o-1")).toEqual([
      `This order was changed on Dec 28, 2026, and now shows 7 as delivered.`,
      `This order was changed on Dec 20, 2026, and now shows 7 as delivered.`,
      `Another order was changed on Dec 28, 2026, and now shows 7 as delivered.`,
      end,
    ]);
  });

  it("a form with no order of its own: every sale is an earlier one", () =>
    expect(said([line()])).toEqual([
      `An earlier order was changed on Dec 28, 2026, and now shows 7 as delivered.`,
      end,
    ]));

  it("leaves the day out until the business's time zone is known", () => {
    mockZone = undefined;
    expect(said([line()], "o-1")).toEqual([
      "This order was changed and now shows 7 as delivered.",
      end,
    ]);
  });

  it("ends with the page's own sentence", () =>
    expect(said([line()], "o-1", "Record only the others.").pop()).toBe(
      `${back} Record only the others.`,
    ));

  it.each<[string, PutBackLine["line"], string]>([
    ["put right to what was delivered", counts(10), "10"],
    ["the whole line taken off", counts(0), "0"],
    [
      "a Case line",
      counts(12, { unitLabel: "Case", unitsPerBox: 12, boxes: 1, pieces: 0 }),
      "12 pcs (1 Case)",
    ],
    ["an old line counted in boxes", counts(8, { unitsPerBox: 12 }), "8"],
  ])("%s reads as the order writes it", (_name, now, text) =>
    expect(said([line({ line: now })], "o-1")[0]).toBe(
      `This order was changed on Dec 28, 2026, and now shows ${text} as delivered.`,
    ),
  );
});
