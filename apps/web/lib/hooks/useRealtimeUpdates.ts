"use client";

import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useToast } from "@routeflow/ui/web";
import { connectSocket, disconnectSocket } from "../socket";
import { OP_KEYS } from "../auth-keys";
import { describeReturnReason } from "@/lib/reason-copy";
import { invalidateInvoiceMoney } from "@/lib/api/invoices";
import { ECHO_GRACE_MS, holdOrderEcho, wasCreatedHere } from "@/lib/order-created-echo";

/**
 * #1535: every query root the handlers below refresh. Events missed while the socket was down are never
 * replayed, so a RE-connect refreshes all of them once ("invoices" and "collections" are what invalidateInvoiceMoney
 * moves for invoice.updated).
 */
const REALTIME_QUERY_ROOTS = [
  "routes",
  "orders",
  "invoices",
  "collections",
  "dashboard",
  "drivers",
  "returns",
  "payment-requests",
  "credit-notes",
  "customers",
] as const;

export function useRealtimeUpdates() {
  const qc = useQueryClient();
  const { toast } = useToast();

  useEffect(() => {
    if (typeof window === "undefined") return;

    const token = localStorage.getItem(OP_KEYS.accessToken);
    if (!token) return;

    const echoTimers = new Set<ReturnType<typeof setTimeout>>();
    const socket = connectSocket(token);

    // The first connect is covered by the page's own loads; only a later one has missed events to catch up on.
    let hasConnected = socket.connected;
    const onConnect = () => {
      if (hasConnected) {
        for (const root of REALTIME_QUERY_ROOTS) void qc.invalidateQueries({ queryKey: [root] });
      }
      hasConnected = true;
    };
    socket.on("connect", onConnect);

    socket.on("connect_error", (err) => {
      console.error("[WS] connect_error:", err.message);
      toast({
        title: "Real-time connection failed",
        description: "Live updates may be unavailable. Retrying…",
        variant: "error",
      });
    });

    socket.on("route.stop.completed", () => {
      void qc.invalidateQueries({ queryKey: ["routes"] });
      void qc.invalidateQueries({ queryKey: ["orders"] });
    });

    socket.on(
      "order.created",
      (data: { orderId?: string; orderNumber: string; customerName: string; urgent: boolean }) => {
        void qc.invalidateQueries({ queryKey: ["orders"] });
        void qc.invalidateQueries({ queryKey: ["dashboard"] });
        const show = () =>
          toast({
            title: data.urgent ? "🚨 Urgent order placed" : "New order placed",
            description: `${data.customerName} — order ${data.orderNumber}`,
            variant: data.urgent ? "error" : undefined,
          });
        // W-1870 V2: while this tab's own sale is in flight the echo waits for the reply, which says whose it is.
        if (holdOrderEcho({ orderId: data.orderId, orderNumber: data.orderNumber, show })) return;
        // F17: this tab's own create is announced by its "Order created" toast; wait a beat so the create response
        // can claim the event before we decide whether it is somebody else's order.
        const timer = setTimeout(() => {
          echoTimers.delete(timer);
          if (wasCreatedHere(data.orderNumber, data.orderId)) return;
          show();
        }, ECHO_GRACE_MS);
        echoTimers.add(timer);
      },
    );

    socket.on("order.urgent.placed", (data: { orderNumber: string; customerName: string }) => {
      void qc.invalidateQueries({ queryKey: ["orders"] });
      toast({
        title: "Urgent order placed",
        description: `${data.customerName} — order ${data.orderNumber}`,
        variant: "error",
      });
    });

    socket.on(
      "order.statusChanged",
      (data: { orderId: string; orderNumber: string; status: string }) => {
        void qc.invalidateQueries({ queryKey: ["orders"] });
        void qc.invalidateQueries({ queryKey: ["orders", data.orderId] });
      },
    );

    socket.on("driver.status.updated", (data: { driverName: string; status: string }) => {
      void qc.invalidateQueries({ queryKey: ["drivers"] });
      void qc.invalidateQueries({ queryKey: ["routes"] });
      toast({
        title: "Driver status changed",
        description: `${data.driverName} is now ${data.status.toLowerCase()}`,
      });
    });

    socket.on("return.created", (data: { customerName: string; reason: string }) => {
      void qc.invalidateQueries({ queryKey: ["returns"] });
      toast({
        title: "New return submitted",
        description: `${data.customerName} — reason: ${describeReturnReason(data.reason)}`,
      });
    });

    socket.on(
      "invoice.updated",
      (data: { invoiceNumber: string; invoiceId: string; status: string }) => {
        // B76: a remote payment / status change also moves the order page's invoice badge.
        invalidateInvoiceMoney(qc, data.invoiceId);
      },
    );

    // A buyer declared a cash payment from the portal — it sits PENDING until an
    // operator approves it under Finance → Payment Requests.
    socket.on(
      "buyer.payment.requested",
      (data: { customerName: string; kind: "CARD" | "CASH" }) => {
        void qc.invalidateQueries({ queryKey: ["payment-requests"] });
        if (data.kind !== "CASH") return;
        toast({
          title: "Cash payment declared",
          description: `${data.customerName} — approve it under Finance → Payment Requests`,
        });
      },
    );

    // B343: this handler never invalidated the customer statement query, so a
    // statement left open kept showing pre-credit-note outstanding/available-credit
    // figures. `customerId` was always on the wire (CreditNoteCreatedPayload) — just
    // never read here.
    socket.on(
      "creditNote.created",
      (data: { creditNoteNumber: string; creditNoteId: string; customerId: string }) => {
        void qc.invalidateQueries({ queryKey: ["credit-notes"] });
        void qc.invalidateQueries({ queryKey: ["credit-notes", data.creditNoteId] });
        void qc.invalidateQueries({ queryKey: ["customers", data.customerId, "statement"] });
      },
    );

    // B343: voidCreditNote fired no socket event at all — a remote void never reached
    // an open customer statement or credit-notes view.
    socket.on(
      "creditNote.voided",
      (data: { creditNoteNumber: string; creditNoteId: string; customerId: string }) => {
        void qc.invalidateQueries({ queryKey: ["credit-notes"] });
        void qc.invalidateQueries({ queryKey: ["credit-notes", data.creditNoteId] });
        void qc.invalidateQueries({ queryKey: ["customers", data.customerId, "statement"] });
      },
    );

    return () => {
      echoTimers.forEach(clearTimeout);
      socket.off("connect", onConnect); // not a blanket off: socket.ts keeps its own connect listener
      socket.off("connect_error");
      socket.off("route.stop.completed");
      socket.off("order.created");
      socket.off("order.urgent.placed");
      socket.off("order.statusChanged");
      socket.off("driver.status.updated");
      socket.off("return.created");
      socket.off("invoice.updated");
      socket.off("buyer.payment.requested");
      socket.off("creditNote.created");
      socket.off("creditNote.voided");
      disconnectSocket();
    };
  }, [qc, toast]);
}
