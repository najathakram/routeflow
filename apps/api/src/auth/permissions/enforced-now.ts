import type { OperatorPermissionGroup } from "@prisma/client";

/**
 * What a switched-off group already stops, in any permissions mode (the call sites that read the deny list or ask
 * `staffMay`). The permissions view hands it to the web as plain phrases; the web joins nothing from
 * `STAFF_CAPABILITY_RULES`. `enforced-now.inventory.spec.ts` fails when a call site maps to no entry here.
 */
export const ENFORCED_NOW: { group: OperatorPermissionGroup; actions: string[] }[] = [
  {
    group: "PRICING",
    actions: ["Type a custom line price", "See costs and margins"],
  },
  {
    group: "ORDERS",
    actions: [
      "Void a sale",
      "Use the counter till",
      "Sell a restricted product with a reason",
      "Set an order date",
    ],
  },
  {
    group: "FINANCE",
    actions: [
      "Edit an order after its invoice is final",
      "Split a payment by hand",
      "Pay out a customer's credit as money",
      "See customer balances, once Customers is off too",
    ],
  },
];
