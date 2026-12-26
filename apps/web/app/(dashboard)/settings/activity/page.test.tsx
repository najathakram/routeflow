import * as React from "react";
import userEvent from "@testing-library/user-event";
import type { AuditHistoryEntry } from "@routeflow/types";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import ActivityPage from "./page";
import { HistoryRow } from "@/components/audit/AuditHistoryPanel";

/** W-1504 PR-8b (T38): the admin Activity feed sends area, person and dates as server params and never filters a page. */
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({ apiClient: { get: (...a: unknown[]) => mockGet(...a) } }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
const mockUsers = jest.fn();
jest.mock("@/lib/api/users", () => ({ useAllUsers: () => mockUsers() }));

const entry = (id: string, over: Partial<AuditHistoryEntry> = {}): AuditHistoryEntry => ({
  id,
  at: "2026-12-02T15:04:00.000Z",
  action: "product.cost-changed",
  label: "Cost changed",
  area: "COST",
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
const reply = (entries: AuditHistoryEntry[], nextCursor: string | null = null) =>
  Promise.resolve({ data: { entries, nextCursor } });
const lastParams = () => mockGet.mock.calls[mockGet.mock.calls.length - 1][1].params;

const PAT = "11111111-1111-4111-8111-111111111111";
beforeEach(() => {
  mockGet.mockReset();
  mockUsers.mockReturnValue({ data: [{ id: PAT, username: "pat" }] });
});

describe("Settings > Activity (W-1504 PR-8b)", () => {
  it("T38: area, person and a date range go to the server as params; the page is never filtered here", async () => {
    mockGet.mockImplementation(() =>
      reply([entry("e1", { area: "STOCK", label: "Stock counted" })]),
    );
    renderWithProviders(<ActivityPage />);
    expect(await screen.findByText("Stock counted")).toBeInTheDocument();
    expect(mockGet.mock.calls[0]).toEqual(["/audit/activity", { params: {} }]);
    const user = userEvent.setup();
    await user.selectOptions(screen.getByLabelText("Area"), "COST");
    await user.selectOptions(
      screen.getByLabelText("Person"),
      "11111111-1111-4111-8111-111111111111",
    );
    await user.type(screen.getByLabelText("From"), "2026-12-01");
    await user.type(screen.getByLabelText("To"), "2026-12-05");
    await waitFor(() => expect(lastParams().to).toBeDefined());
    expect(lastParams()).toMatchObject({
      area: "COST",
      actorId: "11111111-1111-4111-8111-111111111111",
    });
    expect(new Date(lastParams().from).getTime()).toBeLessThan(new Date(lastParams().to).getTime());
    // The server returned a STOCK row for the COST filter: it is shown as returned.
    expect(screen.getByText("Stock counted")).toBeInTheDocument();
  });

  it("a non-admin (403) gets nothing, from exactly one request", async () => {
    mockGet.mockImplementation(() => Promise.reject({ response: { status: 403 } }));
    renderWithProviders(<ActivityPage />);
    await waitFor(() => expect(screen.queryByTestId("audit-activity")).not.toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByText("Activity")).not.toBeInTheDocument();
    expect(mockGet).toHaveBeenCalledTimes(1);
  });

  it("empty feed: every line names the window it read", async () => {
    mockGet.mockImplementation(() => reply([]));
    renderWithProviders(<ActivityPage />);
    expect(await screen.findByText(/^No changes in the last 30 days\./)).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Area"), "COST");
    expect(
      await screen.findByText(/^No matching changes in the last 30 days\./),
    ).toBeInTheDocument();
    await userEvent.selectOptions(screen.getByLabelText("Area"), "");
    await userEvent.type(screen.getByLabelText("To"), "2026-11-01");
    expect(
      await screen.findByText(/^No matching changes in the 30 days up to your To date\./),
    ).toBeInTheDocument();
    await userEvent.type(screen.getByLabelText("From"), "2026-10-20");
    expect(await screen.findByText("No changes match these filters.")).toBeInTheDocument();
    expect(screen.queryByText(/since/)).toBeNull();
  });

  it.each(["From", "To"])(
    "a 5-digit year in %s: a sentence, no request, no crash",
    async (label) => {
      mockGet.mockImplementation(() => reply([]));
      renderWithProviders(<ActivityPage />);
      await screen.findByText(/^No changes in the last 30 days\./);
      mockGet.mockClear();
      fireEvent.change(screen.getByLabelText(label), { target: { value: "20266-12-05" } });
      expect(await screen.findByRole("alert")).toHaveTextContent("Enter a valid date.");
      expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
      await new Promise((r) => setTimeout(r, 20));
      expect(mockGet).not.toHaveBeenCalled();
    },
  );

  it("the person list holds every account, more than one page of /users", () => {
    const many = Array.from({ length: 45 }, (_, i) => ({ id: `id-${i}`, username: `user${i}` }));
    mockUsers.mockReturnValue({ data: many });
    mockGet.mockImplementation(() => reply([]));
    renderWithProviders(<ActivityPage />);
    expect(screen.getByRole("option", { name: "user44" })).toBeInTheDocument();
  });

  it("one visible heading and visible From and To labels", async () => {
    mockGet.mockImplementation(() => reply([]));
    renderWithProviders(<ActivityPage />);
    expect(screen.getAllByText("Activity")).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 1, name: "Activity" })).toBeInTheDocument();
    expect(screen.getByText("From")).toBeVisible();
    expect(screen.getByLabelText("To")).toHaveAttribute("type", "date");
  });

  it.each([
    ["a range over 30 days", "2026-10-01", "2026-12-05", "Pick a range of 30 days or less."],
    ["From older than 30 days, no To", "2020-01-01", "", "Pick a range of 30 days or less."],
    ["To before From", "2026-12-05", "2026-12-01", "The start date is after the end date."],
  ])("%s: says why, sends nothing, no Retry", async (_n, from, to, msg) => {
    mockGet.mockImplementation(() => reply([]));
    renderWithProviders(<ActivityPage />);
    await screen.findByText(/^No changes in the last 30 days\./);
    mockGet.mockClear();
    await userEvent.type(screen.getByLabelText("From"), from);
    if (to) await userEvent.type(screen.getByLabelText("To"), to);
    expect(await screen.findByRole("alert")).toHaveTextContent(msg);
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
    expect(
      mockGet.mock.calls.filter((c) => c[1].params.to === undefined && !c[1].params.from),
    ).toHaveLength(0);
    mockGet.mockClear();
    await new Promise((r) => setTimeout(r, 20));
    expect(mockGet).not.toHaveBeenCalled();
  });

  it("a coded 400 shows fixed range words, never the server text, with no Retry", async () => {
    mockGet.mockImplementation(() =>
      Promise.reject({
        response: {
          status: 400,
          data: { code: "AUDIT_RANGE_TOO_WIDE", message: "raw server text" },
        },
      }),
    );
    renderWithProviders(<ActivityPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Pick a range of 30 days or less.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("an uncoded 400 says to check the dates, no Retry", async () => {
    mockGet.mockImplementation(() => Promise.reject({ response: { status: 400, data: {} } }));
    renderWithProviders(<ActivityPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Check the From and To dates.");
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("Show more carries the cursor, appends, and is gone at a null cursor", async () => {
    mockGet
      .mockImplementationOnce(() => reply([entry("e1", { label: "Newest" })], "c2"))
      .mockImplementationOnce(() => reply([entry("e2", { label: "Oldest", legacy: true })]));
    renderWithProviders(<ActivityPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Show more" }));
    expect(await screen.findByText("Oldest")).toBeInTheDocument();
    expect(mockGet.mock.calls[1][1].params).toMatchObject({ cursor: "c2" });
    expect(screen.getAllByTestId("audit-history-label").map((n) => n.textContent)).toEqual([
      "Newest",
      "Oldest",
    ]);
    expect(screen.queryByRole("button", { name: "Show more" })).not.toBeInTheDocument();
  });

  it("error then Retry shows the feed; labels only, never the action code; no cost fields the server omitted", async () => {
    mockGet
      .mockImplementationOnce(() => Promise.reject({ response: { status: 500 } }))
      .mockImplementationOnce(() =>
        reply([entry("e1", { before: { status: "A" }, after: { status: "B" } })]),
      );
    renderWithProviders(<ActivityPage />);
    await userEvent.click(await screen.findByRole("button", { name: "Retry" }));
    expect(await screen.findByText("Cost changed")).toBeInTheDocument();
    expect(screen.queryByText(/product\.cost-changed|user\./)).toBeNull();
    expect(screen.queryByText(/cost:|unitCost/i)).toBeNull();
  });
});

/** W-3020: a line names what it is about, each name opening its page. */
describe("Activity line subjects (W-3020)", () => {
  const subjects = [
    { type: "Invoice", id: "i1", name: "INV-1" },
    { type: "Customer", id: "c1", name: "Acme Deli" },
  ];
  const show = async (e: AuditHistoryEntry) => {
    mockGet.mockImplementation(() => reply([e]));
    renderWithProviders(<ActivityPage />);
    await screen.findByText(e.label);
  };

  it("a voided invoice shows its number and customer as links", async () => {
    await show(entry("e1", { action: "invoice.voided", label: "Invoice voided", subjects }));
    expect(screen.getByRole("link", { name: "INV-1" })).toHaveAttribute("href", "/invoices/i1");
    expect(screen.getByRole("link", { name: "Acme Deli" })).toHaveAttribute(
      "href",
      "/customers/c1",
    );
  });

  it("a cost change shows the product; a person and a gone record are plain text", async () => {
    await show(
      entry("e1", {
        subjects: [
          { type: "Product", id: "p1", name: "Cola" },
          { type: "User", id: "u2", name: "sam" },
          { type: "Invoice", id: "", name: "INV-9" },
        ],
      }),
    );
    expect(screen.getByRole("link", { name: "Cola" })).toHaveAttribute("href", "/products/p1");
    expect(screen.getByText("sam").closest("a")).toBeNull();
    expect(screen.getByText("INV-9").closest("a")).toBeNull();
  });

  it("never prints a name the move line already prints", async () => {
    await show(
      entry("e1", {
        action: "invoice.customer-changed",
        label: "Invoice moved to another customer",
        refs: [{ type: "Customer", id: "c1" }],
        customerMove: { fromName: "Old Co", toName: "Acme Deli", paidByName: null, undo: false },
        subjects,
      }),
    );
    expect(screen.getByRole("link", { name: "INV-1" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Acme Deli" })).toBeNull();
  });

  it("never prints the customer a price line already prints", async () => {
    await show(
      entry("e1", {
        action: "product.customer-price-changed",
        label: "Customer price changed",
        before: { price: 4 },
        after: { price: 3 },
        refs: [{ type: "Customer", id: "c1", label: "Acme Deli" }],
        subjects: [{ type: "Product", id: "p1", name: "Cola" }, subjects[1]],
      }),
    );
    expect(screen.getByRole("link", { name: "Cola" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Acme Deli" })).toBeNull();
  });

  it("an answer without the field shows the line as before", async () => {
    await show(entry("e1"));
    expect(screen.queryByRole("link")).toBeNull();
  });

  const alpha = { type: "Customer", id: "c1", name: "New Alpha" };
  const product = { type: "Product", id: "c1", name: "Cola" }; // same id as the customer, on purpose
  const stored = [{ type: "Customer", id: "c1", label: "Old Alpha" }];

  it.each([
    ["customer.price-tier-changed", undefined],
    ["sales-agent.rate-changed", undefined],
    [
      "invoice.customer-changed",
      { fromName: "Old Alpha", toName: null, paidByName: null, undo: false },
    ],
  ])("a %s line hides its customer by id, and only the customer", async (action, customerMove) => {
    await show(
      entry("e1", {
        action,
        label: "Line",
        refs: stored,
        customerMove,
        subjects: [alpha, product],
      }),
    );
    expect(screen.queryByText("New Alpha")).toBeNull();
    expect(screen.getByRole("link", { name: "Cola" })).toBeInTheDocument();
  });

  it("puts the kind before the names and says how many are left out", async () => {
    await show(
      entry("e1", {
        action: "payment.recorded",
        label: "Payment recorded",
        subjects: [
          { type: "Invoice", id: "i1", name: "INV-1" },
          { type: "Invoice", id: "i2", name: "INV-2" },
          { type: "Invoice", id: "i3", name: "INV-3" },
          alpha,
        ],
        moreSubjects: { Invoice: 2 },
      }),
    );
    expect(screen.getByRole("link", { name: "INV-1" }).parentElement).toHaveTextContent(
      "Invoice: INV-1, INV-2, INV-3 and 2 more",
    );
    expect(screen.getByRole("link", { name: "New Alpha" }).parentElement).toHaveTextContent(
      /^Customer: New Alpha$/,
    );
  });

  it.each([
    ["CreditNote", "Credit memo", "/credit-notes/x"],
    ["VendorBill", "Supplier bill", "/vendor-bills/x"],
    ["Supplier", "Supplier", "/suppliers/x"],
    ["Product", "Product", "/products/x"],
    ["User", "Staff", null],
  ])("a %s reads as %s", async (type, kind, href) => {
    await show(entry("e1", { subjects: [{ type, id: "x", name: "Name" }] }));
    expect(screen.getByText("Name").closest("p")).toHaveTextContent(`${kind}: Name`);
    expect(screen.getByText("Name").closest("a")?.getAttribute("href") ?? null).toBe(href);
  });

  it.each([
    ["CreditNote", "Credit memo: CM-1 and 1 more"],
    ["VendorBill", "Supplier bill: CM-1 and 1 more"],
  ])("a %s count stands behind its own kind only", async (type, words) => {
    await show(
      entry("e1", {
        action: "invoice.voided",
        label: "Invoice voided",
        subjects: [subjects[0], { type, id: "x", name: "CM-1" }],
        moreSubjects: { [type]: 1 },
      }),
    );
    expect(screen.getByRole("link", { name: "CM-1" }).parentElement).toHaveTextContent(words);
    expect(screen.getByRole("link", { name: "INV-1" }).parentElement).toHaveTextContent(
      /^Invoice: INV-1$/,
    );
  });

  it("a History card's row never shows subjects", () => {
    renderWithProviders(<HistoryRow entry={entry("e1", { subjects })} own />);
    expect(screen.queryByRole("link")).toBeNull();
  });
});
