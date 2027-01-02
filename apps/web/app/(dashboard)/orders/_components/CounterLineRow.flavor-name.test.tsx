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
const renderRow = (above?: typeof line.product, shown = line) =>
  render(
    <ul>
      <CounterLineRow
        line={shown}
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

  it("an old short product whose two names differ shows the flavor it is saved under", () => {
    const berry = {
      id: "v-berry",
      name: "Berry",
      variantName: "Blueberry",
      nameIsWhole: false,
      parentProductId: "fam",
      parent: { name: FAMILY },
      pricePerUnit: 55,
      unit: "box",
    };
    const [old] = addScannedProduct([], berry, "PACK" as any, 1, 1);
    renderRow(undefined, old);
    expect(screen.getByText(`${FAMILY} - Blueberry`)).toHaveClass("sr-only");
    expect(screen.getByText(FAMILY).nextElementSibling).toHaveTextContent(/^Blueberry$/);
  });

  it("holds and sells the full name, without the product facts in the sale", () => {
    expect(line.name).toBe(FULL);
    expect(toSaleItem(line)).not.toHaveProperty("product");
  });
});
