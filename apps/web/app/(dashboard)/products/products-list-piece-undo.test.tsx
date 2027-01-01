import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { setWideViewport } from "@/test-utils/viewport";
import ProductsPage from "./page";

setWideViewport();

/**
 * W-3898: "Same per piece" moves a product's prices with its box size, so a price from before it doesn't fit the new box.
 * The real list, question and save hooks over a small server that moves the prices as the real one does.
 */
type Row = Record<string, unknown> & { id: string };
let mockRows: Row[];
let mockSaves: Record<string, unknown>[];
const mockMove = (row: Row, by: number) => {
  for (const k of ["pricePerUnit", "priceTier2"]) row[k] = (Number(row[k]) * by).toFixed(2);
};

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
              : url.endsWith("/price-question")
                ? { perPiece: true, list: null, own: null, promotion: null }
                : (mockRows.find((r) => url === `/products/${r.id}`) ?? {}),
    });
  actual.apiClient.patch = async (url: string, body: Record<string, unknown>) => {
    const id = url.split("/").pop();
    const row = { ...mockRows.find((r) => r.id === id)! };
    const { expectedUnitsPerBox: _held, priceAnswer, packReading, ...written } = body;
    if (written.unitsPerBox && Number(row.currentStock) && !packReading)
      throw { response: { status: 409, data: { code: "PACK_READING_REQUIRED" } } };
    mockSaves.push(written);
    const by = Number(written.unitsPerBox) / Number(row.unitsPerBox);
    if (priceAnswer === "piece") mockMove(row, by);
    Object.assign(row, written);
    mockRows = mockRows.map((r) => (r.id === id ? row : r));
    return { data: { ...row, priceReading: priceAnswer } };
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

type User = ReturnType<typeof userEvent.setup>;
const type = async (user: User, name: RegExp, field: string, was: string, value: string) => {
  await user.click(within(row(name)).getByTitle(`Click to edit ${field}`));
  const box = within(row(name)).getByDisplayValue(was);
  await user.clear(box);
  await user.type(box, `${value}{Enter}`);
};
const tier2 = async (user: User, name: RegExp, value: string) => {
  const before = mockSaves.length;
  await type(user, name, "priceTier2", "10.00", value);
  await waitFor(() => expect(mockSaves).toHaveLength(before + 1));
  await within(row(name)).findByText(Number(value).toFixed(2));
};
const sizeTo12 = async (user: User) => {
  await type(user, /Cola/, "unitsPerBox", "24", "12");
  await user.click(await screen.findByRole("button", { name: "Same per piece" }));
  await waitFor(() => expect(mockRows[0].unitsPerBox).toBe(12));
  await within(row(/Cola/)).findByText("$6.00");
};
const open = async () => {
  const user = userEvent.setup();
  renderWithProviders(<ProductsPage />);
  await user.click(screen.getByRole("button", { name: /quick edit/i }));
  await screen.findByRole("row", { name: /Cola/ });
  return user;
};

beforeEach(() => {
  mockSaves = [];
  const base = { kind: "STANDARD", unit: "case", isActive: true, currentStock: 0, unitsPerBox: 24 };
  const low = { priceTier3: "1.00", priceTier4: "1.00", priceTier5: "1.00" };
  const prices = { pricePerUnit: "12.00", priceTier2: "10.00", ...low };
  mockRows = [
    { ...base, ...prices, id: "p1", name: "Acme Cola", sku: "C-1" },
    { ...base, ...prices, id: "p2", name: "Acme Lime", sku: "L-1" },
  ];
});

it("Undo from before the answer is gone for that product (it put 10.00 on the box of 12), and stays for another", async () => {
  const user = await open();
  await tier2(user, /Lime/, "8");
  await tier2(user, /Cola/, "9");
  await sizeTo12(user);
  expect(mockRows[0].priceTier2).toBe("4.50");
  await user.click(screen.getByTitle("Undo last change"));
  await waitFor(() => expect(mockRows[1].priceTier2).toBe("10.00"));
  expect(mockRows[0].priceTier2).toBe("4.50");
  await waitFor(() => expect(screen.queryByTitle("Undo last change")).toBeNull());
});

it("Redo from before the answer is gone too: 9.00 isn't put on the box of 12", async () => {
  const user = await open();
  await tier2(user, /Cola/, "9");
  await user.click(screen.getByTitle("Undo last change"));
  await screen.findByTitle("Redo last undone change");
  await within(row(/Cola/)).findByText("10.00");
  await sizeTo12(user);
  await waitFor(() => expect(screen.queryByTestId("undo-redo-bar")).toBeNull());
  expect(mockRows[0].priceTier2).toBe("5.00");
});

it("a price box that was open over the answer closes: 12.00 isn't saved for the box of 12", async () => {
  const user = await open();
  await user.click(within(row(/Cola/)).getByTitle("Edit price"));
  expect(within(row(/Cola/)).getByDisplayValue("12.00")).toBeInTheDocument();
  await type(user, /Cola/, "unitsPerBox", "24", "12");
  await user.click(await screen.findByRole("button", { name: "Same per piece" }));
  expect(await within(row(/Cola/)).findByText("$6.00")).toBeInTheDocument();
});

it("answered in another window: Undo and Redo save the price for the box as it is now, 5.00 and 4.50", async () => {
  const user = await open();
  await tier2(user, /Cola/, "9");
  mockRows[0] = { ...mockRows[0], unitsPerBox: 12 };
  mockMove(mockRows[0], 0.5);
  await user.click(screen.getByTitle("Undo last change"));
  await waitFor(() => expect(mockSaves.at(-1)).toEqual({ priceTier2: "5.00" }));
  await user.click(await screen.findByTitle("Redo last undone change"));
  await waitFor(() => expect(mockSaves.at(-1)).toEqual({ priceTier2: "4.50" }));
});

it("only the size changed in another window: Undo puts back 10.00, as it did", async () => {
  const user = await open();
  await tier2(user, /Cola/, "9");
  mockRows[0] = { ...mockRows[0], unitsPerBox: 12 };
  await user.click(screen.getByTitle("Undo last change"));
  await waitFor(() => expect(mockSaves.at(-1)).toEqual({ priceTier2: "10.00" }));
});

it("only the stock was asked about: the price stays 9.00, and its Undo stays", async () => {
  mockRows[0] = { ...mockRows[0], unitsPerBox: null, currentStock: 5 };
  const user = await open();
  await tier2(user, /Cola/, "9");
  await user.click(within(row(/Cola/)).getByTitle("Add unitsPerBox"));
  await user.type(within(row(/Cola/)).getByRole("spinbutton"), "12{Enter}");
  await user.click(await screen.findByRole("button", { name: "A box" }));
  const pieces = await screen.findByRole("button", { name: "Pieces" });
  await waitFor(() => expect(pieces).toBeEnabled());
  await user.click(pieces);
  await waitFor(() => expect(mockRows[0].unitsPerBox).toBe(12));
  await user.click(await screen.findByTitle("Undo last change"));
  await waitFor(() => expect(mockSaves.at(-1)).toEqual({ priceTier2: "10.00" }));
});
