import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import ProductsPage from "./page";

setWideViewport();
// jsdom has no pointer capture, and the toast asks for it on every press.
Element.prototype.hasPointerCapture = () => false;

/** W-3404 L1: a box size set on the list, the offer pressed, then the list's own undo bar. Harness of products-list-family-undo. */
const mockSave = jest.fn();
let mockRow: Record<string, unknown>;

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
  actual.apiClient.get = (url: string) =>
    Promise.resolve({
      data:
        url === "/products/p1"
          ? mockRow
          : url === "/order-templates"
            ? { data: [] }
            : url === "/billing/subscription"
              ? { flags: [] }
              : url === "/users/me/permissions"
                ? { groups: ["PRICING"] }
                : {},
    });
  return actual;
});
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/products", () => ({
  useProducts: () => ({
    data: { data: [mockRow], meta: { total: 1, page: 1, limit: 50, totalPages: 1 } },
    isLoading: false,
    isError: false,
  }),
  useProductCategories: () => ({ data: undefined }),
  previewFamilyMove: jest.fn(),
  useUpdateProduct: () => ({ mutate: jest.fn(), mutateAsync: mockSave, isPending: false }),
  useBulkDeleteProducts: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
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
const saves = () => mockSave.mock.calls.map((c) => c[0] as Record<string, unknown>);
const undoBar = (user: User) => user.click(screen.getByTitle("Undo last change"));

beforeEach(() => {
  jest.clearAllMocks();
  mockRow = {
    id: "p1",
    kind: "STANDARD",
    name: "Widget",
    sku: "W-1",
    unit: "each",
    unitsPerBox: 7,
    pricePerUnit: "15.00",
    priceTier2: "13.00",
    isActive: true,
    currentStock: 0,
  };
  mockSave.mockImplementation(async ({ id: _id, ...patch }: Record<string, unknown>) => {
    mockRow = { ...mockRow, ...patch };
    return { id: "p1" };
  });
});

/** Size 7 to 14 on the list, then "Use $30.00 a box". */
async function sizeThenTap(user: User) {
  renderWithProviders(<ProductsPage />);
  await user.click(screen.getByRole("button", { name: /quick edit/i }));
  const row = screen.getByRole("row", { name: /Widget/ });
  await user.click(within(row).getByText("7"));
  const box = within(row).getByDisplayValue("7");
  await user.clear(box);
  await user.type(box, "14{Enter}");
  await user.click(await screen.findByRole("button", { name: "Use $30.00 a box" }));
  await screen.findByText("Widget: a box of 14 is now $30.00.");
}
const FORTH = { pricePerUnit: "30.00", priceTier2: "26.00", expectedUnitsPerBox: 14 };
const OLD = { pricePerUnit: "15.00", priceTier2: "13.00", expectedUnitsPerBox: 14 };

describe("W-3404 L1: the box price from the message goes on the list's undo bar", () => {
  it("the undo bar gives the price back first, then the size", async () => {
    const user = userEvent.setup();
    await sizeThenTap(user);
    expect(saves()[1]).toEqual({ id: "p1", ...FORTH });

    await undoBar(user);
    await waitFor(() => expect(saves()[2]).toEqual({ id: "p1", ...OLD }));
    await screen.findByText(/^Undone: Widget . pricePerUnit$/);
    await undoBar(user);
    await waitFor(() => expect(saves()[3]).toMatchObject({ id: "p1", unitsPerBox: 7 }));
    expect(saves()[3]).not.toHaveProperty("pricePerUnit");
  });

  it("the message's own Undo takes the price off the bar: the bar then gives back the size", async () => {
    const user = userEvent.setup();
    await sizeThenTap(user);

    const message = screen.getByText("Widget: a box of 14 is now $30.00.").closest("li")!;
    await user.click(within(message).getByRole("button", { name: "Undo" }));
    await waitFor(() => expect(saves()[2]).toEqual({ id: "p1", ...OLD }));
    await React.act(async () => {});
    await undoBar(user);
    await waitFor(() => expect(saves()[3]).toMatchObject({ id: "p1", unitsPerBox: 7 }));
  });
});
