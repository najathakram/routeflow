import * as React from "react";
import { render, screen, fireEvent } from "@testing-library/react";
import { PlanFacts } from "./PlanFacts";
import { buildFacts } from "./setup-facts";
import { CATALOG_PRICING, NOW, SNAPSHOT } from "./setup.fixtures";

const facts = buildFacts(SNAPSHOT, { planKey: "GROWTH", trialEndsAt: null }, NOW);

describe("Plan and price facts (W-1954 A2a)", () => {
  it("no line pairs a Plan price label with the special figure (a special price is set)", () => {
    render(
      <PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={facts} stagedCount={0} />,
    );
    expect(screen.queryByText(/plan price/i)).toBeNull();
    expect(screen.getByText("Each month").closest("div")).toHaveTextContent("$99.00");
  });

  it("renders no plan or price control; the one link opens today's billing tab", () => {
    render(
      <PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={facts} stagedCount={0} />,
    );
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryAllByRole("switch")).toHaveLength(0);
    expect(screen.queryAllByRole("textbox")).toHaveLength(0);
    const links = screen.getAllByRole("link");
    expect(links).toHaveLength(1);
    expect(links[0]).toHaveTextContent("Change plan or price");
    expect(links[0]).toHaveAttribute("href", "/admin/tenants/tenant-1?tab=billing");
  });

  it("prints the server's facts as lines: plan, plan price, special price, extras", () => {
    render(
      <PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={facts} stagedCount={0} />,
    );
    const line = (label: string) => screen.getByText(label).closest("div") as HTMLElement;
    expect(line("Plan")).toHaveTextContent("Growth");
    expect(line("Each month")).toHaveTextContent("$99.00");
    expect(line("Special price")).toHaveTextContent("$99.00");
    expect(line("Extras")).toHaveTextContent("Forecasting");
  });

  it("with no price from the server it prints no number", () => {
    const none = buildFacts(
      {
        ...SNAPSHOT,
        pricing: {
          ...SNAPSHOT.pricing,
          resolvable: false,
          monthly: null,
          override: { monthly: null, annual: null },
        },
      },
      { planKey: "ENTERPRISE", trialEndsAt: null },
      NOW,
    );
    render(<PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={none} stagedCount={0} />);
    expect(screen.queryByText(/\$\d/)).toBeNull();
    expect(screen.getAllByText("No price set yet").length).toBeGreaterThan(0);
  });

  it("a price kept for another plan: named as not used, and this plan is said to be at its normal price", () => {
    const kept = buildFacts(
      {
        ...SNAPSHOT,
        pricing: {
          ...CATALOG_PRICING,
          planKey: "SCALE",
          planName: "Scale",
          setAside: { planKey: "GROWTH", monthly: 100, annual: null },
        },
      },
      { planKey: "SCALE", trialEndsAt: null },
      NOW,
    );
    render(<PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={kept} stagedCount={0} />);
    expect(screen.getByText("Acme Supply pays the normal Scale plan price.")).toBeInTheDocument();
    expect(screen.getByText("Special price").closest("div")).toHaveTextContent(
      "$100.00 a month for Growth, not used on Scale",
    );
  });

  it("the link is refused in place while changes are staged", () => {
    render(
      <PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={facts} stagedCount={1} />,
    );
    expect(screen.queryByRole("link", { name: "Change plan or price" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Change plan or price" }));
    expect(screen.getByRole("status")).toHaveTextContent("Save or discard your 1 change first.");
  });

  it("the refusal counts plurally", () => {
    render(
      <PlanFacts tenantId="tenant-1" tenantName="Acme Supply" facts={facts} stagedCount={3} />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Change plan or price" }));
    expect(screen.getByRole("status")).toHaveTextContent("Save or discard your 3 changes first.");
  });
});
