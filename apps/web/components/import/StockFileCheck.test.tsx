import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { InventoryImportRow } from "@routeflow/types";
import { apiClient } from "@/lib/api-client";
import { renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import SettingsImportPage from "@/app/(dashboard)/settings/import/page";

/** W-3418 (G4 "The stock file"): the import page as a person uses it, and the exact requests it sends. */
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", username: "x", role: "TENANT_ADMIN" } }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
/** One array for good: the page's cards keep it in an effect, so a new one per render would never stop rendering. */
const mockNone: never[] = [];
jest.mock("@/lib/api/import-resolution", () => ({
  useIncompleteProducts: () => ({ data: mockNone, isLoading: false }),
  useCompleteSetup: () => ({ mutate: jest.fn() }),
}));
jest.mock("@/lib/api/numbering", () => ({
  ...jest.requireActual("@/lib/api/numbering"),
  useNumberingSettings: () => ({ data: mockNone, isLoading: false }),
  useUpdateNumbering: () => ({ mutate: jest.fn() }),
}));

const post = apiClient.post as jest.Mock;
const SAVED = 1_700_000_000_000;

const row = (over: Partial<InventoryImportRow>) =>
  ({
    row: 2,
    label: "Cherry",
    productName: "Cherry",
    status: "set",
    reason: null,
    fromPieces: 985,
    toPieces: 1000,
    ...over,
  }) as InventoryImportRow;

const cherry = row({
  file: {
    figure: 985,
    says: ["With the time: 985, 15 sold since 8:14 AM on invoices 1040 and 1041."],
  },
});
const grape = row({ row: 3, label: "Grape", productName: "Grape", fromPieces: 40, toPieces: 30 });
const lemon = row({ row: 4, label: "Lemon", status: "unchanged", fromPieces: 7, toPieces: 7 });
const mystery = row({
  row: 5,
  label: "Mystery",
  productName: null,
  status: "skipped",
  reason: "matched no product",
});

const importButton = () => screen.getByRole("button", { name: /Import Inventory stock levels/ });
/** The stock card's own body: its Import button stands beside its file field. */
const fileField = () =>
  screen
    .getByText(/Update stock quantities from a CSV file/)
    .closest(".rounded-xl")!
    .querySelector('input[type="file"]') as HTMLInputElement;
const calls = () =>
  post.mock.calls.map(([url, form]: [string, FormData]) => ({
    url,
    file: (form.get("file") as File | null)?.name,
    page: form.has("page") ? JSON.parse(form.get("page") as string) : undefined,
  }));

async function choose(rows: InventoryImportRow[] | "fails") {
  post.mockImplementation((url: string) =>
    url.includes("dryRun")
      ? rows === "fails"
        ? Promise.reject(new Error("offline"))
        : Promise.resolve({ data: { dryRun: true, rows, errors: [] } })
      : Promise.resolve({ data: { updated: 1, created: 0, skipped: 0, errors: [], rows: [] } }),
  );
  renderWithProviders(<SettingsImportPage />);
  await userEvent.upload(
    fileField(),
    new File(["SKU,Closing Stock\n"], "stock.csv", { type: "text/csv", lastModified: SAVED }),
  );
  await waitFor(() => expect(importButton()).toBeEnabled());
}

describe("W-3418: the stock file, before Import", () => {
  beforeEach(() => post.mockReset());

  it("choosing the file runs the check, with both clocks, and shows both figures and the sales", async () => {
    await choose([lemon, grape, cherry, mystery]);
    expect(calls()).toEqual([
      {
        url: "/import/inventory?dryRun=true",
        file: "stock.csv",
        page: { clock: expect.any(Number), saved: SAVED },
      },
    ]);
    const items = within(screen.getByTestId("stock-file-check")).getAllByRole("listitem");
    expect(items.map((i) => i.textContent)).toEqual([
      "Cherry: file 1,000. With the time: 985, 15 sold since 8:14 AM on invoices 1040 and 1041.",
      "Grape: 40 → 30",
      "Mystery: matched no product",
    ]);
    expect(screen.getByText("1 row stays as it is.")).toBeInTheDocument();
  });

  it("a check that fails stops nobody: Import sends the file as before", async () => {
    await choose("fails");
    expect(screen.queryByTestId("stock-file-check")).not.toBeInTheDocument();
    await userEvent.click(importButton());
    await waitFor(() => expect(post).toHaveBeenCalledTimes(2));
    expect(calls()[1]).toEqual({ url: "/import/inventory", file: "stock.csv", page: undefined });
  });
});
