import { render, screen } from "@testing-library/react";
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
  pieces: 3,
  cutAt: "2026-12-29T03:00:00.000Z", // Dec 28, 9 PM in Chicago
  ...over,
});
const text = (lines: PutBackLine[]) => {
  const { container, unmount } = render(<PutBackNote lines={lines} orderId="o-1" />);
  const said = container.textContent;
  unmount();
  return said;
};

describe("PutBackNote (W-3365)", () => {
  beforeEach(() => (mockZone = "America/Chicago"));

  it("says the pieces, the business's own day and not to count them again", () => {
    render(<PutBackNote lines={[line()]} orderId="o-1" />);
    expect(
      screen.getByText(
        "3 pieces were already taken off this order on Dec 28 and went back on the shelf. Don't count them again.",
      ),
    ).toBeInTheDocument();
  });

  it("says nothing when nothing was put back", () => expect(text([])).toBe(""));

  it("one sentence per sale, newest first, each with its own day; one piece reads as one", () => {
    const { container } = render(
      <PutBackNote
        lines={[
          line({ pieces: 2, orderId: "o-0", cutAt: "2026-12-20T18:00:00.000Z" }),
          line({ pieces: 1 }),
        ]}
        orderId="o-1"
      />,
    );
    expect([...container.querySelectorAll("p")].map((p) => p.textContent)).toEqual([
      "1 piece was already taken off this order on Dec 28 and went back on the shelf. Don't count it again.",
      "2 pieces were already taken off an earlier order on Dec 20 and went back on the shelf. Don't count them again.",
    ]);
  });

  it("leaves the day out until the business's time zone is known", () => {
    mockZone = undefined;
    expect(text([line()])).toBe(
      "3 pieces were already taken off this order and went back on the shelf. Don't count them again.",
    );
  });
});
