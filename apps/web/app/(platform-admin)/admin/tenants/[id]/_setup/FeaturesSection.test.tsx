import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { SNAPSHOT, TENANT } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));

beforeEach(() => {
  mockLoad.mockReset();
  mockLoad.mockResolvedValue(SNAPSHOT);
});

async function features() {
  render(<SetupTab {...TENANT} />);
  const nav = await screen.findByRole("navigation", { name: "Sections" });
  fireEvent.click(within(nav).getByRole("button", { name: /Features/ }));
}

describe("Features section (W-1954 A2b)", () => {
  it("groups the rows by category and offers All, On, Off and Exceptions with counts", async () => {
    await features();
    for (const g of ["Selling", "Handing over", "Getting paid"]) {
      expect(screen.getByRole("heading", { level: 3, name: g })).toBeInTheDocument();
    }
    expect(screen.getByRole("button", { name: "All 5" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "On 3" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Off 2" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Exceptions 2" })).toBeInTheDocument();
  });

  it("the Exceptions filter lists exceptions and, under their own heading, the ones that ended", async () => {
    await features();
    fireEvent.click(screen.getByRole("button", { name: "Exceptions 2" }));
    expect(screen.getByText("Buyer portal")).toBeInTheDocument();
    expect(screen.queryByText("Routes and drivers")).toBeNull();
    expect(
      screen.getByRole("heading", { level: 3, name: "Ended in the last 30 days" }),
    ).toBeInTheDocument();
    expect(screen.getByText(/Was free until Dec 1, 2026, now ended/)).toBeInTheDocument();
  });

  it("the switch stages: row, section badge and bar update; flipping back unstages", async () => {
    await features();
    expect(screen.queryByRole("region", { name: "Unsaved changes" })).toBeNull();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(
      screen.getByText("Off → On · not saved".replace("Off → On", "On → Off")),
    ).toBeInTheDocument();
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
    expect(
      within(screen.getByRole("navigation", { name: "Sections" })).getByRole("button", {
        name: /Features/,
      }),
    ).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(screen.queryByText("1 change not saved")).toBeNull();
  });

  it("a grant outside the plan needs an answer, and the bar counts it", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    expect(
      screen.getByText("1 change not saved · Repeat invoices: choose how long it's free"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
  });

  it("Discard puts nothing on the rows and offers Put Back", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(screen.queryByText("1 change not saved")).toBeNull();
    expect(screen.getByRole("status")).toHaveTextContent("Discarded 1 change.");
    fireEvent.click(screen.getByRole("button", { name: "Put Back" }));
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
  });

  it("keyboard focus lands on a stable target after Discard, an end choice, and Change", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Put Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Put Back" }));
    expect(document.activeElement).toBe(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    fireEvent.click(screen.getByRole("button", { name: /^30 days/ }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Change" }));
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(document.activeElement).toBe(screen.getByRole("button", { name: /^14 days/ }));
  });

  it("the live region says the staged sentence", async () => {
    await features();
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Acme Supply loses Buyer portal right away.",
    );
  });
});
