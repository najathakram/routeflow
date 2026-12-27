"use client";

import { Button } from "@routeflow/ui/web";
import { RotateCcw } from "lucide-react";
import type { Order } from "@/lib/api/orders";
import { isLineCorrectable } from "@/lib/order-line-lock";
import { ActionTier } from "./ActionTier";

/**
 * W-3175: what reopening is for, said under the button and in its reason box. It names the edit button only while that button
 * is on the page (`canEdit`) and this person may correct a line with it.
 */
export const reopenOnlyIf = (canEdit: boolean, lines: Order["lineItems"], isPos: boolean): string =>
  "Only if the goods were not delivered." +
  (canEdit && lines.some(isLineCorrectable)
    ? ` To change items, quantities or prices, use ${isPos ? "Edit order" : "Edit Items"}: the order stays delivered.`
    : "");

/** The DELIVERED "Reopen order" tier. A paid walk-in sale stays closed (the server refuses it too). */
export function ReopenDeliveredTier({
  locked,
  onlyIf,
  onReopen,
}: {
  locked: boolean;
  onlyIf: string;
  onReopen: () => void;
}) {
  if (locked) return null;
  return (
    <ActionTier tier="secondary">
      <div className="flex flex-col items-start gap-1">
        <Button
          size="sm"
          variant="secondary"
          leftIcon={<RotateCcw className="h-4 w-4" />}
          onClick={onReopen}
        >
          Reopen order
        </Button>
        <p className="text-xs text-navy/70">{onlyIf}</p>
      </div>
    </ActionTier>
  );
}
