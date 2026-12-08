import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { InvoiceCcCard, ccRowErrors } from "./InvoiceCcCard";

// IF-8b: the business CC list on invoice emails, saved with the Save button through PATCH /settings.

let mockSettings: Record<string, unknown> = {};
const mockPatch = jest.fn();

jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => Promise.resolve({ data: mockSettings }),
    patch: (url: string, body: Record<string, unknown>) => {
      mockPatch(url, body);
      return Promise.resolve({ data: { ...mockSettings, ...body } });
    },
  },
}));

beforeEach(() => {
  mockSettings = {};
  mockPatch.mockClear();
});

describe("ccRowErrors", () => {
  it("blank rows are fine, a bad address names the fix, repeats are fine", () => {
    expect(ccRowErrors(["", " a@x.com ", "a@x.com"])).toEqual([null, null, null]);
    expect(ccRowErrors(["nope", "a@x", "a b@x.com", "a@x.com, b@x.com"]).every(Boolean)).toBe(true);
  });
});

describe("InvoiceCcCard (IF-8b)", () => {
  it("with no list says no one is copied and the switch is off", async () => {
    renderWithProviders(<InvoiceCcCard />);
    expect(await screen.findByText(/No one is copied/)).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Also copy automatic sends/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("shows the saved addresses, each with its own Remove", async () => {
    mockSettings = { invoiceCcRecipients: ["owner@shop.test", "books@shop.test"] };
    renderWithProviders(<InvoiceCcCard />);
    expect(await screen.findByDisplayValue("owner@shop.test")).toBeInTheDocument();
    expect(screen.getByDisplayValue("books@shop.test")).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: /Remove copy address/ })).toHaveLength(2);
  });

  it("adds an address and saves the list", async () => {
    renderWithProviders(<InvoiceCcCard />);
    await userEvent.click(await screen.findByRole("button", { name: "Add address" }));
    await userEvent.type(
      screen.getByRole("textbox", { name: "Copy address 1" }),
      "owner@shop.test",
    );
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockPatch).toHaveBeenCalledWith("/settings", {
      invoiceCcRecipients: ["owner@shop.test"],
      invoiceCcAutomaticSends: false,
    });
  });

  it("removing a row and saving sends the shorter list", async () => {
    mockSettings = { invoiceCcRecipients: ["a@shop.test", "b@shop.test"] };
    renderWithProviders(<InvoiceCcCard />);
    await screen.findByDisplayValue("a@shop.test");
    await userEvent.click(screen.getByRole("button", { name: "Remove copy address 1" }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(mockPatch).toHaveBeenCalledWith("/settings", {
      invoiceCcRecipients: ["b@shop.test"],
      invoiceCcAutomaticSends: false,
    });
  });

  it("three addresses is the limit: Add address turns off", async () => {
    mockSettings = { invoiceCcRecipients: ["a@x.test", "b@x.test", "c@x.test"] };
    renderWithProviders(<InvoiceCcCard />);
    await screen.findByDisplayValue("a@x.test");
    expect(screen.getByRole("button", { name: "Add address" })).toBeDisabled();
  });

  it("a malformed address shows what to enter and Save stays off, nothing is sent", async () => {
    renderWithProviders(<InvoiceCcCard />);
    await userEvent.click(await screen.findByRole("button", { name: "Add address" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Copy address 1" }), "not-an-address");
    expect(screen.getByText(/Enter one email address/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(mockPatch).not.toHaveBeenCalled();
  });

  it("the automatic-sends switch saves with the list", async () => {
    mockSettings = { invoiceCcRecipients: ["a@shop.test"] };
    renderWithProviders(<InvoiceCcCard />);
    await screen.findByDisplayValue("a@shop.test");
    await userEvent.click(screen.getByRole("checkbox", { name: /Also copy automatic sends/ }));
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mockPatch).toHaveBeenCalledWith("/settings", {
        invoiceCcRecipients: ["a@shop.test"],
        invoiceCcAutomaticSends: true,
      }),
    );
  });
});

describe("InvoiceCcCard: a repeated address (IF-8b beta MINOR)", () => {
  it("an address typed twice saves once and the toast says so", async () => {
    renderWithProviders(<InvoiceCcCard />);
    const add = await screen.findByRole("button", { name: "Add address" });
    await userEvent.click(add);
    await userEvent.type(screen.getByRole("textbox", { name: "Copy address 1" }), "a@shop.test");
    await userEvent.click(screen.getByRole("button", { name: "Add address" }));
    await userEvent.type(screen.getByRole("textbox", { name: "Copy address 2" }), "A@shop.test");
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/entered twice is copied once/)).toBeInTheDocument();
  });
});
