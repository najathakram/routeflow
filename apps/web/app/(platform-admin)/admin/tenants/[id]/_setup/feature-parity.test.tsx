import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { buildRows } from "./feature-rows";
import { SNAPSHOT, TENANT } from "./setup.fixtures";
import { toChanges } from "./review-model";
import { NOW } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
jest.mock("./setup-data", () => ({
  loadSetup: () => Promise.resolve(require("./setup.fixtures").SNAPSHOT),
}));
jest.mock("../_features/SetupSection", () => ({
  SetupSection: () => <p>Current setup</p>,
}));

const rows = new Map(buildRows(SNAPSHOT).map((r) => [r.key, r]));

/** Feature parity (A2c): every action the old Features tab had keeps a home in Setup. */
describe("every action of the retired Features tab has a home (W-1954 A2c)", () => {
  it.each([
    ["turn a feature on or off", "routes", { to: false }, "DENY"],
    ["clear an exception (the old Revoke)", "buyer_portal", { to: false }, "CLEAR"],
    ["lift a turn-off (the old Revoke)", "commissions", { to: true }, "CLEAR"],
    [
      "grant a feature free (the old Set override)",
      "recurring_invoices",
      { to: true, end: 14 },
      "GRANT",
    ],
  ] as const)("%s: a switch that stages %s, saved as %s", (_what, key, staged, action) => {
    expect(toChanges(rows, { [key]: staged }, NOW)[0].action).toBe(action);
  });

  it("Features has a switch for a plain row and a link to Plan and price for an extra; Settings has the profile picker", async () => {
    render(<SetupTab {...TENANT} initialSection="features" />);
    expect(await screen.findByRole("switch", { name: "Routes and drivers" })).toBeInTheDocument();
    // the old "Enable as add-on" and plan change: Plan and price, one link
    expect(screen.getByRole("button", { name: "Change in Plan and price" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Settings/ }));
    expect(await screen.findByText("Current setup")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^Plan and price/ }));
    expect(screen.getByRole("link", { name: "Change plan or price" })).toBeInTheDocument();
  });
});
