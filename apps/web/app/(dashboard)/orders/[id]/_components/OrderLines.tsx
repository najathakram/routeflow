import * as React from "react";
import { PlaceTotals } from "@/components/ProductTotals";
import { OrderLineItemCards } from "./OrderLineItemCards";
import { OrderLineItemsTable } from "./OrderLineItemsTable";

/** W-2719: the order's lines (table or cards), with "Total by product" once under either. */
const withTotals = (View: typeof OrderLineItemsTable) =>
  function OrderLines(props: React.ComponentProps<typeof OrderLineItemsTable>) {
    // the same lines the Summary card's Total quantity counts
    const counted =
      props.orderStatus === "CANCELLED"
        ? props.lineItems
        : props.lineItems.filter((li) => li.status !== "CANCELLED");
    return (
      <>
        <View {...props} />
        {/* both views pull up by -mb-6; the padding gives it back */}
        <div className="pt-6 empty:hidden">
          <PlaceTotals place="orders" as="h4" lines={counted} />
        </div>
      </>
    );
  };

const table = withTotals(OrderLineItemsTable);
const cards = withTotals(OrderLineItemCards);

export const orderLines = (cardList: boolean) => (cardList ? cards : table);
