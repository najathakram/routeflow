import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import NewExpensePage from "./page";

/** W-3715: each row of "Bulk add expenses" carries its own one-time key, so what was saved is never saved twice. */
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url.includes("categories") ? [{ id: "c1", name: "Acme Fuel" }] : [],
    })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/lib/api/suppliers", () => ({ useSuppliers: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));
jest.mock("@/components/SupplierSelect", () => ({ SupplierSelect: () => null }));

type Sent = { rowKey: string; amount: number };
const sent = (press: number): Sent[] => mockPost.mock.calls[press][1].expenses;
const amounts = () => [...document.querySelectorAll('input[type="number"]')] as HTMLInputElement[];
const setAmount = (i: number, value: string) =>
  fireEvent.change(amounts()[i], { target: { value } });
const save = async (presses: number) => {
  await waitFor(() => expect(screen.getByRole("button", { name: "Save all" })).toBeEnabled());
  fireEvent.click(screen.getByRole("button", { name: "Save all" }));
  await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(presses));
  await waitFor(() => expect(screen.getByRole("button", { name: "Save all" })).toBeEnabled());
};

/** Three complete rows; the two empty ones are never sent. */
async function threeRows() {
  renderWithProviders(<NewExpensePage />);
  fireEvent.click(screen.getByRole("button", { name: "Bulk add expenses" }));
  await waitFor(() =>
    expect(screen.getAllByRole("option", { name: "Acme Fuel" }).length).toBeGreaterThan(2),
  );
  const dates = document.querySelectorAll('input[type="date"]');
  const categories = screen.getAllByDisplayValue("Select…");
  for (const i of [0, 1, 2]) {
    fireEvent.change(dates[i], { target: { value: "2026-12-01" } });
    fireEvent.change(categories[i], { target: { value: "c1" } });
    setAmount(i, String((i + 1) * 10));
  }
}
beforeEach(() => jest.clearAllMocks());

it("answer lost, row 1 removed, again: the other rows go under their own keys", async () => {
  mockPost
    .mockRejectedValueOnce(Object.assign(new Error("Network Error"), { request: {} }))
    .mockResolvedValue({ data: { created: 2, errors: [], failed: [] } });
  await threeRows();
  await save(1);
  fireEvent.click(screen.getAllByTitle("Remove row")[0]);
  await save(2);
  expect(new Set(sent(0).map((r) => r.rowKey)).size).toBe(3);
  expect(sent(1)).toEqual(sent(0).slice(1));
  expect(mockPush).toHaveBeenCalledWith("/vendor-bills");
});

it("one bad row: only it stays (with the rows never sent), and it goes again under its own key", async () => {
  mockPost
    .mockImplementationOnce(async (_u: string, b: { expenses: Sent[] }) => ({
      data: { created: 2, errors: ["x"], failed: [{ rowKey: b.expenses[1].rowKey }] },
    }))
    .mockResolvedValue({ data: { created: 1, errors: [], failed: [] } });
  await threeRows();
  await save(1);
  expect(amounts().map((i) => i.value)).toEqual(["20", "", ""]);
  setAmount(0, "25");
  await save(2);
  expect(sent(1)).toEqual([{ ...sent(0)[1], amount: 25 }]);
});

it("a changed row whose first try was saved: marked, linked, and never sent as a second expense", async () => {
  const answer = (code: string) => async (_u: string, b: { expenses: Sent[] }) => ({
    data: { created: 0, errors: ["x"], failed: [{ rowKey: b.expenses[0].rowKey, code }] },
  });
  mockPost.mockImplementation(answer("EXPENSE_KEY_CONFLICT"));
  await threeRows();
  await save(1);
  expect(screen.getByRole("alert")).toHaveTextContent("Your first try saved the marked row");
  expect(screen.getByRole("link", { name: "See your expenses" })).toHaveAttribute(
    "href",
    "/vendor-bills?tab=other",
  );
  await save(2);
  expect(sent(1)[0].rowKey).toBe(sent(0)[0].rowKey);
  // deleted since: the row may be saved again, so it gets a new key
  mockPost.mockImplementation(answer("EXPENSE_REPLAY_TARGET_REMOVED"));
  await save(3);
  await save(4);
  expect(sent(3)[0].rowKey).not.toBe(sent(2)[0].rowKey);
});
