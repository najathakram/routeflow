import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import type { CreditUseLine } from "@routeflow/types";
import { CreditUseLines } from "./CreditUseLines";

jest.mock("@/lib/tenant-timezone", () => ({ useTenantTimeZone: () => "America/Chicago" }));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const use = (o: Partial<CreditUseLine> = {}): CreditUseLine => ({
  id: "u1",
  invoiceId: "inv-9",
  invoiceNumber: "INV-9",
  amount: 20,
  status: "LIVE",
  at: "2026-12-03T15:00:00.000Z",
  ...o,
});

describe("W-1473 U1: CreditUseLines", () => {
  afterEach(() => {
    mockDenied = [];
    seedSession(null);
  });

  it("the invoice number links to /invoices/inv-9 for a FINANCE viewer and is plain text for a CUSTOMERS-only operator", () => {
    seedSession("OPERATOR");
    const first = renderWithProviders(<CreditUseLines lines={[use()]} />);
    expect(screen.getByRole("link", { name: "INV-9" }).getAttribute("href")).toBe(
      "/invoices/inv-9",
    );
    first.unmount();
    mockDenied = ["FINANCE", "ORDERS"];
    renderWithProviders(<CreditUseLines lines={[use()]} />);
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.getByText(/Used \$20\.00 on INV-9/)).toBeTruthy();
  });

  it("an undone line is quiet text (never red or struck) and the list says how many earlier uses it left out", () => {
    seedSession("TENANT_ADMIN");
    renderWithProviders(<CreditUseLines lines={[use({ status: "UNDONE" })]} more={2} />);
    const li = screen.getByText(/undone$/).closest("li")!;
    expect(li.className).toContain("text-navy/50");
    expect(li.className).not.toMatch(/danger|line-through/);
    expect(screen.getByText("And 2 earlier uses")).toBeTruthy();
  });

  it("no uses draws nothing", () => {
    seedSession("TENANT_ADMIN");
    renderWithProviders(<CreditUseLines lines={undefined} />);
    expect(screen.queryByRole("list", { name: "Uses" })).toBeNull();
  });
});
