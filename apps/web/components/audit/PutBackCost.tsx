"use client";

import * as React from "react";
import { Button, useToast } from "@routeflow/ui/web";
import { ConfirmDialog } from "@/components/ConfirmDialog";
import { useSetCostBasis } from "@/lib/api/inventory";
import { pieceMoney, putBackNowOf } from "@/lib/cost-entry";
import { outcomeUnknown } from "@/lib/credit-note-error-copy";
import { costWarning, useCostSave } from "@/lib/use-cost-save";

/** W-3902: sets a product's cost back to the one a history line replaced. The API works the figure out again on saving. */
export function PutBackCost(props: {
  productId: string;
  name: string;
  lineId: string;
  cost: number;
}) {
  const { productId, name, lineId } = props;
  const [now, setNow] = React.useState<number | null>(null); // today's figure, once the API refused the shown one
  const cost = now ?? props.cost;
  const [open, setOpen] = React.useState(false);
  const setCost = useSetCostBasis();
  const { toast } = useToast();
  const state = useCostSave(null);
  const price = `${pieceMoney(cost)} per piece`;
  const ask = () => {
    state.sending = setCost.isPending;
    setNow(null);
    setOpen(true);
  };
  const putBack = () => {
    // a double click's second press: also on the window as it closes, or on a question that just changed
    if (state.sending || performance.now() - state.askedAt < 600) return;
    state.sending = true;
    setCost.mutateAsync({ productId, putBackOf: lineId, shownCost: cost }).then(
      (saved) => {
        setOpen(false);
        toast({
          title: "Cost put back",
          description: `${name} costs ${pieceMoney(Number(saved.unitCost))} per piece.`,
          variant: "success",
        });
      },
      (err: unknown) => {
        if (!outcomeUnknown(err)) {
          state.sending = false;
          const today = putBackNowOf(err);
          if (today === null) return; // toasted app-wide, and the question stays
          state.askedAt = performance.now();
          const description = `The old cost of ${name} is ${pieceMoney(today)} per piece now. Nothing was saved.`;
          if (state.closed)
            return void toast(costWarning({ title: "Cost not put back", description }));
          setNow(today);
          return setOpen(true); // also after Escape: the press gets its answer
        }
        setOpen(false);
        const description = `We couldn't confirm that the cost of ${name} was saved. Check it before you set it again.`;
        toast(costWarning({ title: "Cost not confirmed", description }));
      },
    );
  };
  return (
    <>
      <Button
        size="sm"
        variant="secondary"
        className="max-md:min-h-11"
        aria-label={`Put back ${price}`}
        onClick={ask}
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
      >
        {now !== null && (
          <p role="alert" className="text-sm font-medium text-navy">
            This product changed while the page was open. Nothing was saved yet.
          </p>
        )}
      </ConfirmDialog>
    </>
  );
}
