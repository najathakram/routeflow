import React from "react";
import { Text, View } from "@react-pdf/renderer";
import type { HowToPayRow } from "../system-config/how-to-pay";

/**
 * W-1475 S4a / W-1486 PR-5: the "How to pay" block every customer PDF prints from `howToPayRows`. It lays the rows out
 * and decides nothing: no rows, no block. A labelled row reads "Pay to: Acme Foods LLC"; the unlabelled Notes line prints
 * its value alone. Values are react-pdf text, so markup in them prints as typed.
 */
export function PdfHowToPay({ rows, color }: { rows: HowToPayRow[] | undefined; color: string }) {
  if (!rows?.length) return null;
  return (
    <View style={{ marginTop: 18 }} wrap={false}>
      <Text
        style={{
          fontSize: 10,
          fontFamily: "Helvetica-Bold",
          color,
          marginBottom: 6,
        }}
      >
        How to pay
      </Text>
      {rows.map((row) => (
        <Text key={row.field} style={{ fontSize: 8.5, color, lineHeight: 1.5 }}>
          {row.label ? (
            <>
              <Text style={{ fontFamily: "Helvetica-Bold" }}>{row.label}: </Text>
              {row.value}
            </>
          ) : (
            row.value
          )}
        </Text>
      ))}
    </View>
  );
}
