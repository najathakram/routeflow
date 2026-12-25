import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { StatementReviewGrid } from "@/components/StatementReviewGrid";
import { RecurringInvoiceForm } from "./invoices/recurring/_components/RecurringInvoiceForm";
import VendorBillsPage from "./vendor-bills/page";

/**
 * W-3037: a date the page fills in is the business's day, not the UTC or browser day.
 */
jest.mock("next/navigation", () => ({
  useParams: () => ({}),
  useRouter: () => ({ push: jest.fn(), replace: jest.fn(), back: jest.fn() }),
  usePathname: () => "/",
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" }, isLoading: false }),
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/components/ReAuthProvider", () => ({
  ...jest.requireActual("@/components/ReAuthProvider"),
  useReAuth: () => ({ requireReAuth: jest.fn() }),
}));
jest.mock("@/components/ScanInvoiceModal", () => ({ ScanInvoiceModal: () => null }));
jest.mock("@/components/BarcodeScannerButton", () => ({ BarcodeScannerButton: () => null }));

const mockGet = jest.fn();
const mockPost = jest.fn();
jest.mock("@/lib/api-client", () => ({
  ...jest.requireActual("@/lib/api-client"),
  apiClient: {
    get: (...a: unknown[]) => mockGet(...a),
    post: (...a: unknown[]) => mockPost(...a),
    patch: jest.fn(),
    delete: jest.fn(),
  },
}));

let sendZone: () => Promise<void>;
/** `late`: /settings stays unanswered until `sendZone()`. */
function serve(zone: string, late = false) {
  let answer: (v: unknown) => void = () => {};
  const settings = new Promise((r) => (answer = r));
  const reply = () => answer({ data: { timezone: zone } });
  if (!late) reply();
  sendZone = () =>
    act(async () => {
      reply();
      await jest.advanceTimersByTimeAsync(50);
    });
  mockGet.mockImplementation((url: string) => {
    if (url === "/settings") return settings;
    if (url === "/policies") return Promise.resolve({ data: { policies: [] } });
    if (url === "/inventory/suppliers")
      return Promise.resolve({
        data: [{ id: "s1", name: "Acme Supply", defaultTerms: "Net 30" }],
      });
    if (url === "/vendor-bills")
      return Promise.resolve({
        data: { data: [], meta: { total: 0, page: 1, limit: 20, totalPages: 1 } },
      });
    return Promise.resolve({ data: [] });
  });
  mockPost.mockResolvedValue({ data: { id: "b1", billNumber: "BILL-1" } });
}
const at = (iso: string) => jest.setSystemTime(new Date(iso));
const dates = (root: ParentNode = document) =>
  Array.from(root.querySelectorAll<HTMLInputElement>('input[type="date"]'));
beforeEach(() => {
  jest.useFakeTimers({ advanceTimers: true });
  jest.clearAllMocks();
  Element.prototype.scrollIntoView = jest.fn();
});
afterEach(() => jest.useRealTimers());

async function openBill() {
  renderWithProviders(<VendorBillsPage />);
  await act(() => jest.advanceTimersByTimeAsync(50));
  fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
  const dialog = await screen.findByRole("dialog", { name: /New supplier bill/ });
  await within(dialog).findByRole("option", { name: "Acme Supply" });
  fireEvent.change(within(dialog).getAllByRole("combobox")[0], { target: { value: "s1" } });
  return () => dates(dialog).map((d) => d.value);
}

const statement = (date: string | null) => ({
  scanId: "sc1",
  supplier: "Acme Supply",
  supplierId: "s1",
  periodStart: null,
  periodEnd: null,
  closingBalance: null,
  openingBalance: null,
  matches: [
    {
      line: { date, kind: "INVOICE", refNumber: "R1", amount: 10, runningBalance: null },
      tier: "UNMATCHED",
      billId: null,
      candidates: [],
      preChecked: false,
    },
  ],
});
async function createFromLine(date: string | null, beforeClick = () => {}) {
  renderWithProviders(
    <StatementReviewGrid result={statement(date) as never} onApplied={jest.fn()} />,
  );
  await act(() => jest.advanceTimersByTimeAsync(50));
  beforeClick();
  fireEvent.click(screen.getByRole("button", { name: /Create bill from line/ }));
  await waitFor(() => expect(mockPost).toHaveBeenCalled());
  return mockPost.mock.calls[0][1];
}

const recurring = (initial?: unknown) =>
  renderWithProviders(
    <RecurringInvoiceForm
      mode={initial ? "edit" : "create"}
      initial={initial as never}
      onSubmit={jest.fn()}
      isPending={false}
      submitLabel="Save"
    />,
  );

