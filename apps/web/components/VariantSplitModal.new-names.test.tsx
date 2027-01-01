import * as React from "react";
import userEvent from "@testing-library/user-event";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { VariantSplitModal } from "./VariantSplitModal";

const mutateAsync = jest.fn();
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
let mockChildren: Array<{
  id: string;
  name: string;
  variantName: string;
  currentStock: number;
  isActive?: boolean;
  nameIsWhole?: boolean;
}> = [];
jest.mock("@/lib/api/products", () => ({
  useProduct: () => ({ data: { variants: mockChildren }, isLoading: false }),
}));
jest.mock("@/lib/api/variant-assign", () => ({
  useAssignToVariants: () => ({ mutateAsync, isPending: false }),
}));

const parent = { id: "p1", name: "Acme Blank", currentStock: 100 };

async function fill(
  user: ReturnType<typeof userEvent.setup>,
  i: number,
  name: string,
  qty: string,
) {
  const names = screen.getAllByPlaceholderText("+ New variant name");
  await user.type(names[i], name);
  if (qty) {
    const q = screen.getByLabelText(`Quantity for new variant ${i + 1}`);
    await user.clear(q);
    await user.type(q, qty);
  }
}

beforeEach(() => {
  mutateAsync.mockReset();
  mockToast.mockReset();
  mockChildren = [];
});

it("a split whose costs the server withheld shows a dash, never $0.0000 (W-3821)", async () => {
  mutateAsync.mockResolvedValue({
    assignments: [{ productId: "v1", variantName: "Red", qty: 10, unitCost: null, created: true }],
    parentRemaining: 90,
    reference: "r",
  });
  const user = userEvent.setup();
  renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
  await fill(user, 0, "Red", "10");
  await user.click(screen.getByRole("button", { name: /^Assign 10/ }));
  expect(await screen.findByText("Cost hidden")).toBeInTheDocument();
  expect(screen.queryByText("$0.0000")).toBeNull();
});

