import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import ProductsPage from "./page";

setWideViewport();

/** W-3404: the real list, message and save hooks; only the network is made up. */
type Row = Record<string, unknown> & { id: string };
let mockRows: Row[];
/** Runs at each PATCH before it is answered. */
const mockPatch = jest.fn();

jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/products",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => (
    <a href={href} {...rest}>
      {children}
    </a>
  ),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api-client", () => {
  const actual = jest.requireActual("@/lib/api-client");
  const meta = { total: 2, page: 1, limit: 50, totalPages: 1 };
  actual.apiClient.get = (url: string) =>
    Promise.resolve({
      data:
        url === "/products"
          ? { data: mockRows, meta }
          : url === "/products/categories"
            ? []
            : url === "/users/me/permissions"
              ? { groups: ["PRICING"] }
              : {},
    });
  actual.apiClient.patch = async (url: string, body: Record<string, unknown>) => {
    const id = url.split("/").pop();
    const row = { ...mockRows.find((r) => r.id === id)!, ...(await mockPatch({ id, ...body })) };
    const { expectedUnitsPerBox: _held, ...written } = body;
    Object.assign(row, written);
    mockRows = mockRows.map((r) => (r.id === id ? row : r));
    return { data: row };
  };
  return actual;
});
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/tier-labels", () => ({ useTierLabels: () => ({ data: undefined }) }));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/components/ProductCreateModal", () => ({ ProductCreateModal: () => null }));
jest.mock("@/components/GroupAsVariantsModal", () => ({ GroupAsVariantsModal: () => null }));
jest.mock("@/components/AssignToSectionModal", () => ({ AssignToSectionModal: () => null }));
jest.mock("@/components/family/NewFamilyButton", () => ({ NewFamilyButton: () => null }));
jest.mock("@/components/restrictions/RestrictMenu", () => ({ RestrictMenu: () => null }));
jest.mock("@/components/restrictions/SelectAllMatching", () => ({ SelectAllMatching: () => null }));
jest.mock("./_components/ProductsExportButton", () => ({ ProductsExportButton: () => null }));

type User = ReturnType<typeof userEvent.setup>;
const saves = () => mockPatch.mock.calls.map((c) => c[0] as Record<string, unknown>);
const WORDS = /the price didn't change/;
/** The message itself, not the copy a screen reader is told. */
const IN_MESSAGE = { selector: "li div" };
const row = (name: RegExp) => screen.getByRole("row", { name });
const cell = async (user: User, name: RegExp, title: string) => {
  await user.click(within(row(name)).getByTitle(title));
  return within(row(name)).getByRole("spinbutton");
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPatch.mockResolvedValue({});
  const base = { kind: "STANDARD", unit: "each", isActive: true, currentStock: 0 };
  mockRows = [
    { ...base, id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null, pricePerUnit: "15.00" },
    { ...base, id: "p2", name: "Gadget", sku: "G-1", unitsPerBox: 7, pricePerUnit: "3.00" },
  ];
});
afterEach(() => jest.useRealTimers());

async function openList(user: User) {
  renderWithProviders(<ProductsPage />);
  await user.click(screen.getByRole("button", { name: /quick edit/i }));
  await screen.findByRole("row", { name: /Widget/ });
}
/** Widget gets a size on the list. */
async function sizeWidget(user: User, size: string, title = "Add unitsPerBox") {
  const box = await cell(user, /Widget/, title);
  await user.clear(box);
  await user.type(box, `${size}{Enter}`);
}
async function typePrice(user: User, price: string) {
  const box = await cell(user, /Widget/, "Edit price");
  fireEvent.change(box, { target: { value: price } });
  // The list draws the box anew at every key, so it is looked up again.
  fireEvent.keyDown(within(row(/Widget/)).getByRole("spinbutton"), { key: "Enter" });
}

