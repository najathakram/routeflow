import { render, screen } from "@testing-library/react";
import { CounterLineRow } from "./CounterLineRow";
import { addScannedProduct } from "./counter-sale-scan";
import { toSaleItem } from "./counter-sale-line-edit";

const FULL = "Acme Bar Ultra 50K -Blue Razz Ice - 5ct";
const FAMILY = "Acme Bar Ultra 50K 5ct";
const [line] = addScannedProduct(
  [],
  {
    id: "v-blue",
    name: FULL,
    variantName: "Blue Razz Ice",
    nameIsWhole: true,
    parentProductId: "fam",
    parent: { name: FAMILY },
    pricePerUnit: 55,
    unit: "box",
  },
  "PACK" as any,
  1,
  1,
);
const noop = () => undefined;
const renderRow = (above?: typeof line.product) =>
  render(
    <ul>
      <CounterLineRow
        line={line}
        above={above}
        locked={false}
        onStep={noop}
        onRemove={noop}
        onNote={noop}
        onQty={() => true}
      />
    </ul>,
  );

describe("the till's line (W-4049)", () => {
  it("shows family and flavor; its buttons keep the full name", () => {
    renderRow();
    expect(screen.getByText(FAMILY)).not.toHaveClass("sm:hidden");
    expect(screen.getByText("Blue Razz Ice")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: `Remove ${FULL}` })).toBeInTheDocument();
  });

  it("right below the same family leaves the family out from sm up", () => {
    renderRow(line.product);
    expect(screen.getByText(FAMILY)).toHaveClass("sm:hidden");
  });

  it("holds and sells the full name, without the product facts in the sale", () => {
    expect(line.name).toBe(FULL);
    expect(toSaleItem(line)).not.toHaveProperty("product");
  });
});