describe("W-2482 several new variant names in one split", () => {
  it("submits two new names as two newVariant assignments", async () => {
    mutateAsync.mockResolvedValue({ assignments: [], parentRemaining: 0, reference: "r" });
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, "Blue", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 15/ }));
    expect(mutateAsync.mock.calls[0][0].assignments).toEqual([
      { newVariant: { name: "Red" }, qty: 10 },
      { newVariant: { name: "Blue" }, qty: 5 },
    ]);
  });

  it("refuses a named row with quantity 0 instead of dropping it", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, "Blue", "");
    await user.click(screen.getByRole("button", { name: /^Assign 10/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByText("Enter a quantity for this name.")).toBeInTheDocument();
  });

  it("refuses a quantity with no name and sends nothing", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await user.type(screen.getByLabelText("Quantity for new variant 1"), "10");
    await user.click(screen.getByRole("button", { name: /^Assign/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    const err = screen.getByText("Enter a name for this quantity.");
    expect(err.closest("tr")).toContainElement(screen.getByLabelText("Quantity for new variant 1"));
  });

  it("ignores a completely empty extra row", async () => {
    mutateAsync.mockResolvedValue({ assignments: [], parentRemaining: 0, reference: "r" });
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await user.click(screen.getByRole("button", { name: /^Assign 10/ }));
    expect(mutateAsync.mock.calls[0][0].assignments).toEqual([
      { newVariant: { name: "Red" }, qty: 10 },
    ]);
  });

  it("refuses duplicate names (case-insensitive, trimmed) before submit", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, " red ", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 15/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    const err = screen.getByText("This name is already in the list. Use one row per name.");
    expect(err.closest("tr")).toContainElement(screen.getByLabelText("Quantity for new variant 2"));
  });

  it("marks a new name that matches an existing variant, case-insensitive, before submit", async () => {
    mockChildren = [{ id: "c1", name: "Acme Blank - Blue", variantName: "Blue", currentStock: 0 }];
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, "blue", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 15/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    const err = screen.getByText(
      "This product already has this variant. Enter the quantity on its row above.",
    );
    expect(err.closest("tr")).toContainElement(screen.getByLabelText("Quantity for new variant 2"));
  });

  it("removes a row and stops offering Add another name at the 100 cap", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    expect(screen.getAllByPlaceholderText("+ New variant name")).toHaveLength(2);
    await user.click(screen.getByRole("button", { name: "Remove new variant 2" }));
    expect(screen.getAllByPlaceholderText("+ New variant name")).toHaveLength(1);
    for (let i = 0; i < 99; i++) {
      await user.click(screen.getByRole("button", { name: "Add another name" }));
    }
    expect(screen.getAllByPlaceholderText("+ New variant name")).toHaveLength(100);
    expect(screen.queryByRole("button", { name: "Add another name" })).toBeNull();
  });

  it("takes a name that only a turned-off variant has, as the server does (W-3743)", async () => {
    mutateAsync.mockResolvedValue({ assignments: [], parentRemaining: 0, reference: "r" });
    mockChildren = [
      { id: "c1", name: "Blue", variantName: "Blue", currentStock: 0, isActive: false },
    ];
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "blue", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 5/ }));
    expect(mutateAsync.mock.calls[0][0].assignments).toEqual([
      { newVariant: { name: "blue" }, qty: 5 },
    ]);
  });

  it("shows complete names, takes a flavor whose complete name is free, and says the new name (W-3743)", async () => {
    const mint = { variantName: "Mint", currentStock: 0, nameIsWhole: true };
    mockChildren = [
      { id: "c1", name: "Acme Old - China - Mint", ...mint },
      { id: "c2", name: "Acme Old - Mint", ...mint },
    ];
    mutateAsync.mockResolvedValue({
      assignments: [
        { productId: "c1", variantName: "Mint", qty: 1, unitCost: 0, created: false },
        { productId: "c9", variantName: "Mint", qty: 5, unitCost: 0, created: true },
      ],
      parentRemaining: 0,
      reference: "r",
    });
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    expect(screen.getByText("Acme Old - China - Mint")).toBeInTheDocument();
    expect(screen.getByText("Acme Old - Mint")).toBeInTheDocument();
    await fill(user, 0, "Mint", "5");
    expect(screen.getByTestId("name-after-save")).toHaveTextContent(
      "Name will be: Acme Blank - Mint",
    );
    await user.click(screen.getByRole("button", { name: /^Assign 5/ }));
    expect(mutateAsync).toHaveBeenCalled();
    expect(await screen.findByText("Acme Blank - Mint")).toBeInTheDocument();
    expect(screen.getByText("Acme Old - China - Mint")).toBeInTheDocument();
  });

  it("refuses more than 100 rows at submit and says how many to remove", async () => {
    mockChildren = Array.from({ length: 101 }, (_, i) => ({
      id: `c${i}`,
      name: `V${i}`,
      variantName: `V${i}`,
      currentStock: 0,
    }));
    const user = userEvent.setup();
    renderWithProviders(
      <VariantSplitModal parent={{ ...parent, currentStock: 200 }} onClose={() => {}} />,
    );
    for (const input of screen.getAllByRole("spinbutton").slice(0, 101)) {
      fireEvent.change(input, { target: { value: "1" } });
    }
    await user.click(screen.getByRole("button", { name: /^Assign 101/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "One split takes up to 100 rows. Remove 1, then assign again.",
    );
    expect(mockToast).not.toHaveBeenCalled();
  }, 30_000);

  it("keeps Assign disabled when there is no stock to split", async () => {
    const user = userEvent.setup();
    renderWithProviders(
      <VariantSplitModal parent={{ ...parent, currentStock: 0 }} onClose={() => {}} />,
    );
    await fill(user, 0, "Red", "");
    expect(screen.getByRole("button", { name: "Assign" })).toBeDisabled();
  });

  it("links a name error to the name input and focuses it", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await user.type(screen.getByLabelText("Quantity for new variant 1"), "10");
    await user.click(screen.getByRole("button", { name: /^Assign/ }));
    const name = screen.getByLabelText("New variant name 1");
    expect(name).toHaveAccessibleDescription("Enter a name for this quantity.");
    expect(name).toHaveAttribute("aria-invalid", "true");
    expect(name).toHaveFocus();
  });

  it("puts the quantity error on the quantity input and focuses it", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "");
    await user.click(screen.getByRole("button", { name: "Assign" }));
    const qty = screen.getByLabelText("Quantity for new variant 1");
    expect(qty).toHaveAccessibleDescription("Enter a quantity for this name.");
    expect(qty).toHaveAttribute("aria-invalid", "true");
    expect(qty).toHaveFocus();
    expect(screen.getByLabelText("New variant name 1")).not.toHaveAttribute("aria-invalid");
  });

  it("focuses the new name input after Add another name", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    expect(screen.getByLabelText("New variant name 2")).toHaveFocus();
  });

  it("sends boxes and pieces per row, with a cost override only where one was set", async () => {
    mutateAsync.mockResolvedValue({ assignments: [], parentRemaining: 0, reference: "r" });
    const user = userEvent.setup();
    renderWithProviders(
      <VariantSplitModal parent={{ ...parent, unitsPerBox: 12 }} onClose={() => {}} />,
    );
    const set = (label: string, value: string) =>
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await fill(user, 0, "Red", "");
    set("Boxes for new variant 1", "2");
    set("Pieces for new variant 1", "3");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, "Blue", "");
    set("Boxes for new variant 2", "1");
    set("Pieces for new variant 2", "5");
    await user.click(screen.getAllByRole("button", { name: "Different cost?" })[1]);
    fireEvent.change(screen.getByPlaceholderText("0.0000"), { target: { value: "1.25" } });
    await user.click(screen.getByRole("button", { name: /^Assign 44/ }));
    expect(mutateAsync.mock.calls[0][0].assignments).toStrictEqual([
      { newVariant: { name: "Red" }, boxes: 2, pieces: 3 },
      { newVariant: { name: "Blue" }, boxes: 1, pieces: 5, unitCostOverride: 1.25 },
    ]);
  });

  const bareRed = () => [{ id: "c1", name: "Red", variantName: "Red", currentStock: 0 }];

  it("refuses the composed spelling of an existing bare variant on its row", async () => {
    mockChildren = bareRed();
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Acme Blank - Red", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 5/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    const err = screen.getByText(
      "This product already has this variant. Enter the quantity on its row above.",
    );
    expect(err.closest("tr")).toContainElement(screen.getByLabelText("Quantity for new variant 1"));
  });

  it("treats a bare and a composed spelling of one new name as a repeat", async () => {
    mockChildren = bareRed();
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Red", "10");
    await user.click(screen.getByRole("button", { name: "Add another name" }));
    await fill(user, 1, "Acme Blank - Red", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 15/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    const err = screen.getByText("This name is already in the list. Use one row per name.");
    expect(err.closest("tr")).toContainElement(screen.getByLabelText("Quantity for new variant 2"));
  });

  it("marks a name that is only the product name on its own row", async () => {
    const user = userEvent.setup();
    renderWithProviders(<VariantSplitModal parent={parent} onClose={() => {}} />);
    await fill(user, 0, "Acme Blank - ", "5");
    await user.click(screen.getByRole("button", { name: /^Assign 5/ }));
    expect(mutateAsync).not.toHaveBeenCalled();
    expect(screen.getByLabelText("New variant name 1")).toHaveAccessibleDescription(
      "A variant name can't be just the product name. Type what makes it different, such as a flavor or size.",
    );
  });
});
