import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { matchesQuery } from "./find-model";
import { buildRows } from "./feature-rows";
import { NOW, SNAPSHOT, TENANT } from "./setup.fixtures";
import { SetupTab } from "./SetupTab";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));

beforeEach(() => {
  mockLoad.mockReset();
  mockLoad.mockResolvedValue(SNAPSHOT);
});

const rows = buildRows(SNAPSHOT);
const hit = (q: string) => rows.filter((r) => matchesQuery(r, q)).map((r) => r.label);

describe("Find model (W-1954 A2b)", () => {
  it("matches the label, the description, the registry keywords and small typos", () => {
    expect(hit("recurring")).toEqual(["Repeat invoices"]);
    expect(hit("repeat")).toEqual(["Repeat invoices"]);
    expect(hit("forcasting")).toEqual(["Forecasting"]);
    expect(hit("commisions")).toEqual(["Commissions"]);
    expect(hit("portal description")).toEqual(["Buyer portal"]);
    expect(hit("zebra")).toEqual([]);
    expect(hit("  ")).toHaveLength(5);
  });
});

async function open() {
  render(<SetupTab {...TENANT} />);
  await screen.findByRole("navigation", { name: "Sections" });
  return screen.getByRole("searchbox", { name: "Find in Setup" });
}

describe("Find in Setup (W-1954 A2b)", () => {
  it("'recurring' finds Repeat invoices; a staged row stays under a non-matching filter; Escape keeps focus", async () => {
    const box = await open();
    fireEvent.click(
      within(screen.getByRole("navigation", { name: "Sections" })).getByRole("button", {
        name: /Features/,
      }),
    );
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    fireEvent.change(box, { target: { value: "recurring" } });
    expect(screen.getByText("Repeat invoices")).toBeInTheDocument();
    // the staged row is pinned first although it does not match
    const names = screen
      .getAllByRole("switch")
      .map((s) => s.getAttribute("aria-label") ?? s.textContent);
    expect(names[0]).toBe("Buyer portal");
    expect(screen.queryByText("Commissions")).toBeNull();
    box.focus();
    fireEvent.keyDown(box, { key: "Escape" });
    expect(box).toHaveValue("");
    expect(document.activeElement).toBe(box);
  });

  it("finds a feature while another section is open, and the switch works in the results", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: "forcasting" } });
    expect(screen.getByText("Forecasting")).toBeInTheDocument();
    fireEvent.change(box, { target: { value: "recurring" } });
    fireEvent.click(screen.getByRole("switch", { name: "Repeat invoices" }));
    expect(
      screen.getByText("1 change not saved · Repeat invoices: choose how long it's free"),
    ).toBeInTheDocument();
  });

  it("Cancel (the phone's way out) empties the field", async () => {
    const box = await open();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    fireEvent.change(box, { target: { value: "recurring" } });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(box).toHaveValue("");
    // Cancel removes itself; focus goes to the field, never to the page
    expect(box).toHaveFocus();
  });

  it("nothing found says so and offers Clear Search; Ctrl K focuses the field", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: "zebra" } });
    expect(screen.getByText('No setting matches "zebra".')).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Clear Search" }));
    expect(box).toHaveValue("");
    (document.activeElement as HTMLElement | null)?.blur();
    fireEvent.keyDown(document, { key: "k", ctrlKey: true });
    expect(document.activeElement).toBe(box);
  });
});

describe("Find: Enter goes to the match (W-1954 A2c, round 3)", () => {
  it("Enter on an exact name puts focus on that row's name", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: "Forecasting" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Forecasting" })).toHaveFocus();
  });

  it("with no match it says No setting matches in the results and out loud", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: "zebra" } });
    fireEvent.keyDown(box, { key: "Enter" });
    expect(screen.getAllByText('No setting matches "zebra".').length).toBeGreaterThan(0);
  });
});

describe("Find at a phone width shows its results (W-1954 A2c, round 4)", () => {
  it("typing marks the tab as finding, so the results are not hidden behind the home view", async () => {
    const box = await open();
    fireEvent.change(box, { target: { value: "zebra" } });
    expect(screen.getByTestId("setup-tab")).toHaveAttribute("data-find", "true");
    fireEvent.change(box, { target: { value: "" } });
    expect(screen.getByTestId("setup-tab")).not.toHaveAttribute("data-find");
  });
});
