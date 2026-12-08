import * as React from "react";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { ArDeliveredLine, ArRankCards } from "./ar-rank-cards";

/**
 * W-1492 PR-2. The web shows the server's ranked figures as given: no sum, no re-bucket, no re-sort.
 * jsdom has no layout, so the phone widths (1440 / 768 / 390) are pinned at the class level.
 */
const owers = [
  {
    customerId: "c-1",
    customerName: "Acme Foods",
    owed: 900.5,
    overdue: 400,
    deliveredNotInvoiced: 25,
  },
  {
    customerId: "c-2",
    customerName: "Acme Bakery",
    owed: 120,
    overdue: 0,
    deliveredNotInvoiced: 0,
  },
];
const oldest = [
  {
    invoiceId: "i-9",
    invoiceNumber: "INV-0009",
    customerId: "c-1",
    customerName: "Acme Foods",
    balance: 300,
    dueDate: "2026-08-01T00:00:00.000Z",
    daysPastDue: 120,
  },
];

describe("ArDeliveredLine", () => {
  it("shows the server figure on its own line, labelled as not in the total", () => {
    renderWithProviders(<ArDeliveredLine amount={1234.5} />);
    expect(screen.getByText(/delivered, not yet invoiced/i)).toBeTruthy();
    expect(screen.getByText("$1,234.50")).toBeTruthy();
    expect(screen.getByText(/not in the total/i)).toBeTruthy();
  });
  it("renders nothing when nothing is delivered and uninvoiced", () => {
    const { container } = renderWithProviders(<ArDeliveredLine amount={0} />);
    expect(container.textContent).toBe("");
  });
});

describe("ArRankCards", () => {
  it("lists customers in the server order, each linking to the customer page", () => {
    renderWithProviders(<ArRankCards topOwers={owers} oldestOverdue={oldest} />);
    const card = screen
      .getByRole("heading", { name: /largest balances/i })
      .closest(".rounded-card") as HTMLElement;
    const links = within(card).getAllByRole("link");
    expect(links.map((l) => l.textContent)).toEqual([
      expect.stringContaining("Acme Foods"),
      expect.stringContaining("Acme Bakery"),
    ]);
    expect(links[0].getAttribute("href")).toBe("/customers/c-1");
    expect(within(card).getByText("$900.50")).toBeTruthy();
    expect(within(card).getByText(/\$400\.00 overdue/)).toBeTruthy();
    expect(within(card).getByText(/\$25\.00 delivered/)).toBeTruthy();
  });
  it("lists the oldest overdue invoices linking to the invoice page", () => {
    renderWithProviders(<ArRankCards topOwers={owers} oldestOverdue={oldest} />);
    const card = screen
      .getByRole("heading", { name: /oldest overdue/i })
      .closest(".rounded-card") as HTMLElement;
    const link = within(card).getByRole("link", { name: /INV-0009/ });
    expect(link.getAttribute("href")).toBe("/invoices/i-9");
    expect(within(card).getByText(/120 days late/)).toBeTruthy();
    expect(within(card).getByText("$300.00")).toBeTruthy();
    expect(
      within(card)
        .getByRole("link", { name: /Acme Foods/ })
        .getAttribute("href"),
    ).toBe("/customers/c-1");
  });
  it("a failed load shows an error with Retry and none of the good-news lines", () => {
    const retry = jest.fn();
    renderWithProviders(<ArRankCards topOwers={[]} oldestOverdue={[]} failed onRetry={retry} />);
    expect(screen.getByRole("alert").textContent).toMatch(/couldn't load receivables/i);
    expect(screen.queryByText(/no customer owes money/i)).toBeNull();
    expect(screen.queryByText(/no overdue invoices/i)).toBeNull();
    screen.getByRole("button", { name: "Try again" }).click();
    expect(retry).toHaveBeenCalledTimes(1);
  });
  it("copy: singular day, delivered says not yet invoiced, Top 5, id when the name is missing", () => {
    renderWithProviders(
      <ArRankCards
        topOwers={[{ ...owers[0], customerName: "", deliveredNotInvoiced: 25 }]}
        oldestOverdue={[{ ...oldest[0], daysPastDue: 1 }]}
      />,
    );
    expect(screen.getByText("1 day late")).toBeTruthy();
    expect(screen.getByText(/[$]25[.]00 delivered, not yet invoiced/)).toBeTruthy();
    expect(
      screen.getAllByRole("heading", { name: /top 5 largest|5 oldest overdue invoices/i }),
    ).toBeTruthy();
    expect(screen.getAllByText("Customer c-1").length).toBeGreaterThan(0);
  });
  it("says so plainly when there is nothing to rank", () => {
    renderWithProviders(<ArRankCards topOwers={[]} oldestOverdue={[]} />);
    expect(screen.getByText(/no customer owes money/i)).toBeTruthy();
    expect(screen.getByText(/no overdue invoices/i)).toBeTruthy();
  });
  it("stacks to one column on a phone and two from lg, rows that wrap and truncate", () => {
    renderWithProviders(<ArRankCards topOwers={owers} oldestOverdue={oldest} />);
    const grid = screen
      .getByRole("heading", { name: /largest balances/i })
      .closest(".rounded-card")!.parentElement as HTMLElement;
    expect(grid.classList.contains("grid-cols-1")).toBe(true);
    expect(grid.classList.contains("lg:grid-cols-2")).toBe(true);
    const row = screen.getByRole("link", { name: /Acme Foods\b.*\$900/ });
    expect(row.className).toMatch(/min-w-0|flex-wrap/);
  });
});
