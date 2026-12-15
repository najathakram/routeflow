import React from "react";
import { Document, Page, Text, View } from "@react-pdf/renderer";
import type { AccountStatement } from "@routeflow/types";
import {
  DANGER,
  GRAY,
  StatementFooter,
  StatementLetterhead,
  SUCCESS,
  statementBrand,
  type StatementTenantInfo,
} from "../buyer/statement-pdf-shared";
import { buildAccountStatementPdfModel, type Tone } from "./account-statement-pdf-model";
import type { StatementView } from "./statement-view";
import { PdfHowToPay } from "../common/pdf-how-to-pay";

/**
 * SA-1078 (W-1096) PR-3: the printable "Open balance" statement, layout only. Every word and figure comes from
 * `buildAccountStatementPdfModel` (account-statement-pdf-model.ts), which is built from the server's read; nothing is
 * added, netted or clamped here. Rows and the foot are kept whole (`wrap={false}`), the foot is the last block before the
 * fixed page footer, so a long statement wraps across pages and ends with the Open balance.
 */
export function AccountStatementPdfTemplate({
  statement,
  tenant,
  generatedAt,
  view,
}: {
  statement: AccountStatement;
  tenant: StatementTenantInfo | null;
  generatedAt: Date;
  /** W-1475 PR-B: the grouped sections; absent on a page drawn without one (the old open-invoices table). */
  view?: StatementView;
}) {
  const { navy, styles } = statementBrand(tenant);
  const m = buildAccountStatementPdfModel(statement, view);
  const tone = (t: Tone) => (t === "danger" ? DANGER : t === "success" ? SUCCESS : navy);

  // Column widths (flex).
  const col = {
    invoice: { flex: 1.5 },
    due: { flex: 1.6 },
    money: { flex: 1.1, textAlign: "right" as const },
  };

  // Layout pieces the sectioned page and the old open-invoices page share (one copy of each).
  const BoldMoney = ({ children }: { children: React.ReactNode }) => (
    <Text style={[styles.cellTextRight, col.money, { fontFamily: "Helvetica-Bold" }]}>
      {children}
    </Text>
  );
  const MoneyHead = ({ credit }: { credit: boolean }) => (
    <View style={styles.tableHeader}>
      <Text style={[styles.tableHeaderText, col.invoice]}>Invoice</Text>
      <Text style={[styles.tableHeaderText, col.due]}>Due</Text>
      <Text style={[styles.tableHeaderText, col.money]}>Total</Text>
      <Text style={[styles.tableHeaderText, col.money]}>Paid</Text>
      {credit ? <Text style={[styles.tableHeaderText, col.money]}>Credit</Text> : null}
      <Text style={[styles.tableHeaderText, col.money]}>Unpaid</Text>
    </View>
  );
  const DueCell = ({ row }: { row: { due: string; late: string | null } }) => (
    <View style={col.due}>
      <Text style={styles.cellText}>{row.due}</Text>
      {row.late ? (
        <Text style={{ fontSize: 7, color: DANGER, marginTop: 1 }}>{row.late}</Text>
      ) : null}
    </View>
  );
  const Row = ({ idx, children }: { idx: number; children: React.ReactNode }) => (
    <View wrap={false} style={[styles.tableRow, idx % 2 === 1 ? styles.tableRowAlt : {}]}>
      {children}
    </View>
  );
  const NoRows = () => (
    <View style={styles.tableRow}>
      <Text style={styles.cellText}>No open invoices.</Text>
    </View>
  );

  return (
    <Document title={m.title} author={tenant?.businessName ?? undefined}>
      <Page size="A4" style={styles.page}>
        <View style={styles.header}>
          <StatementLetterhead tenant={tenant} styles={styles} />
          <View style={{ alignItems: "flex-end" }}>
            <Text style={styles.title}>STATEMENT</Text>
            <Text style={styles.subtitle}>{m.asOfLabel}</Text>
          </View>
        </View>

        <View style={styles.billGrid}>
          <View style={styles.billSection}>
            <Text style={styles.billLabel}>Statement For</Text>
            <Text style={styles.billValue}>{m.customerName}</Text>
          </View>
        </View>

        <View style={styles.totalsWrapper} wrap={false}>
          <View style={styles.totalsBox}>
            {m.summary.map((line, idx) =>
              idx === 0 ? (
                <View key={line.label} style={styles.totalBigRow}>
                  <Text style={[styles.totalBigLabel, { color: tone(line.tone) }]}>
                    {line.label}
                  </Text>
                  <Text style={[styles.totalBigValue, { color: tone(line.tone) }]}>
                    {line.value}
                  </Text>
                </View>
              ) : (
                <View key={line.label} style={styles.totalRow}>
                  <Text style={[styles.totalLabel, { color: tone(line.tone) }]}>{line.label}</Text>
                  <Text style={[styles.totalValue, { color: tone(line.tone) }]}>{line.value}</Text>
                </View>
              ),
            )}
          </View>
        </View>

        {m.creditNote ? (
          <Text style={{ fontSize: 7, color: GRAY, marginTop: 4 }}>{m.creditNote}</Text>
        ) : null}
        {m.pastNote ? (
          <Text style={{ fontSize: 7, color: GRAY, marginTop: 4 }}>{m.pastNote}</Text>
        ) : null}

        {/* W-1989: an activity statement's dated ledger, opening line to closing line */}
        {m.ledger ? (
          <>
            <Text style={styles.sectionTitle}>Account activity</Text>
            <View style={styles.tableHeader}>
              <Text style={[styles.tableHeaderText, styles.colDate]}>Date</Text>
              <Text style={[styles.tableHeaderText, styles.colDescription]}>Activity</Text>
              <Text style={[styles.tableHeaderText, col.money]}>Amount</Text>
              <Text style={[styles.tableHeaderText, col.money]}>Balance</Text>
            </View>
            <View wrap={false} style={styles.tableRow}>
              <Text style={[styles.cellText, styles.colDate]} />
              <Text
                style={[styles.cellText, styles.colDescription, { fontFamily: "Helvetica-Bold" }]}
              >
                {m.ledger.opening.label}
              </Text>
              <View style={col.money} />
              <BoldMoney>{m.ledger.opening.value}</BoldMoney>
            </View>
            {m.ledger.rows.map((r, idx) => (
              <Row key={r.key} idx={idx}>
                <Text style={[styles.cellText, styles.colDate]}>{r.date}</Text>
                <Text style={[styles.cellText, styles.colDescription]}>{r.what}</Text>
                <Text style={[styles.cellTextRight, col.money]}>{r.amount}</Text>
                <Text style={[styles.cellTextRight, col.money]}>{r.balance}</Text>
              </Row>
            ))}
            <View wrap={false} style={styles.tableRow}>
              <Text style={[styles.cellText, styles.colDate]} />
              <Text
                style={[styles.cellText, styles.colDescription, { fontFamily: "Helvetica-Bold" }]}
              >
                {m.ledger.closing.label}
              </Text>
              <View style={col.money} />
              <BoldMoney>{m.ledger.closing.value}</BoldMoney>
            </View>
          </>
        ) : null}

        {m.sections ? (
          m.sections.length > 0 ? (
            m.sections.map((sec) => (
              <View key={sec.key}>
                <Text style={styles.sectionTitle}>{sec.title}</Text>
                <MoneyHead credit={false} />
                {sec.rows.map((row, idx) => (
                  <Row key={row.key} idx={idx}>
                    <Text style={[styles.cellText, col.invoice]}>{row.invoice}</Text>
                    <DueCell row={row} />
                    <Text style={[styles.cellTextRight, col.money]}>{row.total}</Text>
                    <Text style={[styles.cellTextRight, col.money]}>{row.paid}</Text>
                    <BoldMoney>{row.unpaid}</BoldMoney>
                  </Row>
                ))}
                <View wrap={false} style={styles.tableRow}>
                  <Text style={[styles.cellText, col.invoice, { fontFamily: "Helvetica-Bold" }]}>
                    {sec.totalLabel}
                  </Text>
                  <View style={col.due} />
                  <BoldMoney>{sec.total.original}</BoldMoney>
                  <BoldMoney>{sec.total.paid}</BoldMoney>
                  <BoldMoney>{sec.total.remaining}</BoldMoney>
                </View>
              </View>
            ))
          ) : (
            <NoRows />
          )
        ) : (
          <>
            <Text style={styles.sectionTitle}>Open invoices</Text>
            <MoneyHead credit={m.showCreditColumn} />
            {m.invoices.length > 0 ? (
              m.invoices.map((row, idx) => (
                <Row key={row.key} idx={idx}>
                  <View style={col.invoice}>
                    <Text style={styles.cellText}>{row.invoice}</Text>
                    {row.notSent ? (
                      <Text style={{ fontSize: 7, color: GRAY, marginTop: 1 }}>{row.notSent}</Text>
                    ) : null}
                  </View>
                  <DueCell row={row} />
                  <Text style={[styles.cellTextRight, col.money]}>{row.total}</Text>
                  <Text style={[styles.cellTextRight, col.money]}>{row.paid}</Text>
                  {m.showCreditColumn ? (
                    <Text style={[styles.cellTextRight, col.money]}>{row.credit}</Text>
                  ) : null}
                  <BoldMoney>{row.unpaid}</BoldMoney>
                </Row>
              ))
            ) : (
              <NoRows />
            )}
          </>
        )}
        {m.payments.length > 0 ? (
          <>
            <Text style={styles.sectionTitle}>Paid in the last 30 days</Text>
            <View style={styles.tableHeader}>
              <Text style={[styles.tableHeaderText, styles.colDate]}>Date</Text>
              <Text style={[styles.tableHeaderText, styles.colDescription]}>Payment</Text>
              <Text style={[styles.tableHeaderText, styles.colAmount]}>Amount</Text>
            </View>
            {m.payments.map((p, idx) => (
              <Row key={p.key} idx={idx}>
                <Text style={[styles.cellText, styles.colDate]}>{p.date}</Text>
                <Text style={[styles.cellText, styles.colDescription]}>{p.what}</Text>
                <Text style={[styles.cellTextRight, styles.colAmount, { color: SUCCESS }]}>
                  {p.amount}
                </Text>
              </Row>
            ))}
            {m.paymentsNote ? (
              <Text style={{ fontSize: 7, color: GRAY, marginTop: 4 }}>{m.paymentsNote}</Text>
            ) : null}
          </>
        ) : null}
        {m.refunds.length > 0 ? (
          <>
            <Text style={styles.sectionTitle}>Refunded in the last 30 days</Text>
            {m.refunds.map((r, idx) => (
              <Row key={r.key} idx={idx}>
                <Text style={[styles.cellText, styles.colDate]}>{r.date}</Text>
                <Text style={[styles.cellText, styles.colDescription]}>{r.what}</Text>
                <Text style={[styles.cellTextRight, styles.colAmount]}>{r.amount}</Text>
              </Row>
            ))}
          </>
        ) : null}

        {m.credits.length > 0 ? (
          <>
            <Text style={styles.sectionTitle}>Credits</Text>
            <View style={styles.tableHeader}>
              <Text style={[styles.tableHeaderText, styles.colDate]}>Date</Text>
              <Text style={[styles.tableHeaderText, styles.colDescription]}>Credit</Text>
              <Text style={[styles.tableHeaderText, styles.colAmount]}>Available</Text>
            </View>
            {m.credits.map((c, idx) => (
              <Row key={c.key} idx={idx}>
                <Text style={[styles.cellText, styles.colDate]}>{c.date}</Text>
                <Text style={[styles.cellText, styles.colDescription]}>{c.what}</Text>
                <Text style={[styles.cellTextRight, styles.colAmount, { color: SUCCESS }]}>
                  {c.amount}
                </Text>
              </Row>
            ))}
          </>
        ) : null}

        {/* W-1475 S4a: the remittance tab's rows; nothing prints when no field is set. */}
        <PdfHowToPay rows={tenant?.howToPay} color={navy} />

        {/* The foot: the last block on the last page, kept whole. */}
        <View style={styles.totalsWrapper} wrap={false}>
          <View style={styles.totalsBox}>
            <View style={styles.totalDivider} />
            <View style={styles.totalBigRow}>
              <Text style={[styles.totalBigLabel, { color: navy }]}>{m.foot.label}</Text>
              <Text style={[styles.totalBigValue, { color: navy }]}>{m.foot.value}</Text>
            </View>
          </View>
        </View>

        <StatementFooter tenant={tenant} generatedAt={generatedAt} styles={styles} />
      </Page>
    </Document>
  );
}
