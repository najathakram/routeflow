import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { PayRequestView } from "@routeflow/types";
import { GetPaidCard } from "./GetPaidCard";
import { TenantPricingCard } from "./TenantPricingCard";

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/admin-api", () => ({
  superAdminClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
  },
}));

const VIEW: PayRequestView = {
  businessName: "Acme Foods",
  status: "Trial ends January 1, 2027. No card saved.",
  planName: "Enterprise",
  price: { monthly: 100, source: "override", lines: [] },
  to: [{ email: "owner@acme.test", name: "Jamie", confirmed: false }],
  charge: "They can add a card now. Nothing is charged today. First charge January 1, 2027.",
  cardLater: "Add your card by December 28 and nothing is charged that day.",
  blocked: null,
  needsPrice: false,
  canceled: null,
  asked: null,
};
const PRICING = {
  resolvable: false,
  planKey: "ENTERPRISE",
  planName: null,
  monthly: null,
  annual: null,
  source: null,
  currency: "usd",
  override: { monthly: null, annual: null },
  subscription: { stripeSubId: null, status: "none", periodEnd: null, billingInterval: null },
};
let view: PayRequestView;
let openLink: unknown;
let payReport: unknown;
const onCanAsk = jest.fn();
const none = [null, null] as const;
const get = <GetPaidCard tenantId="t1" readAgainOn={none} onCanAsk={onCanAsk} />;
/** The two cards as the page joins them. */
function Page() {
  const [canAsk, setCanAsk] = useState(true);
  return (
    <>
      <GetPaidCard tenantId="t1" readAgainOn={none} onCanAsk={setCanAsk} />
      <TenantPricingCard tenantId="t1" askInstead={canAsk} />
    </>
  );
}
const openSheet = async () => {
  fireEvent.click(await screen.findByRole("button", { name: /^Ask/ }));
  return within(screen.getByRole("dialog", { name: "Ask Acme Foods to Pay" }));
};

beforeEach(() => {
  jest.clearAllMocks();
  view = VIEW;
  openLink = null;
  payReport = { externalPayment: false, hasStripeSubscription: false };
  mockGet.mockImplementation(async (url: string) => {
    if (url.endsWith("/pay-request")) return { data: view };
    if (url.endsWith("/billing/pricing")) return { data: PRICING };
    if (url.endsWith("/open-link")) return { data: openLink };
    return { data: payReport };
  });
});

