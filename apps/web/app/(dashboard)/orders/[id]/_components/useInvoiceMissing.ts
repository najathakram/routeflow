"use client";

import * as React from "react";
import { savedWithoutInvoice, savedWithoutInvoiceSentence } from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { goToGenerateInvoice } from "./PosOrderActions";

/**
 * W-2934: a status change that saved the order but not its invoice. Says so and, when there is no invoice at all,
 * takes the reader to the page's own invoice button.
 */
export function useInvoiceMissing() {
  const { toast } = useToast();
  return React.useCallback(
    (err: unknown, showStatus: (status: "DELIVERED" | "OUT_FOR_DELIVERY") => void): boolean => {
      const fact = savedWithoutInvoice(err);
      if (!fact?.saved.status) return false; // only a status change; the button's own errors pass on
      showStatus(fact.saved.status === "shipped" ? "OUT_FOR_DELIVERY" : "DELIVERED");
      toast({
        title: savedWithoutInvoiceSentence(fact, false),
        variant: "warning",
        duration: LONG_TOAST_MS,
      });
      if (fact.missing === "invoice") goToGenerateInvoice();
      return true;
    },
    [toast],
  );
}
