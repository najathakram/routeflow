import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { useUpdateInvoiceSettings } from "@/lib/api/invoices";
import { InvoiceLayoutCard } from "./InvoiceLayoutCard";

// W-1486 fix round 3: the footer field states its limits, and a 400 FOOTER_TEXT_TOO_LONG shows next to it.

const mockPatch = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(),
    patch: (...a: unknown[]) => mockPatch(...a),
    put: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

function Harness() {
  const update = useUpdateInvoiceSettings();
  return (
    <InvoiceLayoutCard
      settings={{}}
      pending={update.isPending ? update.variables : undefined}
      onToggle={update.mutate}
      disabled={update.isPending}
    />
  );
}

beforeEach(() => mockPatch.mockReset());

describe("footer text limits", () => {
  it("the help line states the limit in plain words", () => {
    renderWithProviders(<Harness />);
    const field = screen.getByRole("textbox", { name: "Footer text" });
    const row = field.closest('[data-testid="template-row"]') as HTMLElement;
    expect(row).toHaveTextContent("Up to 18 lines and 500 characters.");
  });

  it("a 400 FOOTER_TEXT_TOO_LONG shows a plain-words error next to the field, and typing clears it", async () => {
    mockPatch.mockRejectedValue({
      response: { status: 400, data: { code: "FOOTER_TEXT_TOO_LONG", message: "x" } },
    });
    renderWithProviders(<Harness />);
    const field = screen.getByRole("textbox", { name: "Footer text" });
    await userEvent.type(field, "Thank you");
    await userEvent.click(screen.getByRole("button", { name: "Save layout" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("The footer is too long. Up to 18 lines and 500 characters.");
    expect(field.closest('[data-testid="template-row"]')).toContainElement(alert);
    await userEvent.type(field, "!");
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });
});
