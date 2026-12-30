import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { CostPage } from "@/test-utils/cost-page";
import { Cost, CostDisplayProvider, CostEye, CostField, useCostDisplay } from "./CostDisplay";

/** W-3689: cost figures behind one eye per page; `pricing.costDisplay` picks how a page starts. */
let mockPath = "/products";
let mockMode: string | undefined;
let mockDenied: { denied: string[]; pending: boolean };
let mockFailed: boolean;
jest.mock("next/navigation", () => ({ usePathname: () => mockPath }));
jest.mock("@/lib/tenant-features", () => ({
  useTenantFeatures: () => ({
    data: mockMode ? { modes: { "pricing.costDisplay": mockMode } } : undefined,
  }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  useDeniedGroupsState: () => mockDenied,
  usePermissionsReadFailed: () => mockFailed,
}));

const Page = () => (
  <CostDisplayProvider>
    <CostEye />
    <Cost>
      <span>$47.31</span>
    </Cost>
  </CostDisplayProvider>
);
const eye = (name: RegExp) => screen.queryByRole("button", { name });

beforeEach(() => {
  mockPath = "/products";
  mockMode = "hidden";
  mockDenied = { denied: [], pending: false };
  mockFailed = false;
});

describe("CostDisplay", () => {
  it("hidden: the figure is not in the page at all, and a screen reader hears that it is hidden", () => {
    const { container } = render(<Page />);
    expect(container.innerHTML).not.toMatch(/47\.31/);
    expect(screen.getByText("Cost hidden")).toBeInTheDocument();
  });

  it("one press shows it, a second press hides it", () => {
    const { container } = render(<Page />);
    fireEvent.click(eye(/^show cost$/i)!);
    expect(screen.getByText("$47.31")).toBeInTheDocument();
    fireEvent.click(eye(/^hide cost$/i)!);
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it("visible: starts shown, and the eye can still hide it", () => {
    mockMode = "visible";
    const { container } = render(<Page />);
    expect(screen.getByText("$47.31")).toBeInTheDocument();
    fireEvent.click(eye(/^hide cost$/i)!);
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it("leaving the page and coming back starts again", () => {
    const { container, rerender } = render(<Page />);
    fireEvent.click(eye(/^show cost$/i)!);
    mockPath = "/customers";
    rerender(<Page />);
    expect(container.innerHTML).not.toMatch(/47\.31/);
    mockPath = "/products";
    rerender(<Page />);
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it("the setting not read yet: hidden, never a flash of cost", () => {
    mockMode = undefined;
    const { container } = render(<Page />);
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it.each([
    ["no right to see cost", () => (mockDenied = { denied: ["PRICING"], pending: false })],
    ["rights not read yet", () => (mockDenied = { denied: [], pending: true })],
    ["rights read failed", () => (mockFailed = true)],
    ["setting is off", () => (mockMode = "off")],
  ])("%s: no eye", (_name, arrange) => {
    arrange();
    const { container } = render(<Page />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it("no right to see cost: no figure even where the business starts shown", () => {
    mockMode = "visible";
    mockDenied = { denied: ["PRICING"], pending: false };
    const { container } = render(<Page />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it.each([
    ["standard", "/invoices/new", false],
    ["standard", "/products", true],
    ["visible", "/invoices/new", true],
    ["visible", "/products", true],
    ["hidden", "/invoices/new", false],
    ["hidden", "/products", false],
  ])("%s on %s starts shown: %s", (mode, path, shown) => {
    mockMode = mode;
    mockPath = path;
    const { container } = render(<Page />);
    expect(/47\.31/.test(container.innerHTML)).toBe(shown);
  });

  it("without a provider nothing changes: shown, no eye", () => {
    const Probe = () => <>{String(useCostDisplay().shown)}</>;
    const { container } = render(
      <>
        <CostEye />
        <Probe />
      </>,
    );
    expect(container.textContent).toBe("true");
  });
});

describe("CostField", () => {
  const Field = ({ start = "" }: { start?: string }) => {
    const [v, setV] = React.useState(start);
    return (
      <>
        <CostField value={v} label="Cost, line 1">
          <input aria-label="Cost" value={v} onChange={(e) => setV(e.target.value)} />
        </CostField>
        <button onClick={() => setV("88.02")}>next line moves up</button>
      </>
    );
  };

  it("a cost already in the field is hidden, value and all, until the eye", () => {
    const { container } = render(
      <CostPage>
        <Field start="47.31" />
      </CostPage>,
    );
    expect(container.innerHTML).not.toMatch(/47\.31/);
    expect(screen.queryByLabelText("Cost")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cost, line 1: hidden. Show cost" }));
    expect(screen.getByLabelText("Cost")).toHaveValue("47.31");
  });

  it("an empty field can be typed in without the eye, and stays open while typing", () => {
    render(
      <CostPage>
        <Field />
      </CostPage>,
    );
    fireEvent.change(screen.getByLabelText("Cost"), { target: { value: "5" } });
    fireEvent.change(screen.getByLabelText("Cost"), { target: { value: "5.2" } });
    expect(screen.getByLabelText("Cost")).toHaveValue("5.2");
  });

  it("a cost that lands in a typed field from elsewhere is hidden (a line above was removed)", () => {
    const { container } = render(
      <CostPage>
        <Field />
      </CostPage>,
    );
    fireEvent.change(screen.getByLabelText("Cost"), { target: { value: "5" } });
    fireEvent.click(screen.getByText("next line moves up"));
    expect(screen.queryByLabelText("Cost")).toBeNull();
    expect(container.innerHTML).not.toMatch(/88\.02/);
  });

  it("without the right to see cost: no figure and nothing to press", () => {
    render(
      <CostPage mayShow={false}>
        <CostField value="47.31" label="Cost, line 1">
          <input aria-label="Cost" defaultValue="47.31" />
        </CostField>
      </CostPage>,
    );
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByLabelText("Cost")).toBeNull();
  });
});
