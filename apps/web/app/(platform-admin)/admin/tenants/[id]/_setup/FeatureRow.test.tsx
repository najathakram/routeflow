import * as React from "react";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { FeatureRow } from "./FeatureRow";
import { buildRows } from "./feature-rows";
import { NOW, SNAPSHOT } from "./setup.fixtures";

const rows = buildRows(SNAPSHOT);
const get = (key: string) => rows.find((r) => r.key === key)!;

function show(key: string, over: Partial<React.ComponentProps<typeof FeatureRow>> = {}) {
  const props = {
    row: get(key),
    tenantName: "Acme Supply",
    now: NOW,
    onFlip: jest.fn(),
    onEnd: jest.fn(),
    onOpenPlan: jest.fn(),
    ...over,
  };
  render(<FeatureRow {...props} />);
  return props;
}

describe("FeatureRow (W-1954 A2b)", () => {
  it("the status shows the reason and end date on the row; the description is hidden until the name is pressed", () => {
    show("buyer_portal");
    expect(screen.getByText("On · free until Dec 15, 2026")).toBeInTheDocument();
    expect(screen.queryByText("Buyer portal description")).toBeNull();
    const name = screen.getByRole("button", { name: "Buyer portal" });
    expect(name).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(name);
    expect(name).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Buyer portal description")).toBeInTheDocument();
    expect(screen.getByText("Stores can't sign in to the portal.")).toBeInTheDocument();
  });

  it("details say what to finish for a needs-setup row, using the registry's setting", () => {
    show("routes");
    fireEvent.click(screen.getByRole("button", { name: "Routes and drivers" }));
    expect(screen.getByText("add a driver")).toBeInTheDocument();
  });

  it("one control type per row across plan, served and charged; a charged extra in Features has no switch", () => {
    const a = show("routes");
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    expect(screen.getByRole("switch", { name: "Routes and drivers" })).toBeChecked();
    expect(a.onFlip).not.toHaveBeenCalled();
    document.body.innerHTML = "";
    const b = show("forecasting");
    expect(screen.queryByRole("switch")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change in Plan and price" }));
    expect(b.onOpenPlan).toHaveBeenCalledTimes(1);
  });

  it("the switch stages: it calls onFlip with the key, and is at least 44 px by contract", () => {
    const p = show("buyer_portal");
    fireEvent.click(screen.getByRole("switch", { name: "Buyer portal" }));
    expect(p.onFlip).toHaveBeenCalledWith("buyer_portal");
  });

  it("a staged grant outside the plan is incomplete until an end is chosen; nothing preselected", () => {
    const p = show("recurring_invoices", { staged: { to: true } });
    expect(screen.getByText("Off → On · not saved")).toBeInTheDocument();
    expect(screen.getByText("Acme Supply gets Repeat invoices free.")).toBeInTheDocument();
    expect(
      screen.getByText("Repeat invoices is normally part of Scale, $599.00 a month."),
    ).toBeInTheDocument();
    const group = screen.getByRole("group", { name: "Give free until" });
    const choices = within(group).getAllByRole("button");
    expect(choices.map((c) => c.textContent)).toEqual([
      "14 daysuntil Dec 26, 2026",
      "30 daysuntil Jan 11, 2027",
      "No end datefree until someone turns it off",
    ]);
    expect(choices.every((c) => c.getAttribute("aria-pressed") === "false")).toBe(true);
    fireEvent.click(choices[1]);
    expect(p.onEnd).toHaveBeenCalledWith("recurring_invoices", 30);
  });

  it("a chosen end folds the question to one line with Change", () => {
    const p = show("recurring_invoices", { staged: { to: true, end: 14 } });
    expect(screen.queryByRole("group", { name: "Give free until" })).toBeNull();
    expect(
      screen.getByText("Acme Supply gets Repeat invoices free until Dec 26, 2026."),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change" }));
    expect(p.onEnd).toHaveBeenCalledWith("recurring_invoices", undefined);
  });

  it("a staged turn-on inside the plan needs no answer; a staged turn-off says what stops", () => {
    show("commissions", { staged: { to: true } });
    expect(screen.getByText("Commissions comes back on.")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Give free until" })).toBeNull();
    document.body.innerHTML = "";
    show("buyer_portal", { staged: { to: false } });
    expect(
      screen.getByText(
        "Acme Supply loses Buyer portal right away. Stores can't sign in to the portal.",
      ),
    ).toBeInTheDocument();
  });
});

describe("FeatureRow says what else is needed (W-1954 A2c, F06)", () => {
  it("an on feature waiting on a setting says so with a Set it link; no need to open Details", () => {
    const onGoTo = jest.fn();
    show("buyer_portal", {
      row: {
        ...get("buyer_portal"),
        follow: {
          text: "Uses today's behaviour until How routes run is set",
          goTo: "routes_dispatch",
        },
      },
      onGoTo,
    });
    expect(
      screen.getByText(/Uses today's behaviour until How routes run is set/),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Set it" }));
    expect(onGoTo).toHaveBeenCalledWith("routes_dispatch");
  });

  it("when nothing else is needed it says so, and has no link", () => {
    show("buyer_portal", {
      row: { ...get("buyer_portal"), follow: { text: "Ready, nothing else to set", goTo: null } },
    });
    expect(screen.getByText("Ready, nothing else to set")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Set it" })).toBeNull();
  });
});
