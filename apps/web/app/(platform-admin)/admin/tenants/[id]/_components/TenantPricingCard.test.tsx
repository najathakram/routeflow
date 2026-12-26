import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TenantPricingCard, derivedYearlyClause } from "./TenantPricingCard";

const mockFetchPricing = jest.fn();
const mockUpdate = jest.fn();

jest.mock("@/lib/api/platform-pricing", () => ({
  ...jest.requireActual("@/lib/api/platform-pricing"),
  fetchTenantPricing: (id: string) => mockFetchPricing(id),
  fetchOpenPaymentLink: () => Promise.resolve(null),
  updateTenantPriceOverride: (id: string, body: unknown) => mockUpdate(id, body),
  createTenantCheckout: jest.fn(),
}));

// SA-1206 R2: the card reads how the business pays first. These specs are about a Stripe-billed business.
const mockFetchPlan = jest.fn();
jest.mock("@/lib/api/platform-catchup", () => ({
  ...jest.requireActual("@/lib/api/platform-catchup"),
  fetchCatchupPlan: (id: string) => mockFetchPlan(id),
}));
const STRIPE_BILLED = { externalPayment: false, hasStripeSubscription: true };

const TENANT_ID = "tenant-1";

const pricing = (stripeSubId: string | null = "sub_123") => ({
  resolvable: true,
  planKey: "GROWTH",
  planName: "Growth",
  monthly: 100,
  annual: 1000,
  source: "override",
  currency: "usd",
  override: { monthly: 100, annual: null },
  subscription: {
    stripeSubId,
    status: stripeSubId ? "active" : "none",
    periodEnd: null,
    billingInterval: "month",
  },
});

async function renderCard(stripeSubId: string | null = "sub_123") {
  mockFetchPricing.mockResolvedValue(pricing(stripeSubId));
  render(<TenantPricingCard tenantId={TENANT_ID} />);
  await screen.findByLabelText("Monthly (USD)");
}

async function saveWith(monthly: string) {
  fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: monthly } });
  fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Confirm" }));
}

beforeEach(() => {
  jest.clearAllMocks();
  mockFetchPlan.mockResolvedValue(STRIPE_BILLED);
  mockUpdate.mockResolvedValue({
    ...pricing(),
    sync: { synced: true, proration: "none" },
  });
});

describe("TenantPricingCard — the message box (W-2967)", () => {
  it("keeps whole words whole and still wraps a long link", async () => {
    await renderCard();
    await saveWith("80");
    const box = (await screen.findByText(/at the next billing date/)).closest("div")!;
    expect(box).toHaveClass("[overflow-wrap:anywhere]");
    expect(box).not.toHaveClass("break-all");
  });

  it("hands each pricing read to the page", async () => {
    const onPricing = jest.fn();
    mockFetchPricing.mockResolvedValue(pricing());
    render(<TenantPricingCard tenantId={TENANT_ID} onPricing={onPricing} />);
    await waitFor(() => expect(onPricing).toHaveBeenCalledWith(pricing()));
  });

  it("after a saved price whose read fails, the page is told the price is not known", async () => {
    const onPricing = jest.fn();
    mockFetchPricing.mockResolvedValueOnce(pricing());
    render(<TenantPricingCard tenantId={TENANT_ID} onPricing={onPricing} />);
    await waitFor(() => expect(onPricing).toHaveBeenCalledWith(pricing()));
    mockFetchPricing.mockRejectedValueOnce(new Error("Network Error"));
    await saveWith("80");
    await screen.findByText(/at the next billing date/);
    expect(onPricing).toHaveBeenLastCalledWith(null);
  });
});

