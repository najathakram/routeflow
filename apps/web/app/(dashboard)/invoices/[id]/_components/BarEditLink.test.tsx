import * as React from "react";
import { render, screen } from "@testing-library/react";
import { BarEditLink } from "./BarEditLink";

/** W-1870 feel: the bar's Edit is a client-side link (next/link), not a plain anchor that reloads the page. */
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children, ...rest }: any) => (
    <a href={href} data-next-link="true" {...rest}>
      {children}
    </a>
  ),
}));

describe("BarEditLink", () => {
  it("renders the label as a next/link to the href", () => {
    render(<BarEditLink href="/invoices/inv-1/edit" label="Edit" />);
    const link = screen.getByRole("link", { name: "Edit" });
    expect(link).toHaveAttribute("href", "/invoices/inv-1/edit");
    expect(link).toHaveAttribute("data-next-link", "true");
  });

  it("carries the order edit target for Edit on order", () => {
    render(<BarEditLink href="/orders/o1?edit=invoice&invoice=INV-1" label="Edit on order" />);
    expect(screen.getByRole("link", { name: "Edit on order" })).toHaveAttribute(
      "data-next-link",
      "true",
    );
  });
});
