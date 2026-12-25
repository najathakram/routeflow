import * as React from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { TenantPricingCard, derivedYearlyClause } from "./TenantPricingCard";

const mockFetchPricing = jest.fn();
const mockUpdate = jest.fn();

jest.mock("@/lib/api/platform-pricing", () => ({
  ...jest.requireActual("@/lib/api/platform-pricing"),
  fetchTenantPricing: (...args: unknown[]) => mockFetchPricing(...args),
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
  setAside: null,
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
    // the read before the confirm answers, the one after the save fails
    mockFetchPricing.mockResolvedValueOnce(pricing());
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
        shownOn: "GROWTH",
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
        shownOn: "GROWTH",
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
        shownOn: "GROWTH",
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
        shownOn: "GROWTH",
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
        shownOn: "GROWTH",
        notify: false,
      }),
    );
  });

  it("with no live subscription the box is not shown", async () => {
    await renderCard(null);
    expect(screen.queryByRole("checkbox", { name: BOX })).not.toBeInTheDocument();
  });
});

describe("TenantPricingCard: a special price is for one plan (W-3058)", () => {
  const PLANS = ["STARTER", "GROWTH", "SCALE"];
  const onScale = (over: Record<string, unknown> = {}) => ({
    ...pricing(null),
    planKey: "SCALE",
    planName: "Scale",
    monthly: 599,
    annual: 5990,
    source: "catalog",
    override: { monthly: null, annual: null },
    setAside: { planKey: "GROWTH", monthly: 100, annual: null },
    ...over,
  });
  const show = async (data: unknown, plans: string[] = PLANS) => {
    mockFetchPricing.mockResolvedValue(data);
    render(<TenantPricingCard tenantId={TENANT_ID} plans={plans} />);
    await screen.findByLabelText("Monthly (USD)");
  };
  const confirm = async () =>
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", { name: "Confirm" }),
    );

  /** What the server says after the save: the plan and the price it stored, and what the business pays. */
  const answers = (data: Record<string, unknown>) =>
    mockUpdate.mockResolvedValue({ ...data, sync: { synced: true, proration: "none" } });

  describe("Save and Clear read the price again before the confirm opens", () => {
    const type150 = () =>
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "150" } });
    const press = async (button: string) => {
      fireEvent.click(screen.getByRole("button", { name: button }));
      return screen.findByRole("dialog");
    };
    const sent = () => mockUpdate.mock.calls.map(([, body]) => body);
    const MOVED = "This business is on Scale now.";

    it("nothing changed: the confirm names the plan", async () => {
      await show(pricing());
      type150();
      const dialog = await press("Save custom fee");
      expect(dialog).toHaveTextContent("This tenant will be billed $150.00/mo for Growth");
      expect(dialog).not.toHaveTextContent("now.");
      expect(mockFetchPricing).toHaveBeenCalledTimes(2);
    });

    it("moved in another tab, its price went along: the confirm and the request say Scale", async () => {
      await show(pricing());
      mockFetchPricing.mockResolvedValue(
        onScale({ monthly: 100, override: { monthly: 100, annual: null }, setAside: null }),
      );
      type150();
      const dialog = await press("Save custom fee");
      expect(dialog).toHaveTextContent(`${MOVED} This tenant will be billed $150.00/mo for Scale`);
      expect(screen.getByLabelText("Monthly (USD)")).toHaveValue(150);
      await confirm();
      await waitFor(() =>
        expect(sent()).toEqual([
          { monthly: 150, annual: null, effective: "next_cycle", shownOn: "SCALE" },
        ]),
      );
    });

    it("moved itself, its price stayed behind: the confirm says Scale and what it replaces", async () => {
      await show(pricing());
      mockFetchPricing.mockResolvedValue(onScale());
      type150();
      const dialog = await press("Save custom fee");
      expect(dialog).toHaveTextContent(`${MOVED} This tenant will be billed $150.00/mo for Scale`);
      expect(dialog).toHaveTextContent("It replaces the $100.00 a month for Growth.");
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: 150, shownOn: "SCALE" }));
    });

    it("moved from its list price, no special price anywhere: Scale too", async () => {
      await show({
        ...pricing(null),
        source: "catalog",
        override: { monthly: null, annual: null },
      });
      mockFetchPricing.mockResolvedValue(onScale({ setAside: null }));
      type150();
      expect(await press("Save custom fee")).toHaveTextContent(
        `${MOVED} This tenant will be billed $150.00/mo for Scale`,
      );
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: 150, shownOn: "SCALE" }));
    });

    it("the form was opened on Scale and the business is back on Growth", async () => {
      await show(onScale());
      mockFetchPricing.mockResolvedValue(pricing());
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "400" } });
      expect(await press("Save custom fee")).toHaveTextContent(
        "This business is on Growth now. This tenant will be billed $400.00/mo for Growth",
      );
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: 400, shownOn: "GROWTH" }));
    });

    it("the plan picked is now the plan it is on: billed for Scale, nothing says 'counts only on'", async () => {
      await show(pricing());
      fireEvent.change(screen.getByLabelText("Plan this price is for"), {
        target: { value: "SCALE" },
      });
      mockFetchPricing.mockResolvedValue(onScale());
      type150();
      const dialog = await press("Save custom fee");
      expect(dialog).toHaveTextContent("This tenant will be billed $150.00/mo for Scale");
      expect(dialog).not.toHaveTextContent("counts only on");
    });

    it("picked another plan, then the shown one again: the price follows the business", async () => {
      await show(pricing());
      const picker = screen.getByLabelText("Plan this price is for");
      fireEvent.change(picker, { target: { value: "SCALE" } });
      fireEvent.change(picker, { target: { value: "GROWTH" } });
      mockFetchPricing.mockResolvedValue(onScale());
      type150();
      expect(await press("Save custom fee")).toHaveTextContent("$150.00/mo for Scale");
    });

    it("it scheduled a move of its own meanwhile: the confirm says the day and the price", async () => {
      await show(pricing());
      const moves = { planKey: "STARTER", planName: "Starter", day: "February 1", monthly: 99 };
      mockFetchPricing.mockResolvedValue({ ...pricing(), moves });
      type150();
      const dialog = await press("Save custom fee");
      expect(dialog).toHaveTextContent("This price counts only on Growth: $150.00/mo");
      expect(dialog).toHaveTextContent("Moves to Starter on February 1 at $99.00 a month.");
    });

    it("a move scheduled after the confirm opened is named from the server's answer", async () => {
      await show(pricing());
      type150();
      await press("Save custom fee");
      answers({
        ...pricing(),
        monthly: 150,
        moves: { planKey: "STARTER", planName: "Starter", day: "February 1", monthly: 99 },
      });
      await confirm();
      expect(
        await screen.findByText(
          "Saved. On Growth the price is $150.00 a month. Moves to Starter on February 1 at $99.00 a month.",
        ),
      ).toBeInTheDocument();
    });

    it("the read fails: the confirm opens all the same, from what the form has", async () => {
      await show(pricing());
      mockFetchPricing.mockRejectedValueOnce(new Error("Network Error"));
      type150();
      expect(await press("Save custom fee")).toHaveTextContent("$150.00/mo for Growth");
      // a read that never answers ends after 5 seconds, as a failed one
      expect(mockFetchPricing).toHaveBeenLastCalledWith(TENANT_ID, 5000);
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: 150, shownOn: "GROWTH" }));
    });

    it("Clear, its price went along: Scale's catalog price", async () => {
      await show(pricing());
      mockFetchPricing.mockResolvedValue(
        onScale({ monthly: 100, override: { monthly: 100, annual: null }, setAside: null }),
      );
      expect(await press("Clear (revert to catalog)")).toHaveTextContent(
        `${MOVED} This tenant will revert to the catalog price for Scale`,
      );
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: null, shownOn: "SCALE" }));
    });

    it("Clear, its price stayed behind: the Growth price is removed and Scale does not change", async () => {
      await show(pricing());
      mockFetchPricing.mockResolvedValue(onScale());
      expect(await press("Clear (revert to catalog)")).toHaveTextContent(
        `${MOVED} The $100.00 a month for Growth is removed. What this business pays on Scale does not change.`,
      );
      await confirm();
      await waitFor(() => expect(sent()[0]).toMatchObject({ monthly: null, planKey: "GROWTH" }));
    });

    it("a double click reads once and saves once", async () => {
      await show(pricing());
      type150();
      const save = screen.getByRole("button", { name: "Save custom fee" });
      fireEvent.click(save);
      fireEvent.click(save);
      await screen.findByRole("dialog");
      expect(mockFetchPricing).toHaveBeenCalledTimes(2);
      await confirm();
      await waitFor(() => expect(sent()).toHaveLength(1));
    });
  });

  describe("the business moved to Scale between the confirm and the save", () => {
    const press = async (button: string) => {
      fireEvent.click(screen.getByRole("button", { name: button }));
      await confirm();
    };
    const type150 = () =>
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "150" } });

    it("its price went along: the page says $150 on Scale, as the server did", async () => {
      await show(pricing());
      answers(onScale({ monthly: 150, annual: 1500, source: "override", setAside: null }));
      type150();
      await press("Save custom fee");
      expect(
        await screen.findByText(/^Saved - .* On Scale the price is \$150\.00 a month\.$/),
      ).toBeInTheDocument();
      expect(mockUpdate.mock.calls[0][1]).toMatchObject({ monthly: 150, shownOn: "GROWTH" });
      expect(mockUpdate.mock.calls[0][1]).not.toHaveProperty("planKey");
    });

    it("Clear: the page says Scale's list price", async () => {
      await show(pricing());
      answers(onScale({ setAside: null }));
      await press("Clear (revert to catalog)");
      expect(await screen.findByText(/On Scale the price is \$599\.00 a month\.$/)).toBeVisible();
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: null,
        annual: null,
        effective: "next_cycle",
        shownOn: "GROWTH",
      });
    });

    it("its price stayed behind: the page says $150 is for Growth and Scale is $599", async () => {
      await show(pricing());
      answers(onScale({ setAside: { planKey: "GROWTH", monthly: 150, annual: null } }));
      type150();
      await press("Save custom fee");
      expect(
        await screen.findByText(
          "Saved: $150.00 a month for Growth. On Scale the price is $599.00 a month.",
        ),
      ).toBeInTheDocument();
    });

    it("billed by the year: the page says the yearly price", async () => {
      const yearly = { ...pricing().subscription, billingInterval: "year" };
      await show({ ...pricing(), subscription: yearly });
      answers(onScale({ monthly: 150, annual: 1500, setAside: null }));
      type150();
      await press("Save custom fee");
      expect(await screen.findByText(/On Scale the price is \$1,500\.00 a year\.$/)).toBeVisible();
    });
  });

  it("an older server: no other plan is offered and no plan is sent, so the save is not refused", async () => {
    await show({ ...pricing(), setAside: undefined });
    expect(screen.queryByLabelText("Plan this price is for")).toBeNull();
    await saveWith("80");
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 80,
        annual: null,
        effective: "next_cycle",
      }),
    );
  });

  it("a price kept for another plan is named, and never fills the boxes", async () => {
    await show(onScale());
    expect(screen.getByText("$100.00 a month for Growth, not used on Scale.")).toBeInTheDocument();
    expect(screen.getByLabelText("Monthly (USD)")).toHaveValue(null);
    expect(screen.getByText("Catalog")).toBeInTheDocument();
  });

  it("a yearly-only price kept for another plan reads by the year", async () => {
    await show(onScale({ setAside: { planKey: "GROWTH", monthly: null, annual: 1000 } }));
    expect(screen.getByText("$1,000.00 a year for Growth, not used on Scale.")).toBeInTheDocument();
  });

  it("removing it names its plan, and says what the business pays does not change", async () => {
    await show(onScale());
    fireEvent.click(screen.getByRole("button", { name: "Remove the Growth price" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "What this business pays on Scale does not change.",
    );
    await confirm();
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: null,
        annual: null,
        effective: "next_cycle",
        planKey: "GROWTH",
      }),
    );
  });

  it("a price is saved for a named plan in one step", async () => {
    await show(onScale({ setAside: null }));
    expect(screen.getByLabelText("Plan this price is for")).toHaveValue("SCALE");
    fireEvent.change(screen.getByLabelText("Plan this price is for"), {
      target: { value: "GROWTH" },
    });
    fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "120" } });
    answers({ ...onScale(), setAside: { planKey: "GROWTH", monthly: 120, annual: null } });
    fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent("This price counts only on Growth: $120.00/mo");
    expect(dialog).toHaveTextContent("What this business pays on Scale does not change.");
    await confirm();
    await waitFor(() =>
      expect(mockUpdate).toHaveBeenCalledWith(TENANT_ID, {
        monthly: 120,
        annual: null,
        effective: "next_cycle",
        planKey: "GROWTH",
      }),
    );
    expect(
      await screen.findByText(
        "Saved: $120.00 a month for Growth. On Scale the price is $599.00 a month.",
      ),
    ).toBeInTheDocument();
  });

  describe("the business moves to another plan at the next billing date", () => {
    const MOVES = "Moves to Growth on February 1 at $249.00 a month.";
    const moves = { planKey: "GROWTH", planName: "Growth", day: "February 1", monthly: 249 };
    const open = async (button: string) => {
      fireEvent.click(screen.getByRole("button", { name: button }));
      return screen.findByRole("dialog");
    };

    it("a price saved for its plan now: the confirm and the saved line say what it pays from that day", async () => {
      await show(onScale({ setAside: null, moves }));
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "420" } });
      const dialog = await open("Save custom fee");
      expect(dialog).toHaveTextContent("This price counts only on Scale: $420.00/mo");
      expect(dialog).toHaveTextContent(MOVES);
      expect(dialog).not.toHaveTextContent(/will be billed|next billing date/);
      answers(onScale({ monthly: 420, annual: 4200, setAside: null, moves }));
      await confirm();
      expect(
        await screen.findByText(`Saved. On Scale the price is $420.00 a month. ${MOVES}`),
      ).toBeInTheDocument();
    });

    it("its price removed: the same sentence", async () => {
      await show({ ...pricing(), planKey: "SCALE", planName: "Scale", moves });
      const dialog = await open("Clear (revert to catalog)");
      expect(dialog).toHaveTextContent(MOVES);
      expect(dialog).not.toHaveTextContent(/next billing date/);
      answers(onScale({ setAside: null, moves }));
      await confirm();
      expect(
        await screen.findByText(`Saved. On Scale the price is $599.00 a month. ${MOVES}`),
      ).toBeInTheDocument();
    });

    it("prorated now: both days are named", async () => {
      await show({ ...pricing(), planKey: "SCALE", planName: "Scale", moves });
      fireEvent.click(screen.getByRole("radio", { name: /Now, prorated/ }));
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "420" } });
      const dialog = await open("Save custom fee");
      expect(dialog).toHaveTextContent(/It applies now, prorated/);
      expect(dialog).toHaveTextContent(MOVES);
    });

    it("a price saved for the plan it moves to: the old price of that day is not named", async () => {
      await show(onScale({ setAside: null, moves }));
      fireEvent.change(screen.getByLabelText("Plan this price is for"), {
        target: { value: "GROWTH" },
      });
      fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "120" } });
      const dialog = await open("Save custom fee");
      expect(dialog).toHaveTextContent("This price counts only on Growth: $120.00/mo");
      expect(dialog).not.toHaveTextContent("$249.00");
    });
  });

  it("saving for another plan says that this plan goes back to its list price", async () => {
    await show(pricing());
    fireEvent.change(screen.getByLabelText("Plan this price is for"), {
      target: { value: "SCALE" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "The price on Growth goes back to the catalog price.",
    );
  });

  it("a new price for this plan says it replaces the one kept for the other", async () => {
    await show(onScale());
    fireEvent.change(screen.getByLabelText("Monthly (USD)"), { target: { value: "300" } });
    fireEvent.click(screen.getByRole("button", { name: "Save custom fee" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(
      "It replaces the $100.00 a month for Growth.",
    );
  });

  it("no other plan is offered where the server would keep the price on this one", async () => {
    await show(pricing(), []);
    expect(screen.queryByLabelText("Plan this price is for")).toBeNull();
  });

  it.each([
    ["its own", 1250, null, "$1,250.00"],
    ["kept for Growth", null, { planKey: "GROWTH", monthly: 100, annual: 1000 }, null],
    ["none", null, null, null],
  ])("an Enterprise business, special price %s", async (_n, monthly, setAside, shown) => {
    await show(
      {
        ...pricing(),
        override: { monthly, annual: null },
        planKey: "ENTERPRISE",
        planName: monthly && "Enterprise",
        resolvable: monthly !== null,
        monthly,
        annual: monthly && monthly * 10,
        setAside,
      },
      [],
    );
    const said = (text: RegExp) => screen.queryAllByText(text).length;
    expect(said(/has no catalog price/)).toBe(shown ? 0 : 1);
    expect(said(/for Growth, not used on Enterprise/)).toBe(setAside ? 1 : 0);
    if (shown) expect(screen.getByText(shown)).toBeInTheDocument();
    expect(screen.getByLabelText("Monthly (USD)")).toHaveValue(monthly);
  });

  it("a business that moved while the form was open: its boxes are filled again for the new plan", async () => {
    mockFetchPricing.mockResolvedValue(pricing(null));
    const { rerender } = render(<TenantPricingCard tenantId={TENANT_ID} readAgainOn={1} />);
    expect(await screen.findByLabelText("Monthly (USD)")).toHaveValue(100);
    mockFetchPricing.mockResolvedValue(onScale());
    rerender(<TenantPricingCard tenantId={TENANT_ID} readAgainOn={2} />);
    await waitFor(() => expect(screen.getByLabelText("Monthly (USD)")).toHaveValue(null));
  });
});
