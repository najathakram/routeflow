import { useState } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { Ionicons } from "@expo/vector-icons";
import { ios } from "@routeflow/ui/tokens";
import { mayPrintPackingSlip } from "@routeflow/types";
import { useMyPermissionsForSlip, usePackingSlips } from "../lib/api/orders";
import { printPdf } from "../lib/print-pdf";
import { showToast } from "../lib/toast";

/**
 * IF-6a (mirrors web components/PackingSlipButton): print a packing slip (to pack) for ONE order or ONE
 * invoice; an invoice's slip lists that invoice's own lines. Shown to admins and to operators holding
 * ORDERS or DISPATCH; everyone else (and a read still pending) gets nothing rendered, not a disabled
 * control. Read-only: never ships, moves stock or touches a payment.
 */
export function PackingSlipButton({
  orderId,
  invoiceId,
}: {
  orderId?: string;
  invoiceId?: string;
}) {
  const perms = useMyPermissionsForSlip();
  const slips = usePackingSlips();
  const [busy, setBusy] = useState(false);
  if (!mayPrintPackingSlip(perms.data) || (!orderId && !invoiceId)) return null;

  const print = async () => {
    setBusy(true);
    try {
      const res = await slips.mutateAsync(
        invoiceId ? { invoiceIds: [invoiceId] } : { orderIds: [orderId as string] },
      );
      if (!res.url) {
        showToast(`No packing slip for this ${invoiceId ? "invoice" : "order"}.`);
        return;
      }
      await printPdf({ url: res.url, filename: "packing-slip.pdf" });
    } catch {
      showToast("Could not generate the packing slip. Try again.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <Pressable
      testID="packing-slip-button"
      accessibilityRole="button"
      style={[styles.row, busy && { opacity: 0.5 }]}
      disabled={busy}
      onPress={() => void print()}
    >
      <Ionicons name="cube-outline" size={20} color={ios.brand} />
      <Text style={styles.label}>{busy ? "Preparing slip…" : "Packing slip"}</Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
    padding: 14,
    borderRadius: 14,
    backgroundColor: ios.bgElev,
  },
  label: { fontSize: 15, fontFamily: "Inter_600SemiBold", color: ios.brand },
});
