import * as React from "react";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import { PaymentMethodsCard, PAYMENT_METHODS_COPY } from "./PaymentMethodsCard";

/** W-1474: Settings > Invoicing > Payment methods, over `invoicing.paymentMethods` and `invoicing.defaultPaymentMethod`. */
const mockGet = jest.fn();
const mockPut = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: { get: (...a: unknown[]) => mockGet(...a), put: (...a: unknown[]) => mockPut(...a) },
}));

const ALL = ["CASH", "CHECK", "ZELLE", "ACH", "CREDIT_CARD", "OTHER"];
const row = (value: unknown) => [{ scopeType: "TENANT", scopeId: null, value }];
const policies = (methods: unknown[], dflt: unknown[]) => ({
  data: {
    policies: [
      { key: "invoicing.paymentMethods", default: ALL, description: "x", active: methods },
      { key: "invoicing.defaultPaymentMethod", default: "none", description: "x", active: dflt },
    ],
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockPut.mockResolvedValue({ data: {} });
});

describe("PaymentMethodsCard", () => {
  it("shows all six on and no default when nothing is stored", async () => {
    mockGet.mockResolvedValue(policies([], []));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    expect(await screen.findByRole("checkbox", { name: /Cash/ })).toBeChecked();
    expect(screen.getAllByRole("checkbox")).toHaveLength(6);
    expect(screen.getByRole("checkbox", { name: /Other/ })).toBeDisabled();
    expect(screen.getByRole("combobox")).toHaveValue("none");
  });

  it("switching a method off saves the list in display order, with the reason", async () => {
    mockGet.mockResolvedValue(policies([], []));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Zelle/ }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut).toHaveBeenNthCalledWith(1, "/policies/invoicing.paymentMethods", {
      scopeType: "TENANT",
      value: ["CASH", "CHECK", "ACH", "CREDIT_CARD", "OTHER"],
      reason: expect.any(String),
    });
  });

  it("switching off the default method clears the default in the same save", async () => {
    mockGet.mockResolvedValue(policies([], row("CHECK")));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Check/ }));
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls[1]).toEqual([
      "/policies/invoicing.defaultPaymentMethod",
      { scopeType: "TENANT", value: "none", reason: expect.any(String) },
    ]);
  });

  it("choosing a default keeps the list and saves the method", async () => {
    mockGet.mockResolvedValue(policies(row(["CASH", "OTHER"]), []));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    const select = await screen.findByRole("combobox");
    expect(
      screen.getAllByRole("checkbox").filter((c) => (c as HTMLInputElement).checked),
    ).toHaveLength(2);
    fireEvent.change(select, { target: { value: "CASH" } });
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(2));
    expect(mockPut.mock.calls[1][1].value).toBe("CASH");
  });

  it("a non-admin reads only: nothing is editable", async () => {
    mockGet.mockResolvedValue(policies([], []));
    renderWithProviders(<PaymentMethodsCard canEdit={false} />);
    await screen.findByText(PAYMENT_METHODS_COPY.readOnly);
    fireEvent.click(screen.getByRole("checkbox", { name: /Zelle/ }));
    expect(mockPut).not.toHaveBeenCalled();
  });

  it("a failed save shows the fixed copy, not the server text", async () => {
    mockGet.mockResolvedValue(policies([], []));
    mockPut.mockRejectedValue(new Error("db exploded"));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Zelle/ }));
    expect(await screen.findByText(PAYMENT_METHODS_COPY.saveFailed)).toBeInTheDocument();
    expect(screen.queryByText(/db exploded/)).toBeNull();
  });
});
