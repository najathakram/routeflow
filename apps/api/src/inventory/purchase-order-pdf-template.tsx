import React from "react";
import { Document, Page, Text, View } from "@react-pdf/renderer";
import {
  GRAY,
  StatementFooter,
  StatementLetterhead,
  statementBrand,
  type StatementTenantInfo,
} from "../buyer/statement-pdf-shared";
import type { PoPdfModel } from "./purchase-order-pdf-model";

/**
 * W-1477 S3a: the purchase order a supplier receives, layout only. Every word and figure comes from
 * `buildPurchaseOrderPdfModel`; the letterhead and footer are the statement's (`statement-pdf-shared`), so the
 * business block matches every other document. Rows are kept whole and the foot is the last block, so a long order
 * wraps across pages and ends with its total.
 */
export function PurchaseOrderPdfTemplate({
  model: m,
  tenant,
  generatedAt,
}: {
  model: PoPdfModel;
  tenant: StatementTenantInfo | null;
  generatedAt: Date;
}) {
  const { navy, styles } = statementBrand(tenant);
  const col = {
    name: { flex: 2.4 },
    sku: { flex: 1 },
    qty: { flex: 1.6 },
    money: { flex: 1.1, textAlign: "right" as const },
  };

  return (
    <Document title={m.title} author={tenant?.businessName ?? undefined}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <StatementLetterhead tenant={tenant} styles={styles} />
          <View style={{ alignItems: "flex-end" }}>
            <Text style={styles.title}>PURCHASE ORDER</Text>
            <Text style={styles.subtitle}>{m.poNumber}</Text>
            <Text style={styles.subtitle}>Date: {m.dateLabel}</Text>
            {m.expectedLabel ? (
              <Text style={styles.subtitle}>Expected: {m.expectedLabel}</Text>
            ) : null}
          </View>
        </View>

        <View style={styles.billGrid}>
          <View style={styles.billSection}>
            <Text style={styles.billLabel}>Supplier</Text>
            {m.supplierLines.map((line, idx) => (
              <Text key={`${idx}-${line}`} style={styles.billValue}>
                {line}
              </Text>
            ))}
          </View>
        </View>

        <View style={styles.tableHeader}>
          <Text style={[styles.tableHeaderText, col.name]}>Item</Text>
          <Text style={[styles.tableHeaderText, col.sku]}>Your SKU</Text>
          <Text style={[styles.tableHeaderText, col.qty]}>Quantity</Text>
          <Text style={[styles.tableHeaderText, col.money]}>Cost</Text>
          <Text style={[styles.tableHeaderText, col.money]}>Total</Text>
        </View>
        {m.rows.map((r, idx) => (
          <View
            key={`${idx}-${r.name}`}
            wrap={false}
            style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}
          >
            <Text style={[styles.cellText, col.name]}>{r.name}</Text>
            <Text style={[styles.cellText, col.sku]}>{r.sku}</Text>
            <Text style={[styles.cellText, col.qty]}>{r.qty}</Text>
            <Text style={[styles.cellTextRight, col.money]}>{r.cost}</Text>
            <Text style={[styles.cellTextRight, col.money, { fontFamily: "Helvetica-Bold" }]}>
              {r.total}
            </Text>
          </View>
        ))}

        <View style={styles.totalsWrapper} wrap={false}>
          <View style={styles.totalsBox}>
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

        <StatementFooter tenant={tenant} generatedAt={generatedAt} styles={styles} />
      </Page>
    </Document>
  );
}
