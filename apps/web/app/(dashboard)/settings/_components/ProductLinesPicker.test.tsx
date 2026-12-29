import * as React from "react";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { ProductTotalsCard } from "./ProductTotalsCard";

// W-2719: RouteFlow finds the product lines, the business adds them in one tap, on the Total by product card.

const product = (name: string, pricePerUnit = "10.00") => ({
  id: name,
  name,
  pricePerUnit,
  isActive: true,
  parentProductId: null,
  parent: null,
});
const KITS = ["Mango", "Lime", "Grape"].map((f) => product(`Acme Kit 30K ${f} 5-CT`));
const SCENTS = ["Rose", "Oud", "Musk"].map((f) => product(`Acme Scent - ${f}`));

let mockLines: string[] = [];
let mockProducts: unknown[] = [];
let mockSaveFails = false;
let mockReadFails = false;
let mockHold: Promise<void> | undefined;
const mockPatch = jest.fn();
const mockGet = jest.fn();
const mockToast = jest.fn();

jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: async (url: string, cfg?: unknown) => {
      mockGet(url, cfg);
      if (url !== "/products")
        return { data: { productTotalsPlaces: ["invoices"], productLineNames: mockLines } };
      if (mockReadFails) throw new Error("down");
      return { data: { data: mockProducts } };
    },
    // the server's own rule: lines added and taken off, the rest of its list as it stands
    patch: async (url: string, body: { productLinesOn?: string[]; productLinesOff?: string[] }) => {
      mockPatch(url, body);
      await mockHold;
      if (mockSaveFails) throw new Error("down");
      mockLines = mockLines
        .filter((n) => !body.productLinesOff?.includes(n))
        .concat(body.productLinesOn ?? []);
      return { data: { productTotalsPlaces: ["invoices"], productLineNames: mockLines } };
    },
  },
}));

beforeEach(() => {
  mockLines = [];
  mockProducts = [...KITS, ...SCENTS, product("Acme Tray")];
  mockSaveFails = mockReadFails = false;
  mockHold = undefined;
  [mockPatch, mockGet, mockToast].forEach((m) => m.mockClear());
});

const box = (name: string | RegExp) => screen.getByRole("checkbox", { name });
const button = (name: string) => screen.getByRole("button", { name });
const catalogReads = () => mockGet.mock.calls.filter(([url]) => url === "/products");
const find = async () => {
  renderWithProviders(<ProductTotalsCard />);
  await userEvent.click(await screen.findByRole("button", { name: "Find product lines" }));
};

