import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { InvoiceLayoutPreview } from "./InvoiceLayoutPreview";

// W-1486: the preview shows the three template settings, so a flip changes the sample at once.
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: {} }),
    patch: jest.fn(),
    put: jest.fn(),
    post: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("InvoiceLayoutPreview template settings", () => {
  it("defaults: Due Date and Terms shown, no How to pay, no footer text", () => {
    renderWithProviders(<InvoiceLayoutPreview layout={{}} />);
    expect(screen.getByTestId("preview-due-terms")).toBeInTheDocument();
    expect(screen.queryByTestId("preview-how-to-pay")).toBeNull();
    expect(screen.queryByTestId("preview-footer-text")).toBeNull();
  });

  it("hideDueTerms drops the lines; the other two switches add their blocks", () => {
    renderWithProviders(
      <InvoiceLayoutPreview
        layout={{ hideDueTerms: true, showPaymentInstructions: true, footerText: " Thank you. " }}
      />,
    );
    expect(screen.queryByTestId("preview-due-terms")).toBeNull();
    expect(screen.getByTestId("preview-how-to-pay")).toBeInTheDocument();
    expect(screen.getByTestId("preview-footer-text")).toHaveTextContent("Thank you.");
  });
});
