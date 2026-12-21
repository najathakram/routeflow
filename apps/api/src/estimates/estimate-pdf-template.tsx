import React from "react";
import { Document, Page, Text, View } from "@react-pdf/renderer";
import {
  GRAY,
  StatementFooter,
  StatementLetterhead,
  statementBrand,
  type StatementTenantInfo,
} from "../buyer/statement-pdf-shared";
import type { EstimatePdfModel } from "./estimate-pdf-model";

/**
 * W-2474: the estimate a customer receives, layout only. Every word and figure comes from `buildEstimatePdfModel`;
 * the letterhead and footer are the statement's, so the business block matches every other document.
 */
export function EstimatePdfTemplate({
  model: m,
  tenant,
  generatedAt,
}: {
  model: EstimatePdfModel;
  tenant: StatementTenantInfo | null;
  generatedAt: Date;
}) {
  const { navy, styles } = statementBrand(tenant);
  const col = {
    name: { flex: 3 },
    qty: { flex: 1.6 },
    money: { flex: 1.1, textAlign: "right" as const },
  };

  return (
    <Document title={m.title} author={tenant?.businessName ?? undefined}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <StatementLetterhead tenant={tenant} styles={styles} />
          <View style={{ alignItems: "flex-end" }}>
            <Text style={styles.title}>ESTIMATE</Text>
            <Text style={styles.subtitle}>{m.estimateNumber}</Text>
            {m.revisionLabel ? <Text style={styles.subtitle}>{m.revisionLabel}</Text> : null}
            <Text style={styles.subtitle}>Date: {m.dateLabel}</Text>
            {m.validUntilLabel ? (
              <Text style={styles.subtitle}>Valid until: {m.validUntilLabel}</Text>
            ) : null}
          </View>
        </View>

        <View style={styles.billGrid}>
          <View style={styles.billSection}>
            <Text style={styles.billLabel}>Prepared for</Text>
            {m.customerLines.map((line, idx) => (
              <Text key={`${idx}-${line}`} style={styles.billValue}>
                {line}
              </Text>
            ))}
          </View>
        </View>

        <View style={styles.tableHeader}>
          <Text style={[styles.tableHeaderText, col.name]}>Item</Text>
          <Text style={[styles.tableHeaderText, col.qty]}>Quantity</Text>
          <Text style={[styles.tableHeaderText, col.money]}>Price</Text>
          <Text style={[styles.tableHeaderText, col.money]}>Total</Text>
        </View>
        {m.rows.map((r, idx) => (
          <View
            key={`${idx}-${r.name}`}
            wrap={false}
            style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
          >
            <Text style={[styles.cellText, col.name]}>{r.name}</Text>
            <Text style={[styles.cellText, col.qty]}>{r.qty}</Text>
            <Text style={[styles.cellTextRight, col.money]}>{r.unitPrice}</Text>
            <Text style={[styles.cellTextRight, col.money, { fontFamily: "Helvetica-Bold" }]}>
              {r.total}
            </Text>
          </View>
        ))}

        <View style={styles.totalsWrapper} wrap={false}>
          <View style={styles.totalsBox}>
            {m.totals.map((t) => (
              <View key={t.label} style={styles.totalRow}>
                <Text style={styles.totalLabel}>{t.label}</Text>
                <Text style={styles.totalValue}>{t.value}</Text>
              </View>
            ))}
            <View style={styles.totalDivider} />
            <View style={styles.totalBigRow}>
              <Text style={[styles.totalBigLabel, { color: navy }]}>Total</Text>
              <Text style={[styles.totalBigValue, { color: navy }]}>{m.total}</Text>
            </View>
          </View>
        </View>

        {m.notes ? (
          <View wrap={false} style={{ marginTop: 16 }}>
            <Text style={styles.sectionTitle}>Notes</Text>
            <Text style={{ fontSize: 9, color: GRAY }}>{m.notes}</Text>
          </View>
        ) : null}
        {m.terms ? (
          <View wrap={false} style={{ marginTop: 12 }}>
            <Text style={styles.sectionTitle}>Terms</Text>
            <Text style={{ fontSize: 9, color: GRAY }}>{m.terms}</Text>
          </View>
        ) : null}

        <StatementFooter tenant={tenant} generatedAt={generatedAt} styles={styles} />
      </Page>
    </Document>
  );
}
