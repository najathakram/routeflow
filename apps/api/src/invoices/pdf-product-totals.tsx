import React from "react";
import { Text, View, StyleSheet } from "@react-pdf/renderer";
import type { FamilyRow } from "@routeflow/pricing";
import { wrapBetween } from "./paper-product-totals";

/**
 * W-2719: "Total by product" on the invoice PDF and the packing slip; the rows come from
 * `paperProductTotals`. A row never splits, the heading never ends a page without its first row, and a
 * long list flows onto the next page.
 */
const styles = StyleSheet.create({
  box: { width: 240, alignSelf: "flex-end", marginTop: 10 },
  heading: { fontSize: 9, fontFamily: "Helvetica-Bold", marginBottom: 3 },
  row: { flexDirection: "row", paddingVertical: 2 },
  name: { flex: 1, fontSize: 9, paddingRight: 8 },
  count: { maxWidth: "65%", flexShrink: 0, alignItems: "flex-end" },
  headline: { fontSize: 9, textAlign: "right" },
  detail: { fontSize: 7, color: "#666", textAlign: "right" },
});

export function PdfProductTotals({ rows }: { rows?: ReadonlyArray<FamilyRow> }) {
  if (!rows?.length) return null;
  const line = (row: FamilyRow) => (
    <View key={row.key} style={styles.row} wrap={false}>
      <Text style={styles.name}>{row.name}</Text>
      <View style={styles.count}>
        <Text style={styles.headline}>{wrapBetween(row.headline)}</Text>
        {row.detail ? <Text style={styles.detail}>{wrapBetween(row.detail)}</Text> : null}
      </View>
    </View>
  );
  return (
    <View style={styles.box}>
      <View wrap={false}>
        <Text style={styles.heading}>Total by product</Text>
        {line(rows[0])}
      </View>
      {rows.slice(1).map(line)}
    </View>
  );
}
