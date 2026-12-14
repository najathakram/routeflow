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
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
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
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    expect(mockPut).toHaveBeenCalledWith("/policies/invoicing.defaultPaymentMethod", {
      scopeType: "TENANT",
      value: "CASH",
      reason: expect.any(String),
    });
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

  it("stays locked until the reload lands, so a quick second toggle cannot rewrite the first", async () => {
    let finishReload: (v: unknown) => void = () => {};
    mockGet.mockResolvedValueOnce(policies([], []));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    const zelle = await screen.findByRole("checkbox", { name: /Zelle/ });
    mockGet.mockReturnValueOnce(new Promise((r) => (finishReload = r)));
    fireEvent.click(zelle);
    await waitFor(() => expect(mockPut).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("checkbox", { name: /Cash/ })).toBeDisabled();
    finishReload(policies(row(["CASH", "CHECK", "ACH", "CREDIT_CARD", "OTHER"]), []));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Cash/ })).toBeEnabled());
    expect(screen.getByRole("checkbox", { name: /Zelle/ })).not.toBeChecked();
  });

  it("the help names only the forms it covers, and the labels are the ruled words", async () => {
    mockGet.mockResolvedValue(policies([], []));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    await screen.findByRole("combobox", { name: PAYMENT_METHODS_COPY.defaultLabel });
    expect(PAYMENT_METHODS_COPY.defaultLabel).toBe("Payment forms start on");
    expect(PAYMENT_METHODS_COPY.noDefault).toBe("No preset (each form keeps its usual method)");
    expect(PAYMENT_METHODS_COPY.help).toMatch(/record or edit an invoice payment/);
    expect(PAYMENT_METHODS_COPY.help).not.toMatch(/on the forms/);
    expect(PAYMENT_METHODS_COPY.saveFailed).toMatch(/Nothing was changed\.$/);
    expect(PAYMENT_METHODS_COPY.readOnly).toMatch(/account admin/);
  });

  it("a failure of the second write says the methods were saved", async () => {
    mockGet.mockResolvedValue(policies([], row("CHECK")));
    mockPut.mockResolvedValueOnce({ data: {} }).mockRejectedValueOnce(new Error("x"));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Check/ }));
    expect(await screen.findByText(PAYMENT_METHODS_COPY.savePartial)).toBeInTheDocument();
  });

  it("shows the chosen value while the save runs", async () => {
    mockGet.mockResolvedValue(policies([], []));
    mockPut.mockReturnValue(new Promise(() => {}));
    renderWithProviders(<PaymentMethodsCard canEdit />);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Zelle/ }));
    await waitFor(() => expect(screen.getByRole("checkbox", { name: /Zelle/ })).not.toBeChecked());
  });
});
