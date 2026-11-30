import { useEffect, useMemo, useState } from "react";
import {
  ActivityIndicator,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { Ionicons } from "@expo/vector-icons";
import { useLocalSearchParams, useRouter } from "expo-router";
import { ios } from "@routeflow/ui/tokens";
import { FilterChipRow, NavAction, NavBar, Pill, SearchBar } from "@routeflow/ui/mobile/ios";
import {
  useAdminInvoices,
  useBusinessSettings,
  type AdminInvoice,
} from "../../../../lib/api/admin";
import { useInvoicePdf } from "../../../../lib/api/invoices";
import { fmtCalendarDate } from "../../../../lib/format-date";
import { INVOICE_SORTS, invoiceListParams } from "../../../../lib/invoice-list-params";
import { calendarDayInZone, invoiceRowFigures } from "../../../../lib/invoice-row-figures";
import { printPdf } from "../../../../lib/print-pdf";
import { showToast } from "../../../../lib/toast";

const FILTERS = [
  { id: "ALL", label: "All" },
  { id: "DRAFT", label: "Draft" },
  { id: "SENT", label: "Sent" },
  { id: "OVERDUE", label: "Overdue" },
  { id: "PAID", label: "Paid" },
  { id: "VOID", label: "Voided" },
] as const;

type FilterId = (typeof FILTERS)[number]["id"];

function statusPill(status: string): {
  variant: "brand" | "green" | "orange" | "red" | "gray";
  label: string;
} {
  switch (status) {
    case "DRAFT":
      return { variant: "gray", label: "Draft" };
    case "SENT":
      return { variant: "brand", label: "Sent" };
    case "VIEWED":
      return { variant: "brand", label: "Viewed" };
    case "PARTIAL":
      return { variant: "orange", label: "Partial" };
    case "PAID":
      return { variant: "green", label: "Paid" };
    case "OVERDUE":
      return { variant: "red", label: "Overdue" };
    case "VOID":
      return { variant: "gray", label: "Voided" };
    default:
      return { variant: "gray", label: status };
  }
}

function fmtCurrency(n: number | string | undefined): string {
  const v = typeof n === "string" ? Number(n) : (n ?? 0);
  return `$${(Number.isFinite(v) ? v : 0).toFixed(2)}`;
}

export default function InvoicesListScreen() {
  const router = useRouter();
  const params = useLocalSearchParams<{ status?: string; customerId?: string }>();
  const initialFilter: FilterId =
    (FILTERS.find((f) => f.id === params.status)?.id as FilterId) ?? "ALL";
  const [filter, setFilter] = useState<FilterId>(initialFilter);
  const [search, setSearch] = useState("");
  // B714: "View invoices" on a customer opens this tab scoped to that customer; the chip below clears it.
  const [customerId, setCustomerId] = useState<string | undefined>(params.customerId || undefined);
  // The tab stays mounted: a later "View invoices" from another customer must re-scope it.
  useEffect(() => setCustomerId(params.customerId || undefined), [params.customerId]);

  const [sort, setSort] = useState<string>(INVOICE_SORTS[0].id);

  const { data, isLoading, isFetching, refetch } = useAdminInvoices(
    invoiceListParams({ filter, search, customerId, sort }),
  );
  const invoices = data?.data ?? [];
  // Days overdue count on the business's own day; until the zone is known no count is shown.
  const settings = useBusinessSettings();
  const tenantDay = settings.data?.timezone ? calendarDayInZone(settings.data.timezone) : undefined;

  const pdf = useInvoicePdf();
  const [printingIds, setPrintingIds] = useState<ReadonlySet<string>>(() => new Set());
  const printRow = (inv: AdminInvoice) => {
    if (printingIds.has(inv.id)) return;
    setPrintingIds((prev) => new Set(prev).add(inv.id));
    const done = () =>
      setPrintingIds((prev) => {
        const next = new Set(prev);
        next.delete(inv.id);
        return next;
      });
    pdf.mutate(inv.id, {
      onSuccess: async (res) => {
        if (!res?.url) {
          done();
          showToast("PDF is still generating, try again in a moment.");
          return;
        }
        try {
          await printPdf({ url: res.url, filename: `${inv.invoiceNumber || "invoice"}.pdf` });
        } finally {
          done();
        }
      },
      onError: () => {
        done();
        showToast("Couldn't print the PDF.");
      },
    });
  };

  return (
    <SafeAreaView style={styles.safe} edges={["top", "left", "right"]}>
      <NavBar
        largeTitle="Invoices"
        trailing={
          <NavAction
            label="New"
            bold
            onPress={() => router.push("/(operator)/invoices/new" as any)}
          />
        }
      />
      <SearchBar placeholder="Search number, customer…" value={search} onChangeText={setSearch} />
      <FilterChipRow
        chips={FILTERS.map((f) => ({ label: f.label }))}
        value={FILTERS.find((f) => f.id === filter)?.label ?? "All"}
        onChange={(label) =>
          setFilter((FILTERS.find((f) => f.label === label)?.id as FilterId) ?? "ALL")
        }
      />
      <FilterChipRow
        chips={INVOICE_SORTS.map((s) => ({ label: s.label }))}
        value={INVOICE_SORTS.find((s) => s.id === sort)?.label ?? INVOICE_SORTS[0].label}
        onChange={(label) =>
          setSort(INVOICE_SORTS.find((s) => s.label === label)?.id ?? INVOICE_SORTS[0].id)
        }
      />
      {customerId ? (
        <Pressable
          style={styles.customerChip}
          onPress={() => {
            // R-455: clear the route param too (as the orders tab does), so the next "View invoices" for the SAME
            // customer changes the param again and re-scopes the tab; clearing only the state left the param unchanged.
            setCustomerId(undefined);
            router.setParams({ customerId: undefined });
          }}
          accessibilityRole="button"
          accessibilityLabel="Clear customer filter"
        >
          <Text style={styles.customerChipText}>Customer filter ✕</Text>
        </Pressable>
      ) : null}
      <ScrollView
        showsVerticalScrollIndicator={false}
        refreshControl={
          <RefreshControl refreshing={isFetching && !isLoading} onRefresh={refetch} />
        }
      >
        {isLoading ? (
          <View style={styles.center}>
            <ActivityIndicator color={ios.brand} />
          </View>
        ) : invoices.length === 0 ? (
          <View style={styles.center}>
            <Text style={styles.empty}>{search ? "No invoices match." : "No invoices yet."}</Text>
          </View>
        ) : (
          <View style={{ paddingHorizontal: 16, gap: 8, paddingBottom: 24 }}>
            {invoices.map((inv) => (
              <Row
                key={inv.id}
                inv={inv}
                tenantDay={tenantDay}
                printing={printingIds.has(inv.id)}
                onPrint={() => printRow(inv)}
                onPress={() => router.push(`/(operator)/invoices/${inv.id}`)}
              />
            ))}
          </View>
        )}
      </ScrollView>
    </SafeAreaView>
  );
}

function Row({
  inv,
  tenantDay,
  printing,
  onPrint,
  onPress,
}: {
  inv: AdminInvoice;
  tenantDay: string | undefined;
  printing: boolean;
  onPrint: () => void;
  onPress: () => void;
}) {
  const { paid, credit, advance, daysOverdue } = invoiceRowFigures(inv, tenantDay);
  // Treat as overdue if computed isOverdue flag is set, regardless of stored status
  const s = inv.isOverdue ? { variant: "red" as const, label: "Overdue" } : statusPill(inv.status);
  const dueLabel = useMemo(() => {
    if (!inv.dueDate) return "";
    return `Due ${fmtCalendarDate(inv.dueDate)}`;
  }, [inv.dueDate]);
  const balance = inv.balanceDue ?? inv.total;
  return (
    <Pressable style={styles.row} onPress={onPress}>
      <View style={styles.rowHead}>
        <View style={{ flex: 1, minWidth: 0 }}>
          <Text style={styles.title} numberOfLines={1}>
            {inv.invoiceNumber}
          </Text>
          <Text style={styles.sub} numberOfLines={1}>
            {inv.customer?.businessName ?? "Customer"}
            {dueLabel ? ` · ${dueLabel}` : ""}
          </Text>
        </View>
        <Pill variant={s.variant} dot>
          {s.label}
        </Pill>
      </View>
      <View style={styles.rowFoot}>
        <Text style={styles.balance}>{fmtCurrency(balance)}</Text>
        <Text style={styles.totalText}>of {fmtCurrency(inv.total)}</Text>
        <View style={{ flex: 1 }} />
        <Pressable
          onPress={onPrint}
          disabled={printing}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel={`Print invoice ${inv.invoiceNumber}`}
        >
          {printing ? (
            <ActivityIndicator color={ios.brand} />
          ) : (
            <Ionicons name="print-outline" size={18} color={ios.label2} />
          )}
        </Pressable>
      </View>
      <View style={styles.figures}>
        <Text style={styles.figure}>
          Paid {fmtCurrency(paid)}
          {credit > 0 ? ` · +${fmtCurrency(credit)} credit` : ""}
          {advance > 0 ? ` · +${fmtCurrency(advance)} advance` : ""}
        </Text>
        {daysOverdue ? (
          <Text style={[styles.figure, styles.overdue]}>
            {daysOverdue} {daysOverdue === 1 ? "day" : "days"} overdue
          </Text>
        ) : null}
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: ios.bg },
  center: { padding: 40, alignItems: "center" },
  customerChip: {
    alignSelf: "flex-start",
    marginHorizontal: 16,
    marginBottom: 8,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: ios.bgElev,
  },
  customerChipText: { fontSize: 12, fontFamily: "Inter_600SemiBold", color: ios.brand },
  empty: { fontSize: 14, fontFamily: "Inter_400Regular", color: ios.label2 },
  row: { backgroundColor: ios.bgElev, borderRadius: 12, padding: 14 },
  rowHead: { flexDirection: "row", alignItems: "center", gap: 10 },
  title: { fontSize: 15, fontFamily: "Inter_600SemiBold", color: ios.label, letterSpacing: -0.2 },
  sub: { fontSize: 12, fontFamily: "Inter_400Regular", color: ios.label2, marginTop: 2 },
  rowFoot: {
    marginTop: 10,
    flexDirection: "row",
    alignItems: "baseline",
    gap: 6,
  },
  balance: {
    fontSize: 17,
    fontFamily: "Inter_700Bold",
    color: ios.label,
    fontVariant: ["tabular-nums"],
  },
  totalText: { fontSize: 12, fontFamily: "Inter_400Regular", color: ios.label2 },
  figures: { marginTop: 6, flexDirection: "row", gap: 12, flexWrap: "wrap" },
  figure: { fontSize: 12, fontFamily: "Inter_400Regular", color: ios.label2 },
  overdue: { color: ios.system.redInk, fontFamily: "Inter_600SemiBold" },
});