describe("ProductLinesPicker (W-2719)", () => {
  it("reads the catalog only when asked, and offers what it found: sure lines ticked", async () => {
    renderWithProviders(<ProductTotalsCard />);
    const ask = await screen.findByRole("button", { name: "Find product lines" });
    expect(catalogReads()).toHaveLength(0);
    await userEvent.click(ask);
    expect(await screen.findByRole("checkbox", { name: "Acme Kit 30K 3 products" })).toBeChecked();
    expect(catalogReads()).toHaveLength(1);
    expect(catalogReads()[0][1]).toEqual({ params: { isActive: true, limit: 0 } });
    const check = screen.getByRole("group", { name: "Check these first" });
    expect(check).toHaveAccessibleDescription("Their prices differ, or the name has no size.");
    expect(within(check).getByRole("checkbox")).toBe(box("Acme Scent 3 products"));
    expect(box("Acme Scent 3 products")).not.toBeChecked();
    expect(within(check).getByText("Acme Scent - Oud")).toBeInTheDocument();
    const open = within(check).getByText(/^Show products/);
    expect(open.tagName).toBe("SUMMARY");
    expect(open).toHaveClass("py-3.5"); // 16 px of text and 2 x 14: a 44 px target
    expect(button("Add 1 product line")).toBeEnabled();
  });

  it("adds what is ticked in one tap, and keeps the keyboard on the card", async () => {
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Scent/ }));
    await userEvent.click(button("Add 2 product lines"));
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productLinesOn: ["Acme Kit 30K", "Acme Scent"],
    });
    const added = await screen.findByRole("group", { name: "Added" });
    expect(within(added).getAllByRole("checkbox")).toHaveLength(2);
    await screen.findByText("No new product lines found.");
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Product lines" })).toHaveFocus(),
    );
    expect(mockToast).toHaveBeenCalledWith({ variant: "success", title: "Product lines saved" });
  });

  it("a save that fails says so and keeps the ticks", async () => {
    mockSaveFails = true;
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Scent/ }));
    await userEvent.click(box(/Acme Kit 30K/));
    await userEvent.click(button("Add 1 product line"));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Couldn't save the product lines", variant: "error" }),
      ),
    );
    expect(box(/Acme Scent/)).toBeChecked();
    expect(box(/Acme Kit 30K/)).not.toBeChecked();
    expect(button("Add 1 product line")).toBeEnabled();
    expect(screen.queryByRole("group", { name: "Added" })).toBeNull();
  });

  it("nothing ticked saves nothing", async () => {
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Kit 30K/ }));
    await userEvent.click(button("Add 0 product lines"));
    expect(button("Add 0 product lines")).toHaveAttribute("aria-disabled", "true");
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("clearing an added line removes that line only, focus kept while it saves", async () => {
    mockLines = ["Acme Jar 2g Twin", "Acme Pod 5K", "Acme Jar 2g", "ACME JAR 2G"];
    let answer!: () => void;
    mockHold = new Promise((yes) => (answer = yes));
    renderWithProviders(<ProductTotalsCard />);
    const jar = await screen.findByRole("checkbox", { name: "Acme Jar 2g Acme Jar 2g Twin" });
    expect(jar).toBeChecked();
    await userEvent.click(jar);
    // every spelling of the line, never the longer one picked on its own
    expect(mockPatch).toHaveBeenCalledWith("/settings/invoice", {
      productLinesOff: ["Acme Jar 2g", "ACME JAR 2G"],
    });
    await waitFor(() => expect(jar).toHaveAttribute("aria-disabled", "true"));
    expect(jar).not.toBeChecked();
    expect(jar).toHaveFocus();
    await userEvent.click(box("Acme Pod 5K"));
    expect(mockPatch).toHaveBeenCalledTimes(1);
    await act(async () => answer());
    expect(await screen.findByRole("checkbox", { name: "Acme Jar 2g Twin" })).toBeChecked();
    expect(jar).not.toBeInTheDocument();
    expect(box("Acme Pod 5K")).toBeChecked();
    expect(catalogReads()).toHaveLength(0);
  });

  it("after a removal the next box has the focus and the view stays", async () => {
    mockLines = ["Acme Bar 1K", "Acme Cup 2K", "Acme Pod 3K"];
    const focus = jest.spyOn(HTMLElement.prototype, "focus");
    renderWithProviders(<ProductTotalsCard />);
    await userEvent.click(await screen.findByRole("checkbox", { name: "Acme Cup 2K" }));
    await waitFor(() => expect(box("Acme Pod 3K")).toHaveFocus());
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    await userEvent.click(box("Acme Pod 3K"));
    await waitFor(() => expect(box("Acme Bar 1K")).toHaveFocus());
    await userEvent.click(box("Acme Bar 1K"));
    await waitFor(() =>
      expect(screen.getByRole("heading", { name: "Product lines" })).toHaveFocus(),
    );
    expect(focus).toHaveBeenLastCalledWith({ preventScroll: true });
    focus.mockRestore();
  });

  it("a line that was taken off comes back without its tick", async () => {
    await find();
    await userEvent.click(await screen.findByRole("button", { name: "Add 1 product line" }));
    await screen.findByRole("group", { name: "Added" });
    await userEvent.click(box("Acme Kit 30K"));
    expect(
      await screen.findByRole("checkbox", { name: "Acme Kit 30K 3 products" }),
    ).not.toBeChecked();
    expect(button("Add 0 product lines")).toBeInTheDocument();
  });

  it("one Undo takes back what the last tap added, and nothing else", async () => {
    mockLines = ["Acme Pod 5K"];
    const undo = () => screen.queryByRole("button", { name: "Undo adding 2 product lines" });
    await find();
    await userEvent.click(await screen.findByRole("checkbox", { name: /Acme Scent/ }));
    expect(undo()).toBeNull();
    mockSaveFails = true;
    await userEvent.click(button("Add 2 product lines"));
    await waitFor(() => expect(mockToast).toHaveBeenCalled());
    expect(undo()).toBeNull();
    mockSaveFails = false;
    await userEvent.click(button("Add 2 product lines"));
    await waitFor(() => expect(undo()).toBeVisible());
    await userEvent.click(undo()!);
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", {
      productLinesOff: ["Acme Kit 30K", "Acme Scent"],
    });
    await waitFor(() => expect(undo()).toBeNull());
    expect(box("Acme Pod 5K")).toBeChecked();
    expect(button("Add 2 product lines")).toBeInTheDocument();
  });

  it("Undo stands right after the Add button while doubtful lines remain, with its own number", async () => {
    mockLines = ["Acme Jar 2g Twin"];
    mockProducts = [
      ...KITS,
      ...SCENTS,
      ...["Red", "Blue", "Gray"].map((f) => product(`Acme Cup 5oz ${f}`)),
    ];
    await find();
    await userEvent.click(await screen.findByRole("button", { name: "Add 2 product lines" }));
    const undo = await screen.findByRole("button", { name: "Undo adding 2 product lines" });
    expect(button("Add 0 product lines")).toHaveFocus();
    expect(button("Add 0 product lines").nextElementSibling).toBe(undo);
    await userEvent.click(box("Acme Cup 5oz")); // one of the two is cleared by hand
    await userEvent.click(
      await screen.findByRole("button", { name: "Undo adding 1 product line" }),
    );
    expect(mockPatch).toHaveBeenLastCalledWith("/settings/invoice", {
      productLinesOff: ["Acme Kit 30K"],
    });
    expect(await screen.findByRole("checkbox", { name: "Acme Jar 2g Twin" })).toBeChecked();
  });

  it("says when there is nothing new, and when the products can't be read", async () => {
    mockProducts = [product("Acme Tray")];
    await find();
    expect(await screen.findByText("No new product lines found.")).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Add/ })).toBeNull();
    mockReadFails = true;
    await userEvent.click(button("Find product lines"));
    expect(await screen.findByText("Couldn't read your products.")).toBeVisible();
    mockReadFails = false;
    mockProducts = KITS;
    await userEvent.click(button("Find product lines"));
    expect(await screen.findByRole("checkbox", { name: /Acme Kit 30K/ })).toBeChecked();
  });
});
