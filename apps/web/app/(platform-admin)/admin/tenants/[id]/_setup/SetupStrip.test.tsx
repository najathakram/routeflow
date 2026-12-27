import * as React from "react";
import { render, screen, within } from "@testing-library/react";
import { SetupStrip } from "./SetupStrip";
import { buildFacts } from "./setup-facts";
import { CATALOG_PRICING, NOW, SNAPSHOT } from "./setup.fixtures";

const facts = (trialEndsAt: string | null = null) =>
  buildFacts(SNAPSHOT, { planKey: "GROWTH", trialEndsAt }, NOW);

describe("Setup summary strip (W-1954 A2a)", () => {
  it("the resolved figure is labelled Each month and the override Special price, with no third label for either", () => {
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={facts()} />);
    expect(screen.queryByText(/plan price/i)).toBeNull();
    expect(screen.getByRole("group", { name: "Each month" })).toHaveTextContent("$99.00");
  });

  it("with no special price, Each month is the catalog figure and Special price says None (list 199)", () => {
    const f = buildFacts(
      { ...SNAPSHOT, pricing: CATALOG_PRICING },
      { planKey: "GROWTH", trialEndsAt: null },
      NOW,
    );
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={f} />);
    expect(screen.getByRole("group", { name: "Each month" })).toHaveTextContent("$199.00");
    expect(screen.getByRole("group", { name: "Special price" })).toHaveTextContent("None");
    expect(screen.queryByText(/plan price/i)).toBeNull();
  });

  it("shows Plan, Each month, Special price and Exceptions as four cells", () => {
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={facts()} />);
    const strip = screen.getByRole("region", { name: "Acme Supply at a glance" });
    const cells = within(strip).getAllByRole("group");
    expect(cells).toHaveLength(4);
    expect(cells[0]).toHaveTextContent("PlanGrowth");
    expect(cells[1]).toHaveTextContent("Each month$99.00");
    expect(cells[2]).toHaveTextContent("Special price$99.00");
    expect(cells[3]).toHaveTextContent("Exceptions2 exceptions");
    expect(cells[3]).toHaveTextContent("1 ends this week");
  });

  it("two ending this week read 'end', one reads 'ends'", () => {
    const f = facts();
    render(
      <SetupStrip
        tenantId="tenant-1"
        tenantName="Acme Supply"
        facts={{ ...f, exceptions: { count: 3, endingThisWeek: 2 } }}
      />,
    );
    expect(screen.getByRole("group", { name: "Exceptions" })).toHaveTextContent("2 end this week");
  });

  it("a trial puts its end date in the Plan cell", () => {
    render(
      <SetupStrip
        tenantId="tenant-1"
        tenantName="Acme Supply"
        facts={facts("2027-01-03T12:00:00.000Z")}
      />,
    );
    expect(screen.getByRole("group", { name: "Plan" })).toHaveTextContent("Trial ends Jan 3, 2027");
  });

  it("says the one next step, and links See History; no dead button", () => {
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={facts()} />);
    expect(screen.getByText("Routes and drivers needs setup.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "See History" })).toHaveAttribute(
      "href",
      "/admin/tenants/tenant-1?tab=history",
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("a price kept for another plan is named as not used", () => {
    const f = buildFacts(
      {
        ...SNAPSHOT,
        pricing: {
          ...SNAPSHOT.pricing,
          override: { monthly: null, annual: null },
          setAside: { planKey: "SCALE", monthly: 100, annual: null },
        },
      },
      { planKey: "GROWTH", trialEndsAt: null },
      NOW,
    );
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={f} />);
    expect(screen.getByRole("group", { name: "Special price" })).toHaveTextContent(
      "$100.00 a month for Scale, not used on Growth",
    );
  });

  it("no exceptions and no special price read as plain words", () => {
    const f = buildFacts(
      {
        ...SNAPSHOT,
        effective: SNAPSHOT.effective.filter(
          (r) => r.source !== "OVERRIDE_GRANT" && r.source !== "OVERRIDE_DENY",
        ),
        pricing: { ...SNAPSHOT.pricing, override: { monthly: null, annual: null } },
      },
      { planKey: "GROWTH", trialEndsAt: null },
      NOW,
    );
    render(<SetupStrip tenantId="tenant-1" tenantName="Acme Supply" facts={f} />);
    expect(screen.getByRole("group", { name: "Special price" })).toHaveTextContent("None");
    expect(screen.getByRole("group", { name: "Exceptions" })).toHaveTextContent("None");
  });
});
