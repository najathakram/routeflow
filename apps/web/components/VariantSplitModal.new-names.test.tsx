import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen } from "@/test-utils/render";
import { VariantSplitModal } from "./VariantSplitModal";

const mutateAsync = jest.fn();
let mockChildren: Array<{ id: string; name: string; variantName: string; currentStock: number }> =
  [];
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
  mockChildren = [];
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
    expect(screen.getByText("This name is already in the list.")).toBeInTheDocument();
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
    const err = screen.getByText("This name already exists for this product.");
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
});
