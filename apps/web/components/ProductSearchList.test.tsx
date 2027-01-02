import { fireEvent, render, screen } from "@testing-library/react";
import { ProductSearchList, productSearchNavRows } from "./ProductSearchList";

const FULL = "Acme Bar Ultra 50K -Blue Razz Ice - 5ct";
const FAMILY = {
  id: "fam",
  name: "Acme Bar Ultra 50K 5ct",
  kind: "FAMILY",
  variants: [
    {
      id: "v-blue",
      name: FULL,
      variantName: "Blue Razz Ice",
      nameIsWhole: true,
      parentProductId: "fam",
      sku: "1042",
      unit: "box",
      pricePerUnit: "55",
    },
  ],
};

function renderList(onPick = jest.fn()) {
  const open = new Set(["fam"]);
  render(
    <ProductSearchList
      products={[FAMILY]}
      index={productSearchNavRows([FAMILY], null, open, false)}
      nav={{ listId: "l", optionId: (i) => `o-${i}`, highlight: -1, rowMouse: () => ({}) }}
      expandedParentId={null}
      autoExpandedIds={open}
      isAdded={() => false}
      onToggleGroup={jest.fn()}
      onPick={onPick}
      showEmpty
    />,
  );
  return onPick;
}

describe("a family in the product search (W-4049)", () => {
  it("a flavor row says only the flavor; its accessible name holds the full name", () => {
    renderList();
    const option = screen.getByRole("option", { name: new RegExp(`^${FULL}`) });
    const drawn = option.querySelector('[aria-hidden="true"]');
    expect(drawn).toHaveTextContent(/^Blue Razz Ice$/);
    expect(screen.getByText(FULL)).toHaveClass("sr-only");
    // the drawn flavor is hidden from a screen reader: the option is named once
    expect(option).not.toHaveAccessibleName(/Blue Razz Ice.*Blue Razz Ice/);
    expect(option.querySelector(".truncate")).toBeNull();
  });

  it("the family's name is never cut", () => {
    renderList();
    expect(screen.getByText(FAMILY.name)).not.toHaveClass("truncate");
  });

  it("a pick hands over the product with its parent", () => {
    const onPick = renderList();
    fireEvent.click(screen.getByRole("option", { name: new RegExp(FULL) }));
    expect(onPick).toHaveBeenCalledWith({
      ...FAMILY.variants[0],
      parent: { id: "fam", name: FAMILY.name },
    });
  });
});
