import type { CheckoutPickLine } from "./billing";

/** W-2917: what the back office sees before and after it presses Ask to Pay. Every sentence and figure is the server's. */
export interface PayRequestView<TDate = string> {
  businessName: string;
  /** Where this business stands, in one sentence. */
  status: string;
  planName: string | null;
  /** What a month costs, add-ons included, and whose price the plan line is. Null while it can't be priced. */
  price: { monthly: number; source: "override" | "catalog"; lines: CheckoutPickLine[] } | null;
  /** Every active admin with an address: they all get the mail. */
  to: { email: string; name: string; confirmed: boolean }[];
  /** When the card is charged. Null when `blocked`. */
  charge: string | null;
  /** What the business is told when a card is charged later, also when `blocked`: a link sent by hand has the same terms. */
  cardLater: string | null;
  /** Why asking isn't possible, and what to do. Null: it is. */
  blocked: string | null;
  /** `blocked` only because the plan has no price: the way out is the price form. */
  needsPrice: boolean;
  /** They canceled their own trial: "{business} canceled its trial on …". Asking then needs `anyway`. */
  canceled: string | null;
  /** The last request that was really sent. `open`: still waiting. */
  asked: {
    at: TDate;
    open: boolean;
    settledAt: TDate | null;
    /** `card`: they finished the checkout (a card added may charge later). `payment`: staff recorded one. */
    settledBy: "card" | "payment" | null;
  } | null;
}

export interface PayRequestResult<TDate = string> {
  /** Set when this same request (plan and price) went out in the last 10 minutes: nothing was sent now. */
  alreadySentAt: TDate | null;
  sent: string[];
  notSent: string[];
}
