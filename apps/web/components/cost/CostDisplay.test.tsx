import * as React from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
    data:
      mockMode === undefined
        ? undefined
        : { modes: mockMode ? { "pricing.costDisplay": mockMode } : {} },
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

  it("shown: starts shown, and the eye can still hide it", () => {
    mockMode = "shown";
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
    mockMode = "shown";
    mockDenied = { denied: ["PRICING"], pending: false };
    const { container } = render(<Page />);
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.innerHTML).not.toMatch(/47\.31/);
  });

  it.each([
    ["standard", "/invoices/new", false],
    ["standard", "/products", true],
    ["standard", "/orders", false],
    ["standard", "/orders/o1", false],
    ["standard", "/invoices/i1/edit", false],
    ["standard", "/invoices/i1", true],
    ["shown", "/orders", true],
    ["shown", "/orders/o1", true],
    ["shown", "/invoices/i1/edit", true],
    ["hidden", "/orders/o1", false],
    ["hidden", "/invoices/i1/edit", false],
    ["shown", "/invoices/new", true],
    ["shown", "/products", true],
    // An older API answered "visible" for "nothing chosen", or nothing at all: every page as before
    ["visible", "/invoices/new", false],
    ["visible", "/orders/o1", false],
    ["visible", "/products", true],
    ["", "/invoices/new", false],
    ["", "/products", true],
    ["hidden", "/invoices/new", false],
    ["hidden", "/products", false],
  ])("%s on %s starts shown: %s", (mode, path, shown) => {
    mockMode = mode;
    mockPath = path;
    const { container } = render(<Page />);
    expect(/47\.31/.test(container.innerHTML)).toBe(shown);
  });

  /** W-3786: these screens showed what the server sends to whoever opens them; the eye takes none of it away. */
  it.each(
    ["/purchase-orders", "/purchase-orders/po1/receive", "/settings/batch-import"].flatMap((path) =>
      ["standard", "shown", "hidden", "off"].map((mode) => [path, mode] as const),
    ),
  )("%s, setting %s: an eye also without the Pricing right", (path, mode) => {
    mockPath = path;
    mockMode = mode;
    mockDenied = { denied: ["PRICING"], pending: false };
    const { container } = render(<Page />);
    const starts = mode === "standard" || mode === "shown";
    expect(/47\.31/.test(container.innerHTML)).toBe(starts);
    fireEvent.click(eye(starts ? /^hide cost$/i : /^show cost$/i)!);
    expect(/47\.31/.test(container.innerHTML)).toBe(!starts);
  });

  /** Supplier bills belong to "Invoices & payments" (FINANCE): Pricing is not asked for there. */
  describe("on a supplier bill", () => {
    beforeEach(() => {
      mockPath = "/vendor-bills/bill-1";
      mockMode = "standard";
    });

    it.each([
      ["Pricing off", () => (mockDenied = { denied: ["PRICING"], pending: false })],
      ["rights not read yet", () => (mockDenied = { denied: [], pending: true })],
      ["rights read failed", () => (mockFailed = true)],
    ])("%s: the amounts show, as before", (_name, arrange) => {
      arrange();
      render(<Page />);
      expect(screen.getByText("$47.31")).toBeInTheDocument();
    });

    it("Pricing off and costs start hidden: the eye is there and works", () => {
      mockMode = "hidden";
      mockDenied = { denied: ["PRICING"], pending: false };
      const { container } = render(<Page />);
      expect(container.innerHTML).not.toMatch(/47\.31/);
      fireEvent.click(eye(/^show cost$/i)!);
      expect(screen.getByText("$47.31")).toBeInTheDocument();
    });

    it("the list of bills and its New bill form follow the same right", () => {
      mockPath = "/vendor-bills";
      mockDenied = { denied: ["PRICING"], pending: false };
      render(<Page />);
      expect(screen.getByText("$47.31")).toBeInTheDocument();
    });

    it("Invoices & payments off: nothing", () => {
      mockDenied = { denied: ["FINANCE"], pending: false };
      const { container } = render(<Page />);
      expect(screen.queryByRole("button")).toBeNull();
      expect(container.innerHTML).not.toMatch(/47\.31/);
    });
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

  it("stays open while the person is in it, whatever the value becomes, and hides after", async () => {
    render(
      <CostPage>
        <Field />
      </CostPage>,
    );
    const cost = screen.getByLabelText("Cost");
    act(() => cost.focus());
    fireEvent.click(screen.getByRole("button", { name: "next line moves up" }));
    expect(screen.getByLabelText("Cost")).toBe(cost);
    fireEvent.blur(cost); // another window in front: the field still has the focus
    expect(screen.getByLabelText("Cost")).toBe(cost);
    act(() => cost.blur());
    expect(screen.getByLabelText("Cost")).toBe(cost); // the cursor lands first, or a window's focus guard takes it
    await waitFor(() => expect(screen.queryByLabelText("Cost")).toBeNull());
  });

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

  it("a page without an eye: the figure is covered, and a press opens this field only", () => {
    const { container } = render(
      <CostPage mayShow={false}>
        <CostField value="47.31" label="Cost, line 1">
          <input aria-label="Cost" defaultValue="47.31" />
        </CostField>
      </CostPage>,
    );
    expect(container.innerHTML).not.toMatch(/47\.31/);
    fireEvent.click(screen.getByRole("button", { name: "Cost, line 1: hidden. Show cost" }));
    expect(screen.getByLabelText("Cost")).toHaveValue("47.31");
  });
});
