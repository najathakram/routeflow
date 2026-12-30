import React from "react";
import { Document, Page, Text, View } from "@react-pdf/renderer";
import {
  DANGER,
  GRAY,
  StatementFooter,
  StatementLetterhead,
  statementBrand,
  type StatementTenantInfo,
} from "../buyer/statement-pdf-shared";
import type { CreditMemoPdfModel } from "./credit-memo-pdf-model";

/**
 * W-3658: the credit memo a customer receives, layout only. Every word of the memo and every figure comes from
 * `buildCreditMemoPdfModel`; the letterhead (with the logo) and footer are the statement's. No payment block.
 */
export function CreditMemoPdfTemplate({
  model: m,
  tenant,
  generatedAt,
}: {
  model: CreditMemoPdfModel;
  tenant: StatementTenantInfo | null;
  generatedAt: Date;
}) {
  const { navy, styles } = statementBrand(tenant);
  const right = { flex: 1.2, textAlign: "right" as const };
  const col = { name: { flex: 4 }, qty: { ...right, flex: 2 }, money: right };
  // A column nothing would print in is not drawn.
  const quantities = m.rows.some((r) => r.quantity);
  const amounts = m.rows.some((r) => r.amount);

  return (
    <Document title={m.title} author={tenant?.businessName ?? undefined}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <StatementLetterhead tenant={tenant} styles={styles} />
          <View style={{ alignItems: "flex-end" }}>
            <Text style={styles.title}>Credit memo</Text>
            <Text style={styles.subtitle}>{m.number}</Text>
            <Text style={styles.subtitle}>Date: {m.dateLabel}</Text>
            {m.expiryLabel ? <Text style={styles.subtitle}>{m.expiryLabel}</Text> : null}
            {m.statusLabel ? (
              <Text style={[styles.title, { color: DANGER, marginTop: 6 }]}>{m.statusLabel}</Text>
            ) : null}
          </View>
        </View>

        <View style={styles.billGrid}>
          <View style={styles.billSection}>
            <Text style={styles.billLabel}>Credit to</Text>
            <Text style={styles.billValue}>{m.customerName ?? "—"}</Text>
            {m.againstLabel ? <Text style={styles.billSub}>{m.againstLabel}</Text> : null}
          </View>
        </View>

        <View style={styles.tableHeader}>
          <Text style={[styles.tableHeaderText, col.name]}>Description</Text>
          {quantities ? <Text style={[styles.tableHeaderText, col.qty]}>Quantity</Text> : null}
          {amounts ? <Text style={[styles.tableHeaderText, col.money]}>Amount</Text> : null}
        </View>
        {m.rows.map((r, idx) => (
          <View
            key={`${idx}-${r.description}`}
            wrap={false}
            style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
          >
            <Text style={[styles.cellText, col.name]}>{r.description}</Text>
            {quantities ? <Text style={[styles.cellTextRight, col.qty]}>{r.quantity}</Text> : null}
            {amounts ? <Text style={[styles.cellTextRight, col.money]}>{r.amount}</Text> : null}
          </View>
        ))}
        {m.linesAreBeforeTax ? (
          <Text style={{ fontSize: 8, color: GRAY, marginTop: 4 }}>
            Line amounts are before tax.
          </Text>
        ) : null}

        <View style={styles.totalsWrapper} wrap={false}>
          <View style={styles.totalsBox}>
            <View style={styles.totalBigRow}>
              <Text style={[styles.totalBigLabel, { color: navy }]}>Credit amount</Text>
              <Text style={[styles.totalBigValue, { color: navy }]}>{m.amount}</Text>
            </View>
            <View style={styles.totalDivider} />
            {m.totals.map((t) => (
              <View key={t.label} style={styles.totalRow}>
                <Text style={styles.totalLabel}>{t.label}</Text>
                <Text style={styles.totalValue}>{t.value}</Text>
              </View>
            ))}
            <View style={styles.totalDivider} />
            <View style={styles.totalBigRow}>
              <Text style={[styles.totalBigLabel, { color: navy }]}>Remaining</Text>
              <Text style={[styles.totalBigValue, { color: navy }]}>{m.remaining}</Text>
            </View>
          </View>
        </View>

        {m.uses.length ? (
          <View style={{ marginTop: 16 }}>
            <Text style={styles.sectionTitle}>Used on</Text>
            {m.uses.map((line, idx) => (
              <Text key={`${idx}-${line}`} style={styles.cellText}>
                {line}
              </Text>
            ))}
          </View>
        ) : null}

        <StatementFooter tenant={tenant} generatedAt={generatedAt} styles={styles} />
      </Page>
    </Document>
  );
}
