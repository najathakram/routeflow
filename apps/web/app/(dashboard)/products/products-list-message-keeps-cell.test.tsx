import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import ProductsPage from "./page";

setWideViewport();

/** W-3404: a message that closes must not close the cell someone is typing in. The real list, message and save hooks. */
type Row = Record<string, unknown> & { id: string };
let mockRows: Row[];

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
    const row = { ...mockRows.find((r) => r.id === id)! };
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

const row = (name: RegExp) => screen.getByRole("row", { name });

beforeEach(() => {
  jest.useFakeTimers({ advanceTimers: true });
  const base = { kind: "STANDARD", unit: "each", isActive: true, currentStock: 0 };
  mockRows = [
    { ...base, id: "p1", name: "Widget", sku: "W-1", unitsPerBox: null, pricePerUnit: "15.00" },
    { ...base, id: "p2", name: "Gadget", sku: "G-1", unitsPerBox: 7, pricePerUnit: "3.00" },
  ];
});
afterEach(() => jest.useRealTimers());

it("24 typed in the next row is still there after the message closes, and saves as 24", async () => {
  const user = userEvent.setup({ advanceTimers: jest.advanceTimersByTime });
  renderWithProviders(<ProductsPage />);
  await user.click(screen.getByRole("button", { name: /quick edit/i }));
  await screen.findByRole("row", { name: /Widget/ });
  await user.click(within(row(/Widget/)).getByTitle("Add unitsPerBox"));
  await user.type(within(row(/Widget/)).getByRole("spinbutton"), "5{Enter}");
  await screen.findByText("unitsPerBox updated");

  await user.click(within(row(/Gadget/)).getByTitle("Click to edit unitsPerBox"));
  const box = within(row(/Gadget/)).getByRole("spinbutton");
  await user.clear(box);
  await user.type(box, "24");
  act(() => jest.advanceTimersByTime(30_000));
  expect(screen.queryByText("unitsPerBox updated")).toBeNull();
  expect(within(row(/Gadget/)).getByRole("spinbutton")).toHaveValue(24);
  await user.keyboard("{Enter}");
  await waitFor(() => expect(mockRows[1].unitsPerBox).toBe(24));
});
