import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { CustomerFormModal } from "./CustomerFormModal";

/** W-3827: staff type, change or clear the customer number on the edit form; a taken one is named and what was typed stays. */
const update = jest.fn();
let updateError: unknown = null;
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/api/customers", () => ({
  useCreateCustomer: () => ({ mutate: jest.fn(), isPending: false, error: null, reset: jest.fn() }),
  useUpdateCustomer: () => ({
    mutate: update,
    isPending: false,
    error: updateError,
    reset: jest.fn(),
  }),
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => false }));
jest.mock("@/lib/api/sales-agents", () => ({ useSalesAgents: () => ({ data: undefined }) }));
jest.mock("../../sales-agents/_components/AgentFormModal", () => ({ AgentFormModal: () => null }));
jest.mock("@/components/AddressAutocomplete", () => ({
  AddressAutocomplete: ({ value, onChange }: any) => (
    <input aria-label="Street" value={value} onChange={(e) => onChange(e.target.value)} />
  ),
}));

const deli = { id: "c1", businessName: "Acme Deli", contactName: "Jane Doe" };
const form = (customer: Record<string, unknown>) => (
  <CustomerFormModal isOpen onClose={jest.fn()} mode="edit" initialData={customer as typeof deli} />
);
const box = () => screen.getByLabelText("Customer number (optional)");
const save = async () => {
  fireEvent.click(screen.getByRole("button", { name: /save|update/i }));
  await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
  return update.mock.calls[0][0];
};

beforeEach(() => {
  jest.clearAllMocks();
  updateError = null;
});

describe("CustomerFormModal: customer number", () => {
  it.each([
    ["changed", "1002", "A-104", "A-104"],
    ["cleared", "1002", "", null],
    ["typed where there was none", null, "77", "77"],
    ["left alone: not sent", "1002", "1002", undefined],
  ])("%s", async (_case, stored, typed, sent) => {
    renderWithProviders(form({ ...deli, customerNumber: stored }));
    expect(box()).toHaveValue(stored ?? "");
    fireEvent.change(box(), { target: { value: typed } });
    expect((await save()).customerNumber).toBe(sent);
  });

  it("a taken number says whose it is, in view, and keeps what was typed", () => {
    const scrolled = jest.fn();
    Element.prototype.scrollIntoView = scrolled;
    const stored = { ...deli, customerNumber: "1002" }; // the page keeps the same row through a refusal
    const { rerender } = renderWithProviders(form(stored));
    fireEvent.change(box(), { target: { value: "1001" } });
    updateError = Object.assign(new Error("Request failed with status code 409"), {
      response: {
        status: 409,
        data: {
          code: "CUSTOMER_NUMBER_TAKEN",
          customerNumber: "1001",
          businessName: "Acme Market",
          removed: true,
        },
      },
    });
    rerender(form(stored));
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Customer number 1001 belongs to Acme Market (removed).",
    );
    expect(box()).toHaveValue("1001");
    expect(scrolled.mock.contexts).toEqual([screen.getByRole("alert")]);
    expect(screen.getByRole("dialog").querySelector('[name="businessName"]')).not.toHaveFocus();
  });

  it("is not on the walk-in customer's form, nor on a new customer's", () => {
    const { unmount } = renderWithProviders(form({ ...deli, isWalkIn: true }));
    expect(screen.queryByLabelText(/Customer number/)).toBeNull();
    unmount();
    renderWithProviders(<CustomerFormModal isOpen onClose={jest.fn()} mode="add" />);
    expect(screen.queryByLabelText(/Customer number/)).toBeNull();
  });
});
