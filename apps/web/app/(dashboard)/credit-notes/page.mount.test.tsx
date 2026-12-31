import * as React from "react";
import { render, screen } from "@testing-library/react";
import CreditNotesPage from "./page";

// W-1993 c2: the page shows the kit list when the switch says so, loading rows while it reads.

let mockSwitch = { enabled: false, loading: false };
jest.mock("@/components/list-kit/switch", () => ({ useListKitEnabled: () => mockSwitch }));
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));
jest.mock("./_components/CreditNotesKitList", () => ({
  __esModule: true,
  default: () => <div data-testid="kit-list" />,
  CREDIT_NOTE_KIT_COLUMNS: [],
}));
jest.mock("./_components/CreditMemoForm", () => ({
  useCreditMemoModes: () => ({ products: false, amount: false }),
  CreditMemoForm: () => null,
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/hooks/useUrlSearch", () => ({ useUrlSearch: () => ["", jest.fn(), ""] }));
jest.mock("@/lib/hooks/useUrlPage", () => ({
  useUrlPage: () => [1, jest.fn()],
  useClampPage: jest.fn(),
}));
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNotes: () => ({ data: { data: [], meta: { total: 0, totalPages: 1 } } }),
  useCreditNoteSummary: () => ({ data: undefined }),
}));
jest.mock("@/lib/api/my-permissions", () => ({ useDeniedGroups: () => [] }));

describe("credit notes page switch", () => {
  it("shows the kit list when enabled", () => {
    mockSwitch = { enabled: true, loading: false };
    render(<CreditNotesPage />);
    expect(screen.getByTestId("kit-list")).toBeInTheDocument();
  });

  it("shows loading rows, neither list, while the switch is read", () => {
    mockSwitch = { enabled: false, loading: true };
    render(<CreditNotesPage />);
    expect(screen.getByTestId("credit-notes-loading")).toBeInTheDocument();
    expect(screen.queryByTestId("kit-list")).toBeNull();
    expect(screen.queryByText("Credit memos")).toBeNull();
  });

  it("shows today's list when not enabled", () => {
    mockSwitch = { enabled: false, loading: false };
    render(<CreditNotesPage />);
    expect(screen.queryByTestId("kit-list")).toBeNull();
    expect(screen.getByText("Credit memos")).toBeInTheDocument();
  });
});
