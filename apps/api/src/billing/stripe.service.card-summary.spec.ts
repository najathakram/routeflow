import { StripeService } from "./stripe.service";

/** W-2917 P3: the card named in the billing mails and on the Billing page is the one Stripe charges. */
describe("StripeService.getDefaultCardSummary", () => {
  const card = (last4: string) => ({
    card: { brand: "visa", last4, exp_month: 10, exp_year: 2030 },
  });
  const read = async (onSub: unknown, onCustomer: unknown, subId: string | null = "sub_acme") => {
    const svc = new StripeService({ get: () => undefined } as never);
    (svc as any).stripe = {
      subscriptions: { retrieve: async () => ({ default_payment_method: onSub }) },
      customers: {
        retrieve: async () => ({ invoice_settings: { default_payment_method: onCustomer } }),
      },
    };
    return (await svc.getDefaultCardSummary("cus_acme", subId))?.last4 ?? null;
  };

  it("two different cards: the subscription's own, which Stripe charges first", async () => {
    expect(await read(card("1111"), card("2222"))).toBe("1111");
  });

  it("the customer's card only when the subscription has none, or there is no subscription", async () => {
    expect(await read(null, card("2222"))).toBe("2222");
    expect(await read(card("1111"), card("2222"), null)).toBe("2222");
  });

  it("a bank account on the subscription: no card, never the customer's old one", async () => {
    expect(await read({ us_bank_account: { last4: "6789" } }, card("2222"))).toBeNull();
  });
});
