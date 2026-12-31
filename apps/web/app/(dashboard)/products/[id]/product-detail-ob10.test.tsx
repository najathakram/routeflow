import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { EditButton } from "./ProductEditActions";
import { ProductHeaderControls } from "./ProductHeaderControls";
import { ProductMerchandising } from "./ProductMerchandising";
import { ProductStockCostCard } from "./ProductStockCostCard";
import { SalesPeriodRow } from "./SalesPeriodRow";

jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useMaySeeCost: () => true,
}));

/** OB-10: Edit leads, Delete lives in the menu, the cards say plainly what they are. */
let role = "OPERATOR";
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role } }),
}));
beforeEach(() => {
  role = "OPERATOR";
});

describe("F064: Edit is the one primary button", () => {
  it("renders the filled primary style and keeps the e2e title hook", () => {
    render(<EditButton onClick={jest.fn()} />);
    const b = screen.getByRole("button", { name: "Edit" });
    expect(b.className).toContain("bg-accent-strong");
    expect(b).toHaveAttribute("title", "Edit product");
  });
});

describe("F062, F065: Delete moves into the menu; Deactivate explains itself", () => {
  const setup = (hasTobaccoAddon = false) =>
    render(
      <ProductHeaderControls
        product={{ id: "p1", name: "Acme", isActive: true, parentProductId: null, kind: "SIMPLE" }}
        reactivateFlow={{ start: jest.fn(), askDeactivate: jest.fn(), isPending: false }}
        hasTobaccoAddon={hasTobaccoAddon}
        isTobacco={false}
        tobaccoLoading={false}
        onToggleTobacco={jest.fn()}
        onMakeVariant={jest.fn()}
        onRequestDelete={jest.fn()}
      />,
    );

  it("has no Delete button beside Deactivate at any width", () => {
    setup();
    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();
  });

  it("the More actions menu is not limited to phones", () => {
    setup();
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect((trigger.parentElement as HTMLElement).className).not.toMatch(/sm:hidden/);
  });

  it.each(["SUPER_ADMIN", "DRIVER"])(
    "%s on a tobacco tenant gets no More menu from sm up (it would open empty)",
    (r) => {
      role = r;
      setup(true);
      const trigger = screen.getByRole("button", { name: "More actions" });
      expect((trigger.parentElement as HTMLElement).className).toMatch(/sm:hidden/);
    },
  );

  it("staff keep the menu at every width", () => {
    setup(true);
    const trigger = screen.getByRole("button", { name: "More actions" });
    expect((trigger.parentElement as HTMLElement).className).not.toMatch(/sm:hidden/);
  });

  it("Deactivate says what it does", () => {
    setup();
    expect(screen.getByRole("button", { name: "Deactivate" })).toHaveAttribute(
      "title",
      "Hides the product from ordering but keeps its history.",
    );
  });
});

describe("F074: Count / Adjust and Set cost are buttons", () => {
  it("both use the secondary button style", () => {
    render(
      <ProductStockCostCard
        product={{ id: "p1", variants: [], averageCost: "1.5" }}
        stockStatus="IN_STOCK"
        currentStock={3}
        onSetCost={jest.fn()}
        onCount={jest.fn()}
      />,
    );
    for (const name of ["Count / Adjust", "Set cost"])
      expect(screen.getByRole("button", { name }).className).toContain("border-line-strong");
  });
});

describe("F078: merchandising switches say On or Off in words", () => {
  it("shows On for a set flag and Off for the others", () => {
    render(
      <ProductMerchandising
        product={{ isFeatured: true, isNew: false, isDeal: false }}
        isEditing={false}
        pending={false}
        onToggle={jest.fn()}
      />,
    );
    expect(screen.getByRole("switch", { name: /Featured/ })).toHaveTextContent("On");
    expect(screen.getByRole("switch", { name: /New/ })).toHaveTextContent("Off");
  });
});

describe("F084: the sales period is one segmented control; dates only for Custom", () => {
  const row = (over = {}) =>
    render(
      <SalesPeriodRow
        preset={12}
        from=""
        to=""
        window={undefined}
        invalid={false}
        onPreset={jest.fn()}
        onFrom={jest.fn()}
        onTo={jest.fn()}
        {...over}
      />,
    );

  it("offers Custom and hides From / To until it is chosen", () => {
    row();
    expect(screen.getByRole("button", { name: "Custom date range" })).toBeInTheDocument();
    expect(screen.queryByLabelText("From")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    expect(screen.getByLabelText("From")).toBeInTheDocument();
    expect(screen.getByLabelText("To")).toBeInTheDocument();
  });

  it("a preset hides the dates again; a typed range opens with them shown", () => {
    const onPreset = jest.fn();
    const { unmount } = row({ onPreset });
    fireEvent.click(screen.getByRole("button", { name: "Custom date range" }));
    fireEvent.click(screen.getAllByRole("button", { pressed: false })[0]);
    expect(onPreset).toHaveBeenCalled();
    expect(screen.queryByLabelText("From")).toBeNull();
    unmount();
    row({ preset: null, from: "2026-01-01", to: "2026-02-01" });
    expect(screen.getByLabelText("From")).toBeInTheDocument();
  });
});
