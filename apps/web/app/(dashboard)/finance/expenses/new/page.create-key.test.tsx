import * as React from "react";
import { screen, fireEvent, waitFor, renderWithProviders } from "@/test-utils/render";
import NewExpensePage from "./page";

/** W-3004: New expense and mileage send one Idempotency-Key per try. */

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async (url: string) => ({
      data: url.includes("categories")
        ? [{ id: "c1", name: "Acme Fuel" }]
        : url.includes("mileage")
          ? [{ id: "r1", startDate: "2020-01-01", ratePerUnit: 1 }]
          : [],
    })),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));
jest.mock("@/lib/api/suppliers", () => ({ useSuppliers: () => ({ data: { data: [] } }) }));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));
jest.mock("@/components/SupplierSelect", () => ({ SupplierSelect: () => null }));

const fail = (status: number, data: object) =>
  Object.assign(new Error("x"), { response: { status, data } });
const keys = () => mockPost.mock.calls.map((c) => c[2]?.headers?.["Idempotency-Key"]);
beforeEach(() => jest.clearAllMocks());

const input = (type: string) => document.querySelector(`input[type="${type}"]`) as HTMLElement;

async function fillExpense() {
  await screen.findByRole("option", { name: "Acme Fuel" });
  fireEvent.change(input("date"), { target: { value: "2026-12-01" } });
  fireEvent.change(screen.getByDisplayValue("Select category…"), { target: { value: "c1" } });
  fireEvent.change(input("number"), { target: { value: "12" } });
}

async function fillMileage() {
  fireEvent.click(screen.getByRole("button", { name: "Record mileage" }));
  fireEvent.change(input("date"), { target: { value: "2026-12-01" } });
  fireEvent.change(input("number"), { target: { value: "3" } });
  await screen.findByText(/\$3\.00/);
}

describe.each([
  ["expense", fillExpense],
  ["mileage", fillMileage],
])("New %s: one key per try (W-3004)", (_n, fillForm) => {
  const submit = () => (document.querySelector('button[type="submit"]') as HTMLElement).click();

  it("keeps the key after a lost answer; a replay goes on like a save", async () => {
    mockPost
      .mockRejectedValueOnce(new Error("timeout"))
      .mockResolvedValue({ data: { id: "e1", replayed: true } });
    renderWithProviders(<NewExpensePage />);
    await fillForm();
    submit();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(document.querySelector('button[type="submit"]')).toBeEnabled());
    submit();
    await waitFor(() => expect(mockPush).toHaveBeenCalledWith("/vendor-bills"));
    expect(keys()[0]).toBeTruthy();
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("links the saved expense when the changed form is refused as already saved", async () => {
    mockPost
      .mockRejectedValueOnce(new Error("timeout"))
      .mockRejectedValue(fail(409, { code: "EXPENSE_KEY_CONFLICT", savedExpenseId: "e7" }));
    renderWithProviders(<NewExpensePage />);
    await fillForm();
    submit();
    await waitFor(() => expect(document.querySelector('button[type="submit"]')).toBeEnabled());
    fireEvent.change(document.querySelector("textarea") as HTMLElement, {
      target: { value: "changed" },
    });
    submit();
    expect(await screen.findByRole("link", { name: /saved expense/i })).toHaveAttribute(
      "href",
      "/vendor-bills?tab=other",
    );
    expect(screen.getByDisplayValue("changed")).toBeInTheDocument();
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockPush).not.toHaveBeenCalled();
  });

  it("after 'deleted since', one press sends the same values under a new key", async () => {
    mockPost.mockRejectedValue(fail(410, { code: "EXPENSE_REPLAY_TARGET_REMOVED" }));
    renderWithProviders(<NewExpensePage />);
    await fillForm();
    submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(/Press the button again/);
    await waitFor(() => expect(document.querySelector('button[type="submit"]')).toBeEnabled());
    submit();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(keys()[1]).not.toBe(keys()[0]);
    expect(mockPost.mock.calls[1][1]).toEqual(mockPost.mock.calls[0][1]);
  });
});
