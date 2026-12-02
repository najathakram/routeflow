import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import FinanceReportsPage from "./page";

// UXG-R10 PR-5: below md the report rail is hidden and a native "Report" select (grouped with
// optgroup) takes its place. It goes through the same selectReport, so the URL stays the one
// source of truth and the fleet rule is unchanged.
let fleet = true;
let search = "";
const push = jest.fn();
jest.mock("next/navigation", () => ({
  useSearchParams: () => new URLSearchParams(search),
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => "/finance/reports",
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/api/addons", () => ({
  ...jest.requireActual("@/lib/api/addons"),
  useFleetAccess: () => ({ fleet, loading: false }),
}));
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: jest.fn().mockResolvedValue({ data: [] }),
    post: jest.fn(),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

describe("Reports — phone picker (below md)", () => {
  beforeEach(() => {
    fleet = true;
    search = "report=ar-aging&from=2026-01-01&to=2026-03-31";
    push.mockClear();
  });

  it("the rail is hidden below md and the picker is hidden from md up", async () => {
    renderWithProviders(<FinanceReportsPage />);
    const rail = await screen.findByTestId("reports-rail");
    expect(rail).toHaveClass("hidden", "md:block");
    expect(screen.getByTestId("reports-picker")).toHaveClass("md:hidden");
  });

  it("a native select labelled Report is grouped by the rail's group labels and shows the active report", async () => {
    renderWithProviders(<FinanceReportsPage />);
    const select = (await screen.findByLabelText("Report")) as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    const groups = Array.from(select.querySelectorAll("optgroup"));
    expect(groups.length).toBeGreaterThan(1);
    expect(groups[0].label).toBe("Sales");
    expect(select.value).toBe("ar-aging");
    // every rail button is also an option
    const railButtons = within(screen.getByTestId("reports-rail")).getAllByRole("button");
    expect(select.querySelectorAll("option")).toHaveLength(railButtons.length);
  });

  it("choosing an option goes through selectReport: same URL as a rail click", async () => {
    const user = userEvent.setup();
    renderWithProviders(<FinanceReportsPage />);
    const select = await screen.findByLabelText("Report");
    await user.selectOptions(select, "sales-by-driver");
    expect(push).toHaveBeenCalledTimes(1);
    const viaSelect = push.mock.calls[0][0] as string;
    expect(viaSelect).toBe("/finance/reports?report=sales-by-driver&from=2026-01-01&to=2026-03-31");
    push.mockClear();
    await user.click(
      within(screen.getByTestId("reports-rail")).getByRole("button", { name: "Sales by Driver" }),
    );
    expect(push.mock.calls[0][0]).toBe(viaSelect);
  });

  it("fleet-off: the picker has no Sales by Driver option", async () => {
    fleet = false;
    renderWithProviders(<FinanceReportsPage />);
    const select = await screen.findByLabelText("Report");
    expect(within(select).queryByRole("option", { name: "Sales by Driver" })).toBeNull();
    expect(within(select).getByRole("option", { name: "Sales by customer" })).toBeInTheDocument();
  });

  it("the viewer stacks under the picker below md", async () => {
    renderWithProviders(<FinanceReportsPage />);
    expect(await screen.findByTestId("reports-layout")).toHaveClass("flex-col", "md:flex-row");
  });
});
