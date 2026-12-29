import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { AUDIT_ENTITY_TYPE_VALUES, AUDIT_HISTORY_SINCE } from "@routeflow/types";
import type { AuditEntityType, AuditHistoryEntry, AuditHistoryPage } from "@routeflow/types";
import { renderWithProviders } from "@/test-utils/render";
import { fmtCalendarDate } from "@/lib/formatting";
import { AuditHistoryPanel } from "./AuditHistoryPanel";

/**
 * W-1504 T37 (R16): the History panel's states. `apiClient` is mocked at the module boundary; the hook and the panel
 * run for real. The panel shows `label`, never the stored `action` (the spec's guard).
 */
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => mockGet(...a) },
}));

const INVOICE = AUDIT_ENTITY_TYPE_VALUES.find((t) => t === "invoice") as AuditEntityType;

const entry = (over: Partial<AuditHistoryEntry> = {}): AuditHistoryEntry => ({
  id: "e1",
  at: "2026-12-02T15:04:00.000Z",
  action: "invoice.voided",
  label: "Invoice voided",
  area: "INVOICES",
  actor: { id: "u1", name: "Pat Admin" },
  bySupport: false,
  via: null,
  before: null,
  after: null,
  reason: null,
  refs: [],
  source: "AUDIT",
  legacy: false,
  ...over,
});

const page = (entries: AuditHistoryEntry[], nextCursor: string | null = null) => ({
  data: { entries, nextCursor } satisfies AuditHistoryPage,
});

const renderPanel = () =>
  renderWithProviders(<AuditHistoryPanel entityType={INVOICE} entityId="inv-1" />);

beforeEach(() => mockGet.mockReset());
afterEach(() => jest.useRealTimers());

