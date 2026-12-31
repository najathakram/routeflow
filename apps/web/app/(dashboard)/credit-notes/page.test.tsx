import * as React from "react";
import { fireEvent, renderWithProviders, screen } from "@/test-utils/render";
import { ReadOnlyGateProvider } from "@/lib/read-only-gate";
import { apiClient } from "@/lib/api-client";
import CreditNotesPage from "./page";

/** B1660 PR-3b test 11: "New credit memo" on the list opens the new form, not the old amount-only modal. */
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlSearch", () => ({
  useUrlSearch: () => ["", jest.fn(), ""],
}));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: jest.fn(),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNotes: () => ({ data: { data: [], meta: { total: 0, totalPages: 1 } } }),
  useCreditNoteSummary: () => ({ data: undefined }),
}));
let mockDenied: string[] = [];
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => mockDenied }));
jest.mock("./_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => {
    const denied = jest.requireMock("@/lib/api/my-permissions").useDeniedGroups() as string[];
    const finance = !denied.includes("FINANCE");
    return { products: finance && !denied.includes("ORDERS"), amount: finance };
  },
  CreditMemoForm: ({ open }: { open: boolean }) =>
    open ? <div data-testid="credit-memo-form">New credit memo form</div> : null,
}));

beforeEach(() => {
  mockDenied = [];
});

describe("credit notes list: New credit memo", () => {
  it("opens the credit memo form", () => {
    renderWithProviders(<CreditNotesPage />);
    expect(screen.queryByTestId("credit-memo-form")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "New credit memo" })[0]);
    expect(screen.getByTestId("credit-memo-form")).toBeTruthy();
    expect(screen.queryByText("New credit note")).toBeNull();
  });

  it("has no button at all when Finance is denied", () => {
    mockDenied = ["FINANCE"];
    renderWithProviders(<CreditNotesPage />);
    expect(screen.queryByRole("button", { name: /new credit/i })).toBeNull();
  });
});

describe("credit notes list: New credit memo in a read-only workspace (R-1578 NIT 3)", () => {
  it("is disabled, as on the customer header", () => {
    renderWithProviders(
      <ReadOnlyGateProvider view={{ status: "READ_ONLY" } as never}>
        <CreditNotesPage />
      </ReadOnlyGateProvider>,
    );
    const buttons = screen.getAllByRole("button", {
      name: "New credit memo",
    }) as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(0);
    expect(buttons.every((b) => b.disabled)).toBe(true);
  });
});

describe("credit notes list: the kit switch (W-1993 c2)", () => {
  it("with the registry row off shows today's list and never asks for GET /settings", () => {
    const get = jest.spyOn(apiClient, "get");
    renderWithProviders(<CreditNotesPage />);
    expect(screen.getAllByRole("button", { name: "New credit memo" }).length).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Views" })).toBeNull();
    expect(get).not.toHaveBeenCalled();
    get.mockRestore();
  });
});