// 8 PM Dec 24 in Chicago (UTC says the 25th); Dec 25 morning in Sydney (UTC says the 24th).
describe.each([
  ["America/Chicago", "2026-12-25T02:00:00.000Z", "2026-12-24", "Dec 24, 2026", "2026-12-25"],
  ["Australia/Sydney", "2026-12-24T22:00:00.000Z", "2026-12-25", "Dec 25, 2026", "2026-12-26"],
])("%s", (zone, now, today, spoken, tomorrow) => {
  beforeEach(() => {
    at(now);
    serve(zone);
  });

  it("1 new supplier bill: bill date and the due date from terms", async () => {
    const values = await openBill();
    const due = new Date(`${today}T00:00:00Z`);
    due.setUTCDate(due.getUTCDate() + 30);
    await waitFor(() => expect(values()).toEqual([today, due.toISOString().slice(0, 10)]));
  });

  it("2 statement line without a date: shown, then sent", async () => {
    const sent = await createFromLine(null, () =>
      expect(screen.getByText(`Bill date will be ${spoken}`)).toBeInTheDocument(),
    );
    expect(sent).toMatchObject({ billDate: today, dueDate: today });
  });

  it("6 new recurring invoice: first run is the day after today", async () => {
    recurring();
    await act(() => jest.advanceTimersByTimeAsync(50));
    expect(dates()[0].value).toBe(tomorrow);
  });
});

describe("the page stays open past midnight", () => {
  const nextDay = "2026-12-25T06:01:00.000Z"; // 12:01 AM Dec 25 in Chicago
  beforeEach(() => {
    at("2026-12-25T02:00:00.000Z");
    serve("America/Chicago");
  });

  it.each([null, ""])("a statement line dated %p saves the day it shows", async (date) => {
    const sent = await createFromLine(date, () => {
      at(nextDay);
      expect(screen.getByText("Bill date will be Dec 24, 2026")).toBeInTheDocument();
    });
    expect(sent).toMatchObject({ billDate: "2026-12-24", dueDate: "2026-12-24" });
  });

  it("a bill form opened again starts on the new day", async () => {
    const values = await openBill();
    await waitFor(() => expect(values()[0]).toBe("2026-12-24"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    at(nextDay);
    fireEvent.click((await screen.findAllByRole("button", { name: "New bill" }))[0]);
    const again = await screen.findByRole("dialog", { name: /New supplier bill/ });
    expect(dates(again)[0].value).toBe("2026-12-25");
  });
});

describe("the zone arrives while the form is open", () => {
  beforeEach(() => {
    at("2026-12-25T02:00:00.000Z");
    serve("America/Chicago", true);
  });

  it("an untouched bill date moves, and its due date with it", async () => {
    const values = await openBill();
    await waitFor(() => expect(values()).toEqual(["2026-12-25", "2027-01-24"]));
    await sendZone();
    expect(values()).toEqual(["2026-12-24", "2027-01-23"]);
  });

  it("a typed bill date and a typed due date stay", async () => {
    const values = await openBill();
    const [bill, due] = dates(screen.getByRole("dialog"));
    fireEvent.change(bill, { target: { value: "2026-12-01" } });
    fireEvent.change(due, { target: { value: "2026-12-09" } });
    await sendZone();
    expect(values()).toEqual(["2026-12-01", "2026-12-09"]);
  });

  it("a typed due date stays while the bill date moves", async () => {
    const values = await openBill();
    fireEvent.change(dates(screen.getByRole("dialog"))[1], { target: { value: "2027-03-03" } });
    await sendZone();
    expect(values()).toEqual(["2026-12-24", "2027-03-03"]);
  });

  it("a new recurring form moves; an edit form keeps its stored date", async () => {
    recurring();
    recurring({
      id: "ri-1",
      customerId: "c1",
      frequency: "MONTHLY",
      nextRunAt: "2026-12-26T00:00:00.000Z",
      items: [],
    });
    const [created, edited] = dates();
    await sendZone();
    await waitFor(() => expect(created.value).toBe("2026-12-25"));
    expect(edited.value).toBe("2026-12-26");
  });
});

it("a date on the statement wins over today", async () => {
  at("2026-12-25T02:00:00.000Z");
  serve("America/Chicago");
  const sent = await createFromLine("2026-11-30", () =>
    expect(screen.queryByText(/Bill date will be/)).not.toBeInTheDocument(),
  );
  expect(sent).toMatchObject({ billDate: "2026-11-30", dueDate: "2026-11-30" });
});
