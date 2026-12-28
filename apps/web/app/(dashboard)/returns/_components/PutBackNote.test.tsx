import { render } from "@testing-library/react";
import type { PutBackLine } from "@routeflow/types";
import { PutBackNote } from "./PutBackNote";

let mockZone: string | undefined;
jest.mock("@/lib/tenant-timezone", () => ({
  ...jest.requireActual("@/lib/tenant-timezone"),
  useTenantTimeZone: () => mockZone,
}));

const line = (over: Partial<PutBackLine> = {}): PutBackLine => ({
  orderId: "o-1",
  productId: "p-1",
  cutAt: "2026-12-29T03:00:00.000Z", // Dec 28, 9 PM in Chicago
  ...over,
});
const said = (lines: PutBackLine[], orderId?: string, last?: string) =>
  [
    ...render(
      <PutBackNote lines={lines} orderId={orderId} last={last} />,
    ).container.querySelectorAll("p"),
  ].map((p) => p.textContent);
const rest = "Pieces that came back with that change already went back on the shelf.";
const end = "Don't count them again, but do count any that came back later.";

describe("PutBackNote (W-3365)", () => {
  beforeEach(() => (mockZone = "America/Chicago"));

  it("names the sale and the business's own day, and no other figure", () =>
    expect(said([line()], "o-1")).toEqual([
      `This order was changed on Dec 28, 2026, after delivery. ${rest}`,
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
      `This order was changed on Dec 28, 2026, after delivery. ${rest}`,
      `This order was changed on Dec 20, 2026, after delivery. ${rest}`,
      `Another order was changed on Dec 28, 2026, after delivery. ${rest}`,
      end,
    ]);
  });

  it("a form with no order of its own: every sale is an earlier one", () =>
    expect(said([line()])).toEqual([
      `An earlier order was changed on Dec 28, 2026, after delivery. ${rest}`,
      end,
    ]));

  it("leaves the day out until the business's time zone is known", () => {
    mockZone = undefined;
    expect(said([line()], "o-1")).toEqual([`This order was changed after delivery. ${rest}`, end]);
  });

  it("ends with the page's own sentence", () =>
    expect(said([line()], "o-1", "Record only the others.").pop()).toBe("Record only the others."));
});