describe("AuditHistoryPanel (W-1504 T37)", () => {
  it("T37a loading: a busy row while the request is pending", () => {
    mockGet.mockReturnValue(new Promise(() => undefined));
    renderPanel();
    expect(document.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(mockGet).toHaveBeenCalledWith("/audit/history", {
      params: { entityType: "invoice", entityId: "inv-1" },
    });
  });

  it("pageSize asks the server for that many rows, and Show more keeps the size", async () => {
    mockGet.mockResolvedValue(page([entry()], "c1"));
    renderWithProviders(<AuditHistoryPanel entityType={INVOICE} entityId="inv-1" pageSize={5} />);
    await screen.findByText("Invoice voided");
    expect(mockGet).toHaveBeenCalledWith("/audit/history", {
      params: { entityType: "invoice", entityId: "inv-1", limit: 5 },
    });
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(2));
    expect(mockGet.mock.calls[1][1].params).toMatchObject({ limit: 5, cursor: "c1" });
  });

  it("T37b empty: no changes recorded since the history start date", async () => {
    mockGet.mockResolvedValue(page([]));
    renderPanel();
    const since = fmtCalendarDate(AUDIT_HISTORY_SINCE);
    expect(since).toBe("Dec 1, 2026");
    expect(await screen.findByText(`No changes recorded since ${since}`)).toBeInTheDocument();
  });

  it("W-3030 empty, a customer: says it is about the price tier, not every change", async () => {
    mockGet.mockResolvedValue(page([]));
    renderWithProviders(<AuditHistoryPanel entityType="Customer" entityId="c-1" />);
    expect(
      await screen.findByText("No price tier changes recorded since Dec 1, 2026"),
    ).toBeInTheDocument();
  });

  it("W-3030 a customer's own page does not repeat the customer's name on the line", async () => {
    mockGet.mockResolvedValue(
      page([
        entry({
          action: "customer.price-tier-changed",
          label: "Price tier changed",
          area: "PRICES",
          before: { pricingTier: 1 },
          after: { pricingTier: 3 },
          refs: [{ type: "Customer", id: "c-1", label: "Acme Deli" }],
        }),
      ]),
    );
    renderWithProviders(<AuditHistoryPanel entityType="Customer" entityId="c-1" />);
    expect(await screen.findByText("Price tier changed")).toBeInTheDocument();
    expect(screen.queryByText(/Acme Deli/)).toBeNull();
  });

  it("W-3037 an agent change and a rate change say who, and old to new", async () => {
    mockGet.mockResolvedValue(
      page([
        entry({
          id: "moved",
          action: "sales-agent.customer-moved",
          label: "Sales agent changed",
          area: "PEOPLE",
          before: { agent: "Ann" },
          after: { agent: "Ben" },
          refs: [{ type: "Customer", id: "c-1", label: "Acme Deli" }],
        }),
        entry({
          id: "rate",
          action: "sales-agent.rate-changed",
          label: "Commission rate changed",
          area: "PEOPLE",
          before: { ratePct: 10 },
          after: { ratePct: 5 },
          refs: [{ type: "SalesAgent", id: "a-1", label: "Ann" }],
        }),
      ]),
    );
    renderPanel();
    expect(await screen.findByText("Sales agent: Ann → Ben")).toBeInTheDocument();
    expect(screen.getByText("Customer: Acme Deli")).toBeInTheDocument();
    expect(screen.getByText("Commission rate: 10% → 5%")).toBeInTheDocument();
    expect(screen.getByText("Agent: Ann")).toBeInTheDocument();
  });

  it("T37c error: a message and Retry; Retry asks again and shows the entries", async () => {
    mockGet
      .mockRejectedValueOnce({ response: { status: 500 } })
      .mockResolvedValueOnce(page([entry()]));
    renderPanel();
    expect(await screen.findByText("Couldn't load history.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Invoice voided")).toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledTimes(2);
  });

  it("T37d 403: renders nothing and never retries", async () => {
    jest.useFakeTimers();
    mockGet.mockRejectedValue({ response: { status: 403 } });
    renderPanel();
    await act(async () => {
      await jest.advanceTimersByTimeAsync(2000);
    });
    // The toast region shares the test container, so assert the panel's own root and copy are absent.
    expect(screen.queryByTestId("audit-history")).toBeNull();
    expect(screen.queryByText("Couldn't load history.")).toBeNull();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("T37e labels: shows the label, never the stored action code", async () => {
    mockGet.mockResolvedValue(page([entry()]));
    renderPanel();
    expect(await screen.findByText("Invoice voided")).toBeInTheDocument();
    expect(screen.queryByText(/invoice\.voided/)).toBeNull();
  });

  it("T37f show more: the next request carries the cursor and appends page 2 after page 1", async () => {
    mockGet
      .mockResolvedValueOnce(page([entry({ id: "p1", label: "Invoice issued" })], "c1"))
      .mockResolvedValueOnce(page([entry({ id: "p2", label: "Invoice created" })], null));
    renderPanel();
    await screen.findByText("Invoice issued");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    await screen.findByText("Invoice created");
    expect(mockGet).toHaveBeenLastCalledWith("/audit/history", {
      params: { entityType: "invoice", entityId: "inv-1", cursor: "c1" },
    });
    const labels = screen.getAllByTestId("audit-history-label").map((n) => n.textContent);
    expect(labels).toEqual(["Invoice issued", "Invoice created"]);
    expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
  });

  it("T37g values: mapped keys show old → new, money formatted; other keys and legacy rows show no values", async () => {
    mockGet.mockResolvedValue(
      page([
        entry({
          id: "v1",
          before: { total: 100, status: "SENT", passwordHash: "x" },
          after: { total: 0, status: "VOID" },
        }),
        entry({
          id: "v2",
          label: "Payment recorded",
          legacy: true,
          before: { amount: 5 },
          after: { amount: 10 },
        }),
      ]),
    );
    renderPanel();
    expect(await screen.findByText("Total: $100.00 → $0.00")).toBeInTheDocument();
    expect(screen.getByText("Status: Issued → Void")).toBeInTheDocument();
    expect(screen.queryByText(/passwordHash/i)).toBeNull();
    expect(screen.getByText("Payment recorded")).toBeInTheDocument();
    expect(screen.queryByText(/Amount:/)).toBeNull();
  });

  it("T37h actor: a missing actor reads Not recorded; a reason shows as plain text", async () => {
    mockGet.mockResolvedValue(page([entry({ actor: null, reason: "Entered twice" })]));
    renderPanel();
    expect(await screen.findByText(/Not recorded/)).toBeInTheDocument();
    expect(screen.getByText("Entered twice")).toBeInTheDocument();
    await waitFor(() => expect(mockGet).toHaveBeenCalledTimes(1));
  });

  it("T37i a page with no entries array reads as empty, never a crash (a generic mock or an older API)", async () => {
    // Red first: `flatMap((p) => p.entries)` gave [undefined] and `e.id` threw at the first render of the page.
    mockGet.mockResolvedValue({ data: {} });
    renderPanel();
    expect(
      await screen.findByText(`No changes recorded since ${fmtCalendarDate(AUDIT_HISTORY_SINCE)}`),
    ).toBeInTheDocument();
  });
});

describe("AuditHistoryPanel plain words (W-2862)", () => {
  it("shows a void reason code in words and leaves typed reasons alone", async () => {
    mockGet.mockResolvedValue(
      page([entry({ reason: "STAFF_VOID" }), entry({ id: "e2", reason: "Entered twice" })]),
    );
    renderPanel();
    expect(await screen.findByText("Voided by staff")).toBeInTheDocument();
    expect(screen.queryByText("STAFF_VOID")).toBeNull();
    expect(screen.getByText("Entered twice")).toBeInTheDocument();
  });

  it("shows status codes as words, an unknown one too", async () => {
    mockGet.mockResolvedValue(
      page([
        entry({ before: { status: "SENT" }, after: { status: "VOID" } }),
        entry({ id: "e2", before: { status: "ISSUED" }, after: { status: "SOMETHING_NEW" } }),
      ]),
    );
    renderPanel();
    expect(await screen.findByText("Status: Issued → Something new")).toBeInTheDocument();
    expect(document.body).not.toHaveTextContent(/SENT|VOID|ISSUED|SOMETHING_NEW/);
  });

  it("W-3464 a stock line shows the stock before and after; a row without them shows no figure", async () => {
    const stock = { action: "stock.adjustment", label: "Stock adjusted", area: "STOCK" as const };
    mockGet.mockResolvedValue(
      page([
        entry({ ...stock, id: "s1", before: { stock: 100 }, after: { stock: 93 } }),
        entry({ ...stock, id: "s2", before: { stock: 5 }, after: { stock: 0 } }),
        entry({ ...stock, id: "old" }),
      ]),
    );
    renderPanel();
    expect(await screen.findByText("Stock: 100 → 93")).toBeInTheDocument();
    expect(screen.getByText("Stock: 5 → 0")).toBeInTheDocument();
    expect(screen.getAllByText(/^Stock: /)).toHaveLength(2);
  });
});
