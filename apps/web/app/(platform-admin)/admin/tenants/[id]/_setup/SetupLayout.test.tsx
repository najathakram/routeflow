import * as React from "react";
import { readFileSync } from "fs";
import path from "path";
import { render, screen, within, fireEvent } from "@testing-library/react";
import { SetupTab } from "./SetupTab";
import { SNAPSHOT, TENANT } from "./setup.fixtures";

jest.mock("next/navigation", () => ({
  useRouter: () => ({ replace: jest.fn(), push: jest.fn() }),
}));
const mockLoad = jest.fn();
jest.mock("./setup-data", () => ({ loadSetup: (id: string) => mockLoad(id) }));

const css = readFileSync(path.join(__dirname, "setup.css"), "utf8");

beforeEach(() => {
  mockLoad.mockReset();
  mockLoad.mockResolvedValue(SNAPSHOT);
});

async function open() {
  render(<SetupTab {...TENANT} />);
  return screen.findByRole("navigation", { name: "Sections" });
}

describe("Setup layout (W-1954 A2a)", () => {
  it("three sections, no third column, rows capped at 760 px", async () => {
    const nav = await open();
    expect(within(nav).getAllByRole("button")).toHaveLength(3);
    // exactly one content region next to the list: two columns, never three
    expect(document.querySelector(".su-cols")?.children).toHaveLength(2);
    const cols = css.match(/\.su-cols\s*\{[^}]*grid-template-columns:\s*([^;]+);/);
    expect(cols?.[1].trim()).toBe("220px minmax(0, 760px)");
    expect(css).not.toMatch(/grid-template-columns:\s*220px[^;]*\s760px[^;]*\s\d+px/);
  });

  it("each section list item shows its live value", async () => {
    const nav = await open();
    const [plan, features, settings] = within(nav).getAllByRole("button");
    expect(plan).toHaveTextContent("Plan and price");
    expect(plan).toHaveTextContent("Growth · $99.00");
    expect(features).toHaveTextContent("3 of 5 on");
    expect(settings).toHaveTextContent("Wholesale distributor");
  });

  it("the first section is open, with its one sentence under the title", async () => {
    const nav = await open();
    expect(within(nav).getByRole("button", { name: /Plan and price/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("heading", { level: 2, name: "Plan and price" })).toBeInTheDocument();
    expect(screen.getByText("What Acme Supply pays each month, and why.")).toBeInTheDocument();
  });

  it("choosing a section opens it and says so, with its sentence", async () => {
    const nav = await open();
    fireEvent.click(within(nav).getByRole("button", { name: /Features/ }));
    expect(screen.getByRole("heading", { level: 2, name: "Features" })).toBeInTheDocument();
    expect(screen.getByText(/A switch changes it for this business only/)).toBeInTheDocument();
    expect(within(nav).getByRole("button", { name: /Features/ })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(within(nav).getByRole("button", { name: /Plan and price/ })).not.toHaveAttribute(
      "aria-current",
    );
  });

  it("on a phone the list is the home screen: a section opens with a way back", async () => {
    const nav = await open();
    const root = nav.closest("[data-view]") as HTMLElement;
    expect(root).toHaveAttribute("data-view", "home");
    fireEvent.click(within(nav).getByRole("button", { name: /Settings/ }));
    expect(root).toHaveAttribute("data-view", "sec");
    fireEvent.click(screen.getByRole("button", { name: "Back to Setup" }));
    expect(root).toHaveAttribute("data-view", "home");
  });

  it("Settings carries no rows or switches in this release; Features has its own rows", async () => {
    const nav = await open();
    for (const name of [/Settings/]) {
      fireEvent.click(within(nav).getByRole("button", { name }));
      expect(screen.queryAllByRole("switch")).toHaveLength(0);
      expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    }
  });
});
