import { planLabel } from "../../../../_components/AdminBadge";
import { formatMoney } from "@/lib/format";
import type { TenantPricingResponse } from "@/lib/api/platform-pricing";

type SetAside = NonNullable<TenantPricingResponse["setAside"]>;

/** "$100.00 a month for Growth": a special price kept for a plan the business is not on (W-3058). */
export const keptPrice = (p: SetAside) =>
  `${[
    p.monthly == null ? null : `${formatMoney(p.monthly)} a month`,
    p.annual == null ? null : `${formatMoney(p.annual)} a year`,
  ]
    .filter(Boolean)
    .join(" and ")} for ${planLabel(p.planKey)}`;

/** "$100.00 a month for Growth, not used on Scale". */
export const keptPriceNotUsed = (p: SetAside, planName: string) =>
  `${keptPrice(p)}, not used on ${planName}`;
