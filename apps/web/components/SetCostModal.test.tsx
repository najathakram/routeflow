import * as React from "react";
import userEvent from "@testing-library/user-event";
import { aMomentLater } from "@/test-utils/a-moment-later";
import { renderWithProviders, screen } from "@/test-utils/render";
import { SetCostModal } from "./SetCostModal";

const mutate = jest.fn();
jest.mock("@/lib/api/inventory", () => ({
  useSetCostBasis: () => ({
    mutateAsync: (sent: object) =>
      new Promise((onSuccess, onError) => mutate(sent, { onSuccess, onError })),
    isPending: false,
  }),
}));

let mockMaySee = true;
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => mockMaySee,
}));

let mockLevels: { id: string; label: string; factorToBase: number }[] = [];
jest.mock("@/lib/api/product-units", () => ({
  useUnitsEnabled: () => mockLevels.length > 0,
  useProductUnits: () => ({ data: mockLevels }),
}));

const unboxed = {
  id: "p1",
  name: "Acme Widget",
  unit: "Each",
  currentStock: 40,
  unitsPerBox: null,
  averageCost: 37.5,
};

describe("W-2159 Set cost on an unboxed product", () => {
  beforeEach(() => mutate.mockClear());

  it("unboxed label says per piece", () => {
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    expect(screen.getByText("Cost per piece ($) *")).toBeInTheDocument();
  });

  it("box-cost entry saves box / count and never sets the pack", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    await user.type(screen.getByLabelText("Pieces in the box *"), "5");
    expect(
      screen.getByText("$7.50 per piece ($37.50 ÷ 5). Pack size stays as it is."),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(mutate.mock.calls[0][0].unitCost).toBe(7.5);
    expect(JSON.stringify(mutate.mock.calls)).not.toContain("unitsPerBox");
  });

  it.each(["1", "0", "", "2.5", "1001"])("a count of %p is refused with no save", async (count) => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    if (count) await user.type(screen.getByLabelText("Pieces in the box *"), count);
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
  });

  it("a refused count says why, and 1e2 is refused", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Box cost ($) *"), "37.50");
    await user.type(screen.getByLabelText("Pieces in the box *"), "1e2");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent("from 2 to 1000");
  });

  it("Back to cost per piece leaves box mode", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.click(screen.getByRole("button", { name: "Back to cost per piece" }));
    expect(screen.getByText("Cost per piece ($) *")).toBeInTheDocument();
  });

  it("an untouched box field never saves the stored cost", async () => {
    const user = userEvent.setup();
    renderWithProviders(<SetCostModal item={unboxed} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "I have a box cost" }));
    await user.type(screen.getByLabelText("Pieces in the box *"), "5");
    await user.click(screen.getByRole("button", { name: "Set cost" }));
    expect(mutate).not.toHaveBeenCalled();
  });
});