describe("W-3404: a box size set on the products list", () => {
  it("W3: 24 typed in the next row is still there after the message closes, and saves as 24", async () => {
    jest.useFakeTimers({ advanceTimers: true });
    const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
    await openList(user);
    await sizeWidget(user, "5");
    await screen.findByText("unitsPerBox updated");

    const box = await cell(user, /Gadget/, "Click to edit unitsPerBox");
    await user.clear(box);
    await user.type(box, "24");
    act(() => jest.advanceTimersByTime(30_000));
    expect(screen.queryByText("unitsPerBox updated")).toBeNull();
    expect(within(row(/Gadget/)).getByRole("spinbutton")).toHaveValue(24);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(saves()[1]).toMatchObject({ id: "p2", unitsPerBox: 24 }));
  });

  it("W4: a size save shows one message; its figures come from the answer", async () => {
    const user = userEvent.setup();
    await openList(user);
    mockPatch.mockResolvedValue({ pricePerUnit: "16.00" }); // changed elsewhere: the row still says 15.00
    await sizeWidget(user, "5");
    const said = await screen.findByText(WORDS, IN_MESSAGE);
    expect(said).toHaveTextContent(
      "Widget: the price didn't change, so $16.00 is now for a box of 5 ($3.20 a piece). To sell a box of 5 at $16.00 a piece, the price needs to be $80.00.",
    );
    expect(within(said.closest("li")!).getByText("unitsPerBox updated")).toBeInTheDocument();
    expect(screen.getAllByLabelText("Dismiss")).toHaveLength(1);
    expect(saves()).toHaveLength(1);
  });

  it("W5: 72.00 typed by hand afterwards: the words go, 72.00 stays, and the only saves are the person's own", async () => {
    const user = userEvent.setup();
    await openList(user);
    await sizeWidget(user, "5");
    await screen.findByText(WORDS, IN_MESSAGE);
    await typePrice(user, "72");
    await screen.findByText("Price updated");
    expect(screen.queryByText(WORDS, IN_MESSAGE)).toBeNull();
    expect(mockRows[0].pricePerUnit).toBe("72.00");
    expect(saves()).toEqual([
      expect.objectContaining({ id: "p1", unitsPerBox: 5 }),
      expect.objectContaining({ id: "p1", pricePerUnit: "72.00" }),
    ]);
  });

  it("W5: the words go when that price save fails too", async () => {
    const user = userEvent.setup();
    await openList(user);
    await sizeWidget(user, "5");
    await screen.findByText(WORDS, IN_MESSAGE);
    mockPatch.mockRejectedValue(new Error("lost"));
    await typePrice(user, "72");
    await screen.findByText("Failed to update price");
    expect(screen.queryByText(WORDS, IN_MESSAGE)).toBeNull();
  });

  it("W5: the list's Undo and Redo take the words away, and send only the size", async () => {
    const user = userEvent.setup();
    await openList(user);
    await sizeWidget(user, "5");
    await screen.findByText(WORDS, IN_MESSAGE);
    await user.click(screen.getByTitle("Undo last change"));
    await screen.findByText(/^Undone: Widget/);
    expect(screen.queryByText(WORDS, IN_MESSAGE)).toBeNull();
    await sizeWidget(user, "6");
    await screen.findByText(WORDS, IN_MESSAGE);
    await user.click(screen.getByTitle("Undo last change"));
    await waitFor(() => expect(saves()).toHaveLength(4));
    await user.click(await screen.findByTitle("Redo last undone change"));
    await waitFor(() => expect(saves()).toHaveLength(5));
    await screen.findByText(/^Redone: Widget/);
    expect(screen.queryByText(WORDS, IN_MESSAGE)).toBeNull();
    expect(saves().map((s) => s.unitsPerBox)).toEqual([5, null, 6, null, 6]);
    expect(saves().filter((s) => "pricePerUnit" in s)).toEqual([]);
  });

  it("W6: a second size replaces the words", async () => {
    const user = userEvent.setup();
    await openList(user);
    await sizeWidget(user, "5");
    await screen.findByText(WORDS, IN_MESSAGE);
    await sizeWidget(user, "6", "Click to edit unitsPerBox");
    await screen.findByText(/is now for a box of 6/, IN_MESSAGE);
    expect(screen.getAllByText(WORDS, IN_MESSAGE)).toHaveLength(1);
  });
});