describe("TenantPricingCard — when the new price takes effect (SA-733 D8)", () => {
  it("defaults to the next billing date and sends effective=next_cycle", async () => {
    await renderCard();
    expect(screen.getByRole("radio", { name: /Next billing date/ })).toBeChecked();
    expect(screen.getByRole("radio", { name: /Now, prorated/ })).not.toBeChecked();

    await saveWith("80");

    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "next_cycle",
      }),
    );
    expect(await screen.findByText(/at the next billing date/)).toBeInTheDocument();
  });

  it("choosing Now, prorated sends effective=now_prorated and the success text says so", async () => {
    mockUpdate.mockResolvedValue({
      ...pricing(),
      sync: { synced: true, proration: "create_prorations" },
    });
    await renderCard();
    fireEvent.click(screen.getByRole("radio", { name: /Now, prorated/ }));

    await saveWith("80");

    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "now_prorated",
      }),
    );
    expect(await screen.findByText(/prorated adjustment/)).toBeInTheDocument();
  });

  it("the confirmation names the chosen mode", async () => {
    await renderCard();
    fireEvent.click(screen.getByRole("radio", { name: /Now, prorated/ }));
    fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "80" } });
    fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/prorated/i)).toBeInTheDocument();
  });

  it("a past-due subscription takes Now, prorated at its next invoice: the result says it was not prorated", async () => {
    mockUpdate.mockResolvedValue({
      ...pricing(),
      sync: { synced: true, proration: "none" },
    });
    await renderCard();
    fireEvent.click(screen.getByRole("radio", { name: /Now, prorated/ }));

    await saveWith("80");

    expect(await screen.findByText(/not prorated/i)).toBeInTheDocument();
    // N2: not only past due - a trial or an unpaid subscription takes proration none too.
    expect(screen.getByText(/isn't active \(trial, past due or unpaid\)/)).toBeInTheDocument();
    expect(screen.getByText(/next invoice/)).toBeInTheDocument();
  });

  it("with no live subscription the control is hidden and the request still carries next_cycle", async () => {
    await renderCard(null);
    expect(screen.queryByRole("radio", { name: /Now, prorated/ })).not.toBeInTheDocument();

    await saveWith("80");

    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "next_cycle",
      }),
    );
  });

  it("an API error (e.g. Stripe ahead) is shown verbatim", async () => {
    mockUpdate.mockRejectedValue({
      response: {
        data: { message: "Stripe now bills $80, the database still says $100 - reconcile" },
      },
    });
    await renderCard();
    await saveWith("80");
    expect(await screen.findByText(/Stripe now bills \$80/)).toBeInTheDocument();
  });
});

// SA-1304 Y2 (SA-B 7252502073): a bad input never shows as a $0.00 yearly figure (that reads as "free").
describe("the derived yearly figure in the confirm text", () => {
  it("a monthly price of 99 shows ten months of it", async () => {
    await renderCard();
    fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "99" } });
    fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/and \$990\.00\/yr \(10× monthly/)).toBeInTheDocument();
  });

  it("a price that is not a finite number gives no yearly clause, never $0.00", () => {
    for (const bad of ["", "  ", "abc", "NaN", "1e999", "-1e999", "Infinity"]) {
      expect(derivedYearlyClause(bad)).toBe("");
    }
    expect(derivedYearlyClause("99")).toBe(
      " and $990.00/yr (10× monthly — the annual custom fee is cleared)",
    );
  });
});

// AUTOPAY-1 PR-A4: the super admin can untick the fee-change email for this one change (on by default).
describe("TenantPricingCard — the fee-change email (AUTOPAY-1 PR-A4, A4.9)", () => {
  const BOX = /Email the business's admins about this change/;

  it("with a live subscription the box shows, checked; saving as is sends no notify field (missing means yes)", async () => {
    await renderCard();
    expect(screen.getByRole("checkbox", { name: BOX })).toBeChecked();
    await saveWith("80");
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "next_cycle",
      }),
    );
  });

  it("unticking it sends notify: false", async () => {
    await renderCard();
    fireEvent.click(screen.getByRole("checkbox", { name: BOX }));
    await saveWith("80");
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "next_cycle",
        notify: false,
      }),
    );
  });

  it("with no live subscription the box is not shown", async () => {
    await renderCard(null);
    expect(screen.queryByRole("checkbox", { name: BOX })).not.toBeInTheDocument();
  });
});