describe("Get Paid card", () => {
  it("shows the price with its source, the first charge and who isn't confirmed before Send, then who was mailed", async () => {
    mockPost.mockResolvedValue({
      data: { alreadySentAt: null, sent: ["owner@acme.test"], notSent: [] },
    });
    render(get);
    const sheet = await openSheet();
    expect(sheet.getByText(/\$100\.00 a month/)).toHaveTextContent(
      "$100.00 a month (special price)",
    );
    expect(sheet.getByText(VIEW.charge!)).toBeInTheDocument();
    expect(sheet.getByText(/owner@acme\.test/)).toHaveTextContent("Not confirmed yet");
    expect(mockPost).not.toHaveBeenCalled();

    const at = new Date().toISOString();
    view = { ...VIEW, asked: { at, open: true, settledAt: null, settledBy: null } };
    fireEvent.change(sheet.getByLabelText("Note (optional)"), { target: { value: " Hi " } });
    fireEvent.click(sheet.getByRole("button", { name: "Send" }));
    expect(await screen.findByText("Request sent to owner@acme.test.")).toBeInTheDocument();
    expect(mockPost).toHaveBeenCalledWith("/platform-admin/tenants/t1/pay-request", { note: "Hi" });
    expect(await screen.findByText(/^Asked today at .*, not paid yet\.$/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Ask Again" })).toBeInTheDocument();
  });

  it("suspended while the sheet was open: no Send and no Try Again, the card says why", async () => {
    const blocked = "This business is locked, so a payment can't open it. Change its status first.";
    mockPost.mockImplementation(async () => {
      view = { ...VIEW, charge: null, blocked };
      throw {
        response: { status: 409, data: { code: "PAY_REQUEST_NOT_POSSIBLE", message: blocked } },
      };
    });
    render(get);
    fireEvent.click((await openSheet()).getByRole("button", { name: "Send" }));
    expect(await screen.findByText(blocked)).toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(onCanAsk).toHaveBeenLastCalledWith(false);
  });

  it("a mail nobody accepted says so in the sheet and shows no request", async () => {
    mockPost.mockResolvedValue({
      data: { alreadySentAt: null, sent: [], notSent: ["owner@acme.test"] },
    });
    render(<Page />);
    const sheet = await openSheet();
    expect(screen.queryByTestId("payment-link")).not.toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Send" }));
    expect(await sheet.findByRole("alert")).toHaveTextContent(
      "Couldn't email owner@acme.test. Nothing was sent.",
    );
    expect(sheet.getByRole("button", { name: "Try Again" })).toBeInTheDocument();
    expect(screen.queryByText(/^Asked/)).not.toBeInTheDocument();

    // nobody is stuck while mail is down: the link to copy by hand is offered again
    fireEvent.click(sheet.getByRole("button", { name: "Use a Payment Link Instead" }));
    await waitFor(() => expect(screen.getByTestId("payment-link")).toHaveFocus());
  });

  it("no price yet: says so, offers no Ask, and Set Price lands in the price form", async () => {
    const blocked = "This plan has no price yet. Set a price first.";
    view = { ...VIEW, price: null, charge: null, blocked, needsPrice: true };
    render(
      <>
        {get}
        <TenantPricingCard tenantId="t1" askInstead />
      </>,
    );
    const price = await screen.findByLabelText("Monthly (USD)");
    fireEvent.click(await screen.findByRole("button", { name: "Set Price" }));
    await waitFor(() => expect(price).toHaveFocus());
    expect(screen.getByText(blocked)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Ask/ })).not.toBeInTheDocument();
  });

  it("Change Price in the sheet closes it and lands in the price form", async () => {
    render(
      <>
        {get}
        <TenantPricingCard tenantId="t1" askInstead />
      </>,
    );
    const price = await screen.findByLabelText("Monthly (USD)");
    fireEvent.click((await openSheet()).getByRole("button", { name: "Change Price" }));
    await waitFor(() => expect(price).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("not possible: the reason in words, no button, and the page is told", async () => {
    const blocked = "They already pay by card. There is nothing to ask for.";
    view = { ...VIEW, charge: null, blocked };
    render(get);
    expect(await screen.findByText(blocked)).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(onCanAsk).toHaveBeenLastCalledWith(false);
  });

  it("canceled its own trial: a second look, then asks anyway", async () => {
    view = { ...VIEW, canceled: "Acme Foods canceled its trial on January 2, 2027." };
    mockPost.mockResolvedValue({
      data: { alreadySentAt: new Date().toISOString(), sent: [], notSent: [] },
    });
    render(get);
    const sheet = await openSheet();
    expect(sheet.getByText(`${view.canceled} Ask anyway?`)).toBeInTheDocument();
    fireEvent.click(sheet.getByRole("button", { name: "Ask Anyway" }));
    expect(await screen.findByText(/^You already asked today at/)).toBeInTheDocument();
    expect(mockPost.mock.calls[0][1]).toEqual({ anyway: true });
  });

  it("a paid request says when", async () => {
    const [at, settledAt] = ["2026-01-03T18:00:00Z", "2026-01-04T18:00:00Z"];
    view = { ...VIEW, asked: { at, open: false, settledAt, settledBy: "payment" } };
    render(get);
    expect(await screen.findByText("Asked on January 3. Paid on January 4.")).toBeInTheDocument();
  });
});

describe("the hand-copied payment link beside Ask to Pay", () => {
  it("is not offered while asking works, and still is where asking doesn't", async () => {
    const { rerender } = render(<TenantPricingCard tenantId="t1" askInstead />);
    await screen.findByLabelText("Monthly (USD)");
    expect(screen.queryByText("Payment link")).not.toBeInTheDocument();
    rerender(<TenantPricingCard tenantId="t1" askInstead={false} />);
    expect(await screen.findByText("Payment link")).toBeInTheDocument();
  });

  it("a business paid by hand: what it has paid through, and the check before asking", async () => {
    payReport = {
      externalPayment: true,
      hasStripeSubscription: false,
      plan: {
        ok: true,
        paidThrough: "2027-01-01T12:00:00.000Z",
        shape: "trial",
        voidInvoiceIds: [],
      },
    };
    render(<TenantPricingCard tenantId="t1" askInstead />);
    expect(await screen.findByText(/^Paid through Jan/)).toHaveTextContent(
      "If they paid by bank and it isn't shown, record it first",
    );
    expect(screen.queryByText("Payment link")).not.toBeInTheDocument();
  });

  it("says before the link is made what a business with free days left is charged", async () => {
    mockGet.mockImplementation(async (url: string) => {
      if (url.endsWith("/pay-request")) return { data: view };
      if (url.endsWith("/billing/pricing"))
        return {
          data: { ...PRICING, resolvable: true, monthly: 100, annual: 1200, source: "override" },
        };
      return { data: url.endsWith("/open-link") ? null : payReport };
    });
    render(<TenantPricingCard tenantId="t1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Create link" }));
    expect(await screen.findByText(`Tell them: “${VIEW.cardLater}”`)).toBeInTheDocument();
    expect(mockPost).not.toHaveBeenCalled();
  });

  it("a link already open stays, so it can be canceled", async () => {
    openLink = {
      kind: "card",
      url: "https://pay.example.test/x",
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
    };
    render(<TenantPricingCard tenantId="t1" askInstead />);
    expect(await screen.findByRole("button", { name: "Cancel link" })).toBeInTheDocument();
  });
});
