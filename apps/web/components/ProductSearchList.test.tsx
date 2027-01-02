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

function renderList(onPick = jest.fn(), family: typeof FAMILY = FAMILY) {
  const open = new Set(["fam"]);
  render(
    <ProductSearchList
      products={[family]}
      index={productSearchNavRows([family], null, open, false)}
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

describe("two products of a family that would read the same (W-4049)", () => {
  const wave = (id: string, name: string, variantName: string) => ({
    ...FAMILY.variants[0],
    id,
    name,
    variantName,
    sku: "",
  });
  const MINT = wave("v-mint", "Acme Wave Mint", "Mint");
  const MINT_5 = wave("v-mint5", "Acme Wave Mint 5ct", "Mint");
  const MANGO = wave("v-mango", "Acme Wave Mango 5ct", "Mango");
  const list = (...variants: (typeof MINT)[]) =>
    renderList(jest.fn(), { ...FAMILY, name: "Acme Wave 5ct", variants });
  const shown = () =>
    screen
      .getAllByRole("option")
      .slice(1)
      .map((o) => (o.querySelector('span[title] > [aria-hidden="true"]') ?? o).textContent);

  it("both show their full name, once; a third flavor stays short", () => {
    list(MINT, MINT_5, MANGO);
    const [a, b, c] = shown();
    expect(a).toMatch(/^Acme Wave Mint(?! 5ct)/);
    expect(b).toMatch(/^Acme Wave Mint 5ct/);
    expect(c).toBe("Mango");
    expect(screen.getAllByText("Acme Wave Mint")).toHaveLength(1);
    expect(screen.getByText("Acme Wave Mint")).not.toHaveClass("sr-only");
  });

  it("without its twin a product shows the flavor", () => {
    list(MINT, MANGO);
    expect(shown()).toEqual(["Mint", "Mango"]);
  });
});
