"use client";

import * as React from "react";
import { savedWithoutInvoice, savedWithoutInvoiceSentence } from "@routeflow/types";
import { useToast } from "@routeflow/ui/web";
import { useMyPermissions } from "@/lib/api/my-permissions";
import { useOptionalAuth } from "@/lib/auth-context";
import { LONG_TOAST_MS } from "@/lib/generic-toast-copy";
import { goToGenerateInvoice } from "./PosOrderActions";

/**
 * W-2934: a status change that saved the order but not its invoice. Says so and takes the reader to the page's own
 * invoice button; someone who may not make invoices (POST /invoices/from-order: FINANCE or ORDERS) is told who can.
 */
export function useInvoiceMissing() {
  const user = useOptionalAuth()?.user;
  const groups: string[] | undefined = useMyPermissions(user?.id, {
    enabled: user?.role === "OPERATOR",
  }).data?.groups;
  const { toast } = useToast();
  // An unread or unreadable answer hides nothing: the server is the authority.
  const mayInvoice = !groups || groups.includes("FINANCE") || groups.includes("ORDERS");
  const handle = React.useCallback(
    (err: unknown, showStatus: (status: "DELIVERED" | "OUT_FOR_DELIVERY") => void): boolean => {
      const fact = savedWithoutInvoice(err);
      if (!fact?.saved.status) return false; // only a status change; the button's own errors pass on
      showStatus(fact.saved.status === "shipped" ? "OUT_FOR_DELIVERY" : "DELIVERED");
      toast({
        title: savedWithoutInvoiceSentence(fact, mayInvoice ? "order" : "ask"),
        variant: "warning",
        duration: LONG_TOAST_MS,
      });
      if (mayInvoice) goToGenerateInvoice();
      return true;
    },
    [mayInvoice, toast],
  );
  return { mayInvoice, handle };
}
