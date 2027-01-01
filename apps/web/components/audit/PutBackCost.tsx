"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useSetCostBasis } from "@/lib/api/inventory";
import { pieceMoney } from "@/lib/cost-entry";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { costWarning } from "@/lib/use-cost-save";

/** W-3902: sets a product's cost back to the one a history line replaced. The API works the figure out again on saving. */
export function PutBackCost(props: {
  productId: string;
  name: string;
  lineId: string;
  cost: number;
}) {
  const { productId, name, lineId, cost } = props;
  const [open, setOpen] = React.useState(false);
  const setCost = useSetCostBasis();
  const { toast } = useToast();
  const price = `${pieceMoney(cost)} per piece`;
  const putBack = () =>
    setCost.mutateAsync({ productId, putBackOf: lineId }).then(
      (saved) => {
        setOpen(false);
        toast({
          title: "Cost put back",
          description: `${name} costs ${pieceMoney(Number(saved.unitCost))} per piece.`,
          variant: "success",
        });
      },
      (err: unknown) => {
        if (!outcomeUnknown(err)) return; // any other error is toasted app-wide, and the question stays
        setOpen(false);
        const description = `We couldn't confirm that the cost of ${name} was saved. Check it before you set it again.`;
        toast(costWarning({ title: "Cost not confirmed", description }));
      },
    );
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        className="max-md:min-h-11"
        aria-label={`Put back ${price}`}
        onClick={() => setOpen(true)}
      >
        Put back
      </Button>
      <ConfirmDialog
        open={open}
        onClose={() => setOpen(false)}
        onConfirm={putBack}
        title={`Set the cost back to ${price}?`}
        description="Open stock lots keep the cost they have now."
        confirmLabel="Put back"
        variant="warning"
        loading={setCost.isPending}
      />
    </>
  );
}
