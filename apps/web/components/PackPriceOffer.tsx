"use client";

import { API_ERROR_CODES, type MyPermissions } from "@routeflow/types";
import { TIER_FIELDS } from "@routeflow/pricing";
import { useToast } from "@routeflow/ui/web";
import { apiClient } from "@/lib/api-client";
import type { SubscriptionView } from "@/lib/api/billing";
import type { OrderTemplate } from "@/lib/api/order-templates";
import { useUpdateProduct, type ApiProduct } from "@/lib/api/products";
import { PRICES_V2_FLAG } from "@/lib/api/units-v2";
import { boxSizeOf, packPriceOffer, type Pack } from "@/lib/pack-price-offer";
import { displayProductName } from "@/lib/product-display";

const OFFER_ID = "pack-price-offer";
/** The newest size saved on any screen: a slower read for an earlier one shows nothing. */
let newest = 0;
type Patch = Record<string, unknown>;
/** Gets the two saves, back and forth; returns what to do after Undo. */
type OnUsed = (back: Patch, forth: Patch) => () => void;

/** The answer, or undefined when it couldn't be read. Asked at the save, so an open page never redraws for it. */
const read = <T,>(url: string): Promise<T | undefined> =>
  apiClient
    .get<T>(url)
    .then((r) => r.data)
    .catch(() => undefined);

/**
 * W-3404: call after a save that may have changed the box size. Says what the price counts for now, and offers the new
 * prices only when everything the press depends on was read.
 */
export function usePackPriceOffer() {
  const { toast, dismiss } = useToast();
  const { mutateAsync } = useUpdateProduct();

  return async (id: string, was: Pack = {}, saved: Patch, onUsed?: OnUsed) => {
    if (boxSizeOf(was) === boxSizeOf(saved)) return;
    const turn = ++newest;
    dismiss(OFFER_ID);
    if (TIER_FIELDS.some((f) => saved[f] !== undefined)) return;
    const [product, orders, plan, rights] = await Promise.all([
      read<ApiProduct>(`/products/${id}`),
      read<OrderTemplate[] | { data?: OrderTemplate[] }>("/order-templates"),
      read<SubscriptionView>("/billing/subscription"),
      read<MyPermissions>("/users/me/permissions"),
    ]);
    const offer = product && packPriceOffer(was, product);
    if (!offer) return;
    // A line counts when it has no unit of its own; paused orders count too.
    const standing = (Array.isArray(orders) ? orders : orders?.data)?.some((o) =>
      o.items.some((i) => i.productId === id && !i.unitLabel),
    );
    const switchOff = plan?.flags && !plan.flags.includes(PRICES_V2_FLAG);
    const mayPrice = rights?.groups?.includes("PRICING");

    const name = displayProductName(product);
    const pack = { expectedUnitsPerBox: product.unitsPerBox ?? null };
    /** Saves the prices. When that fails the message comes back, unless the box size has moved since. */
    const press = (label: string, prices: Patch, again: () => void, then?: () => void) => ({
      label,
      onClick: () =>
        void mutateAsync({ id, ...prices, ...pack }).then(then, (e) => {
          if (e?.response?.data?.code !== API_ERROR_CODES.PRODUCT_PACK_STALE) again();
        }),
    });
    const showUsed = (undone?: () => void) => {
      const action = press("Undo", offer.from, () => showUsed(undone), undone);
      toast({ title: `${name}: ${offer.done}`, variant: "success", duration: 8000, action });
    };
    const used = () => showUsed(onUsed?.({ ...offer.from, ...pack }, { ...offer.to, ...pack }));
    const showOffer = () => {
      if (turn !== newest) return;
      const button = standing === false && switchOff && mayPrice && product.kind !== "FAMILY";
      const description = [
        offer.text,
        offer.hasTiers &&
          `${button ? "The tier prices change" : "Change the tier prices"} the same way.`,
        standing && offer.standing,
        standing === undefined &&
          "If it is on a standing order, check that quantity before you change the price.",
        !switchOff && "Check customers' own prices too.",
      ];
      toast({
        id: OFFER_ID,
        title: `${name}: ${offer.title}`,
        description: description.filter(Boolean).join(" "),
        duration: Infinity,
        action: button ? press(offer.button, offer.to, showOffer, used) : undefined,
      });
    };
    showOffer();
  };
}
