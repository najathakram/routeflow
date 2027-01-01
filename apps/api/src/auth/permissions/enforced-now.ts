import type { OperatorPermissionGroup } from "@prisma/client";

/**
 * What a switched-off group already stops, in any permissions mode (the call sites that read the deny list or ask
 * `staffMay`). The permissions view hands it to the web as plain phrases; the web joins nothing from
 * `STAFF_CAPABILITY_RULES`. `enforced-now.inventory.spec.ts` fails when a call site maps to no entry here.
 */
export const ENFORCED_NOW: { group: OperatorPermissionGroup; actions: string[] }[] = [
  {
    group: "PRICING",
    actions: [
      "Type a custom line price",
      "Change a product's price or cost",
      "Change a customer's special price",
    ],
  },
  {
    group: "ORDERS",
    actions: ["Sell a restricted product with a reason", "Set an order date"],
  },
  {
    group: "COUNTER",
    actions: ["Use the counter till", "Void a counter sale"],
  },
  {
    group: "FINANCE",
    actions: [
      "Edit an order after its invoice is final",
      "Pay out a customer's credit as money",
      "See balances on the customer list and its export, once Customers & buyer portal is off too",
    ],
  },
];
