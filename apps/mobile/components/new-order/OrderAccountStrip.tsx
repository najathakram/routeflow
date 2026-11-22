import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useRouter } from "expo-router";
import { ios } from "@routeflow/ui/tokens";
import { useOrderAccountStrip } from "../../lib/api/account-strip";
import { accountStripView, todayInZone } from "../../lib/order-account-strip";

/**
 * What the picked customer owes, right under the customer chip (web twin: CustomerAccountStrip). It informs and offers and
 * NEVER blocks the order (the credit-limit switch stays the only gate). Every figure is the server's; the view model is
 * `accountStripView`. Record payment reuses the existing standalone payment screen (payments/record); staff only.
 */
export function OrderAccountStrip({
  customerId,
  customerName,
}: {
  customerId: string | null;
  customerName?: string | null;
}) {
  const router = useRouter();
  const [expanded, setExpanded] = useState(false);
  const q = useOrderAccountStrip(customerId);
  const view = accountStripView({
    customerId,
    owed: q.owed,
    open: q.open,
    overdue: q.overdue,
    today: q.zone ? todayInZone(q.zone, new Date()) : null,
  });
  if (view.kind === "hidden") return null;

  if (view.kind !== "ready") {
    return (
      <View style={styles.wrap}>
        <View style={[styles.bar, styles.neutral]} accessibilityRole="text">
          <Text style={styles.line}>{view.line}</Text>
          {view.kind === "failed" ? (
            <Pressable onPress={q.retry} hitSlop={10} accessibilityRole="button">
              <Text style={styles.action}>Retry</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }

  return (
    <View style={styles.wrap}>
      <Pressable
        disabled={!view.expandable}
        onPress={() => setExpanded((v) => !v)}
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        style={[styles.bar, view.tone === "warn" ? styles.warn : styles.neutral]}
      >
        <Text style={styles.line}>{view.line}</Text>
        {view.expandable ? <Text style={styles.action}>{expanded ? "Hide" : "View"}</Text> : null}
      </Pressable>
      {expanded && view.expandable ? (
        <View style={styles.list}>
          {view.rows.map((r) => (
            <Pressable
              key={r.id}
              style={styles.row}
              onPress={() => router.push(`/(operator)/(tabs)/invoices/${r.id}` as any)}
              accessibilityRole="button"
            >
              <Text style={styles.rowText}>{r.label}</Text>
            </Pressable>
          ))}
          {view.moreCount > 0 ? (
            <Text style={styles.more}>{`+${view.moreCount} more on the statement`}</Text>
          ) : null}
          <View style={styles.footer}>
            <Pressable
              onPress={() => router.push(`/(operator)/customers/${customerId}/statement` as any)}
              accessibilityRole="button"
              hitSlop={8}
            >
              <Text style={styles.action}>View statement</Text>
            </Pressable>
            <Pressable
              onPress={() =>
                router.push({
                  pathname: "/(operator)/payments/record",
                  params: { customerId: customerId ?? "", customerName: customerName ?? "" },
                } as any)
              }
              accessibilityRole="button"
              hitSlop={8}
            >
              <Text style={styles.action}>Record payment</Text>
            </Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  wrap: { paddingHorizontal: 16, paddingTop: 8 },
  bar: {
    minHeight: 44,
    borderRadius: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 12,
  },
  neutral: { borderColor: ios.separator, backgroundColor: ios.bgElev },
  warn: { borderColor: "#FCD34D", backgroundColor: "#FFFBEB" },
  line: { flex: 1, fontSize: 13, fontFamily: "Inter_600SemiBold", color: ios.label },
  action: { fontSize: 13, fontFamily: "Inter_600SemiBold", color: ios.brand },
  list: {
    marginTop: 6,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: ios.separator,
    overflow: "hidden",
  },
  row: { minHeight: 44, justifyContent: "center", paddingHorizontal: 12 },
  rowText: { fontSize: 13, fontFamily: "Inter_400Regular", color: ios.label },
  footer: {
    minHeight: 44,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 12,
  },
  more: { fontSize: 12, color: ios.label2, paddingHorizontal: 12, paddingBottom: 6 },
});