describe("W-3298 Set cost names the size its figure is for", () => {
  const boxed = {
    id: "p2",
    name: "Acme Cola",
    unit: "Case",
    currentStock: 24,
    unitsPerBox: 12,
    averageCost: null as number | null,
  };
  const cost = () => screen.getByRole("spinbutton") as HTMLInputElement;
  const size = () => screen.getByRole("combobox");
  const refuse = (data: object) =>
    mutate.mockImplementationOnce((_v, o) => o.onError({ response: { status: 409, data } }));
  const open = (item: typeof boxed) =>
    renderWithProviders(<SetCostModal item={item} onClose={() => {}} />);
  const setCost = async () => {
    await userEvent.click(screen.getByRole("button", { name: "Set cost" }));
    aMomentLater();
  };

  beforeEach(() => {
    mutate.mockReset();
    mockLevels = [];
  });

  it("a product with only the piece has no switch", () => {
    open({ ...boxed, unitsPerBox: 1 });
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.queryByText(/Saves as/)).toBeNull();
  });

  it("47 for a case of 12 shows what a piece costs and sends the figure with its size", async () => {
    open(boxed);
    await userEvent.type(cost(), "47");
    expect(screen.getByText("Cost per case ($) *")).toBeInTheDocument();
    expect(screen.getByText("Saves as $3.9167 a piece")).toBeInTheDocument();
    await setCost();
    expect(mutate.mock.calls[0][0]).toMatchObject({
      unitCost: 47,
      per: "pack",
      expectedFactor: 12,
    });
  });

  it("a product sold in pieces but bought by the box, with an inner size: the switch lists its own", async () => {
    mockLevels = [{ id: "u-inner", label: "Inner", factorToBase: 6 }];
    open({ ...boxed, unit: "piece" });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Box of 12",
      "Inner of 6",
      "Piece",
    ]);
    await userEvent.type(cost(), "24");
    await userEvent.selectOptions(size(), "u-inner");
    expect(cost().value).toBe("24"); // a typed figure stays when only its size was wrong
    expect(screen.getByText("Saves as $4.00 a piece")).toBeInTheDocument();
    await setCost();
    expect(mutate.mock.calls[0][0]).toMatchObject({
      unitCost: 24,
      per: "u-inner",
      expectedFactor: 6,
    });
  });

  it("an untouched field shows the stored cost in the size picked, and saves it as stored", async () => {
    open({ ...boxed, averageCost: 0.8335 });
    expect(cost().value).toBe("10.00");
    expect(screen.getByText("Saves as $0.8335 a piece")).toBeInTheDocument();
    await userEvent.selectOptions(size(), "base");
    expect(cost().value).toBe("0.8335");
    await setCost();
    expect(mutate.mock.calls[0][0].unitCost).toBe(0.8335);
    expect(mutate.mock.calls[0][0]).not.toHaveProperty("per");
  });

  it.each([
    [
      "$47.00 per case ($23.50 per piece)",
      { unitCost: 47, per: "pack", expectedFactor: 2, unitConfirmed: true },
    ],
    [
      "$47.00 per piece ($94.00 per case)",
      { unitCost: 47, per: "base", expectedFactor: 1, unitConfirmed: true },
    ],
  ])("a questioned figure is asked inline; one tap on %p saves it", async (words, sent) => {
    open({ ...boxed, unitsPerBox: 2 });
    await userEvent.selectOptions(size(), "base");
    await userEvent.type(cost(), "47");
    refuse({ code: "COST_UNIT_CHECK", message: "x", asTyped: 94, alt: 47, factor: 2 });
    await setCost();
    expect(
      screen.getByRole("group", { name: "Is this cost per case or per piece?" }),
    ).toBeVisible();
    expect(cost().value).toBe("47");
    expect(screen.queryByText("Failed to set cost")).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: words }));
    expect(mutate).toHaveBeenCalledTimes(2);
    expect(mutate.mock.calls[1][0]).toMatchObject(sent);
  });

  it("changing the figure drops the question and its answer", async () => {
    open({ ...boxed, unitsPerBox: 2 });
    await userEvent.selectOptions(size(), "base");
    await userEvent.type(cost(), "47");
    refuse({ code: "COST_UNIT_CHECK", message: "x", asTyped: 94, alt: 47, factor: 2 });
    await setCost();
    await userEvent.type(cost(), ".5");
    expect(screen.queryByRole("group")).toBeNull();
    await setCost();
    expect(mutate.mock.calls[1][0]).not.toHaveProperty("unitConfirmed");
  });

  it.each([
    [
      true,
      " The size changed while you were typing, so $47.00 was saved for the 12 pieces you saw.",
    ],
    [false, ""],
  ])(
    "47 for a case of 12, the case changed meanwhile: %p; the saved message says so",
    async (sizeChanged, more) => {
      open(boxed);
      await userEvent.type(cost(), "47");
      mutate.mockImplementationOnce((_v, o) => o.onSuccess({ sizeChanged }));
      await setCost();
      expect(
        screen.getByText(`Acme Cola now carries a unit cost of $3.9167 per piece.${more}`),
      ).toBeInTheDocument();
    },
  );

  it("3 for a piece, and someone sets 12 in a box meanwhile: it is saved as 3 a piece", async () => {
    mockLevels = [{ id: "u-pallet", label: "Pallet", factorToBase: 100 }];
    const single = { ...boxed, unit: "each", unitsPerBox: null as unknown as number };
    const { rerender } = open(single);
    await userEvent.type(cost(), "3");
    rerender(<SetCostModal item={{ ...single, unitsPerBox: 12 }} onClose={() => {}} />);
    expect(screen.getByText("Cost per piece ($) *")).toBeInTheDocument();
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toContain("Piece");
    await setCost();
    expect(mutate.mock.calls[0][0]).toMatchObject({ unitCost: 3, per: "base", expectedFactor: 1 });
  });

  it.each([24, null])(
    "the page learns of a box of %p before the save: 47 is still for 12",
    async (now) => {
      const { rerender } = open(boxed);
      await userEvent.type(cost(), "47");
      rerender(<SetCostModal item={{ ...boxed, unitsPerBox: now as number }} onClose={() => {}} />);
      expect(screen.getByText("Saves as $3.9167 a piece")).toBeInTheDocument();
      expect(screen.queryByRole("group")).toBeNull();
      await setCost();
      expect(mutate.mock.calls[0][0]).toMatchObject({
        unitCost: 47,
        per: "pack",
        expectedFactor: 12,
      });
    },
  );

  it("the stored figure typed again after the size changed is a typed figure", async () => {
    const { rerender } = open({ ...boxed, averageCost: 4 });
    rerender(
      <SetCostModal item={{ ...boxed, averageCost: 4, unitsPerBox: 24 }} onClose={() => {}} />,
    );
    await userEvent.clear(cost());
    await userEvent.type(cost(), "48.00");
    await setCost();
    expect(mutate.mock.calls[0][0]).toMatchObject({ unitCost: 48, expectedFactor: 24 });
  });

  it("any other refusal is still the toast", async () => {
    open(boxed);
    await userEvent.type(cost(), "47");
    mutate.mockImplementationOnce((_v, o) => o.onError({ response: { status: 400 } }));
    await setCost();
    expect(await screen.findByText("Failed to set cost")).toBeInTheDocument();
  });
});

describe("W-3821 Current: says a withheld cost is hidden, never none", () => {
  afterEach(() => {
    mockMaySee = true;
  });
  const current = (averageCost: number | null) =>
    renderWithProviders(<SetCostModal item={{ ...unboxed, averageCost }} onClose={() => {}} />)
      .baseElement.textContent;

  it("without the right: Cost hidden", () => {
    mockMaySee = false;
    const text = current(null);
    expect(text).toContain("Cost hidden");
    expect(text).not.toContain("Current: none");
  });

  it("with the right and no stored cost: none, as before", () => {
    expect(current(null)).toContain("Current: none");
  });
});
