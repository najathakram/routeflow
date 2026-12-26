import { fakeStripeProducts, type FakeProduct } from "./fake-stripe-products";

/**
 * A STATEFUL fake of the slice of StripeService a plan change touches (SA-733r M7). It applies each
 * `subscriptions.update` to its own item list — a new `price_data` replaces an item's price, `deleted` removes
 * it, an item without an id is created — so a spec can assert the END state ("Stripe == the database") instead
 * of only the call shapes. No network: nothing here can reach a live Stripe.
 */
export interface FakeStripeItem {
  id: string;
  quantity?: number;
  metadata?: Record<string, string>;
  price: Record<string, any>;
  /** Stripe's item-level billing period (epoch seconds) when a spec needs one. */
  current_period_start?: number;
  current_period_end?: number;
}

export function fakeStripeSubscription(
  items: FakeStripeItem[],
  status = "active",
  productSeed: FakeProduct[] = [],
) {
  // An item already on the subscription references a product Stripe knows (and that is active unless seeded otherwise).
  const known = items
    .map((i) => i.price?.product)
    .filter((id): id is string => typeof id === "string" && !productSeed.some((p) => p.id === id))
    .map((id): FakeProduct => ({ id, active: true, name: id }));
  const productTable = fakeStripeProducts([...known, ...productSeed]);
  const state = {
    status,
    metadata: {} as Record<string, string>,
    items: items.map((i) => structuredClone(i)),
    created: 0,
    prices: 0,
    keys: new Set<string>(),
  };
  const snapshot = () => ({
    id: "sub_1",
    status: state.status,
    metadata: { ...state.metadata },
    items: { data: state.items },
  });
  const stripe = {
    state,
    isConfigured: true,
    getSubscription: jest.fn(async (..._a: unknown[]) => snapshot()),
    updateSubscription: jest.fn(
      async (_id: string, params: any, _opts: { idempotencyKey: string }) => {
        // Stripe's own rule: a repeated idempotency key REPLAYS the first call's result, it never applies twice.
        if (_opts?.idempotencyKey) {
          if (state.keys.has(_opts.idempotencyKey)) return snapshot();
          state.keys.add(_opts.idempotencyKey);
        }
        // Stripe refuses an inactive / unknown product BEFORE it applies any item.
        for (const it of params.items ?? []) productTable.assertUsable(it.price_data?.product);
        // Stripe merges metadata by key; an empty string removes the key.
        for (const [k, v] of Object.entries<string>(params.metadata ?? {})) {
          if (v === "") delete state.metadata[k];
          else state.metadata[k] = v;
        }
        for (const it of params.items ?? []) {
          if (it.deleted) {
            state.items = state.items.filter((x) => x.id !== it.id);
          } else if (it.id) {
            const target = state.items.find((x) => x.id === it.id);
            if (target && it.price_data)
              target.price = { ...it.price_data, id: `price_${++state.prices}` };
          } else {
            state.items.push({
              id: `si_new_${++state.created}`,
              quantity: it.quantity,
              metadata: it.metadata,
              price: { ...it.price_data, id: `price_${++state.prices}` },
            });
          }
        }
        return snapshot();
      },
    ),
    client: { products: productTable.products },
    products: productTable,
    /** The base item's current unit amount in cents, as Stripe would bill it. */
    amountOf: (id: string) => state.items.find((x) => x.id === id)?.price.unit_amount,
  };
  return stripe;
}
