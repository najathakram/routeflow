import * as React from "react";
import { render, screen } from "@testing-library/react";
import { RequiredStopCard } from "./RequiredStopCard";
import type { RunPackingStop } from "@/lib/api/routes";

const stop = (over: Partial<RunPackingStop> = {}): RunPackingStop => ({
  id: "s1",
  stopNumber: 1,
  customerId: "c1",
  customer: { id: "c1", businessName: "Acme Foods", phone: " 555-0100 " },
  customerAddress: { line1: "1 Main St", city: "Springfield", state: "IL" },
  status: "PENDING",
  orders: [],
  ...over,
});

describe("W-2083: RequiredStopCard Call and Navigate", () => {
  it("renders a tel link and a maps link, each named and at least 44px tall", () => {
    render(<RequiredStopCard stop={stop()} isLast />);
    const call = screen.getByRole("link", { name: "Call Acme Foods" });
    expect(call).toHaveAttribute("href", "tel:555-0100");
    const nav = screen.getByRole("link", { name: "Navigate to Acme Foods" });
    expect(nav.getAttribute("href")).toMatch(/^https?:\/\/.*(google\.com\/maps|maps\.apple\.com)/);
    expect(nav.getAttribute("href")).toContain(encodeURIComponent("Acme Foods, 1 Main St"));
    expect(call).toHaveClass("min-h-11");
    expect(nav).toHaveClass("min-h-11");
  });

  it("shows neither link when the customer has no phone and no address", () => {
    render(
      <RequiredStopCard
        stop={stop({ customer: { id: "c1", businessName: "Acme Foods" }, customerAddress: null })}
        isLast
      />,
    );
    expect(screen.queryByRole("link")).toBeNull();
  });
});
