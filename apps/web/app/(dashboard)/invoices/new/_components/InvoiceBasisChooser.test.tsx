import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { InvoiceBasisChooser } from "./InvoiceBasisChooser";

// I-214 RF-INV-02: the chooser tells an account admin on "Ask each time" about Settings > New invoices.

let mockRole = "TENANT_ADMIN";
let mockSettings: Record<string, unknown> = {};
let mockPatchFails = false;
const mockPatch = jest.fn();
const mockToast = jest.fn();

jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: mockRole } }),
}));
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => Promise.resolve({ data: mockSettings }),
    patch: (url: string, body: Record<string, unknown>) => {
      mockPatch(url, body);
      return mockPatchFails
        ? Promise.reject(new Error("nope"))
        : Promise.resolve({ data: { ...mockSettings, ...body } });
    },
  },
}));

beforeEach(() => {
  mockRole = "TENANT_ADMIN";
  mockSettings = {};
  mockPatchFails = false;
  mockPatch.mockClear();
  mockToast.mockClear();
});

const HINT = /Always start new invoices on the sale form/;

describe("InvoiceBasisChooser start-mode hint (I-214)", () => {
  it("shows an admin on Ask each time the hint, with a Settings link", async () => {
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    expect(await screen.findByText(HINT)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Change in Settings" })).toHaveAttribute(
      "href",
      "/settings#invoice-start-mode",
    );
  });

  it("shows a non-admin nothing", async () => {
    mockRole = "OPERATOR";
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    await screen.findByText("Create an invoice");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("shows nobody the hint once the mode is Start with a sale", async () => {
    mockSettings = { invoiceStartMode: "sale" };
    renderWithProviders(<InvoiceBasisChooser onPick={jest.fn()} />);
    await screen.findByText("Create an invoice");
    await new Promise((r) => setTimeout(r, 50));
    expect(screen.queryByText(HINT)).not.toBeInTheDocument();
  });

  it("Turn on saves sale once and moves on to the sale form", async () => {
    const onPick = jest.fn();
    renderWithProviders(<InvoiceBasisChooser onPick={onPick} />);
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() => expect(onPick).toHaveBeenCalledWith("newSale"));
    expect(mockPatch).toHaveBeenCalledTimes(1);
    expect(mockPatch).toHaveBeenCalledWith("/settings", { invoiceStartMode: "sale" });
    expect(mockToast).toHaveBeenCalledWith({
      variant: "success",
      title: "New invoice setting saved",
    });
  });

  it("a failed save shows the error toast and keeps the chooser", async () => {
    mockPatchFails = true;
    const onPick = jest.fn();
    renderWithProviders(<InvoiceBasisChooser onPick={onPick} />);
    await userEvent.click(await screen.findByRole("button", { name: "Turn on" }));
    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        variant: "error",
        title: "Couldn't save the New invoice setting",
      }),
    );
    expect(onPick).not.toHaveBeenCalled();
    expect(screen.getByText("Create an invoice")).toBeInTheDocument();
  });
});
