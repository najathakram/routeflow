import * as React from "react";
import { fireEvent, screen } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import SalesAgentDetailPage from "./page";

/**
 * W-1502 PR1: the Contact card holds an inline edit (name, email, phone, notes). Like every record-kit screen it asks
 * "Discard your changes?" before a link, Back or a tab close takes the person away. The hook is mocked at the module
 * boundary (its own behaviour is pinned in record-leave-guard.test.tsx); what is pinned here is the wiring.
 */
const leaveArgs: Array<{ what: string; ready: boolean; value: unknown }> = [];
jest.mock("@/components/record-kit/record-leave-guard", () => ({
  useRecordLeaveGuard: (a: { what: string; ready: boolean; value: unknown }) => {
    leaveArgs.push(a);
    return {
      dirty: false,
      dialog: <div data-testid="leave-dialog" />,
      leaveWithoutAsking: jest.fn(),
    };
  },
}));

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "ag1" }),
  useRouter: () => ({ push: jest.fn() }),
}));
jest.mock("next/link", () => ({
  __esModule: true,
  default: ({ href, children }: any) => <a href={href}>{children}</a>,
}));
jest.mock("@/lib/page-title-context", () => ({ usePageTitle: () => ({ setTitle: jest.fn() }) }));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  useTenantAddons: () => ({ data: { addons: ["sales_agents"] }, isLoading: false }),
}));
jest.mock("@/lib/api/customers", () => ({ useCustomers: () => ({ data: { data: [] } }) }));
jest.mock("../_components/AssignCustomersModal", () => ({ AssignCustomersModal: () => null }));

const idle = { mutate: jest.fn(), isPending: false };
jest.mock("@/lib/api/sales-agents", () => ({
  ...jest.requireActual("@/lib/api/sales-agents"),
  useSalesAgent: () => ({
    isLoading: false,
    data: {
      id: "ag1",
      name: "Acme Agent",
      email: "agent@acme.test",
      phone: "555-0100",
      notes: "",
      status: "ACTIVE",
      rates: [],
      customerRates: [],
      assignments: [],
      accrualTotals: { accrued: "0", payable: "0", claimed: "0" },
    },
  }),
  useAgentAccruals: () => ({ data: { data: [], total: 0 }, isLoading: false }),
  useUpdateSalesAgent: () => idle,
  useUpdateSalesAgentStatus: () => idle,
  useDeleteSalesAgent: () => idle,
  useAddAgentRate: () => idle,
  useRemoveAgentRate: () => idle,
  useAddCustomerRate: () => idle,
  useCloseAssignment: () => idle,
  useRecomputeAgent: () => idle,
}));

const last = () => leaveArgs[leaveArgs.length - 1];
beforeEach(() => {
  leaveArgs.length = 0;
});

describe("sales agent Contact card leave guard", () => {
  it("is wired to the record-kit guard: clean on open, dirty once a field changes", () => {
    renderWithProviders(<SalesAgentDetailPage />);
    expect(screen.getByTestId("leave-dialog")).toBeTruthy();
    expect(last().what).toBe("sales agent");
    expect(last().ready).toBe(true);
    const clean = JSON.stringify(last().value);

    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "555-0199" } });
    expect(JSON.stringify(last().value)).not.toBe(clean);
    expect(JSON.stringify(last().value)).toContain("555-0199");

    // typing back to the saved value makes the card clean again
    fireEvent.change(screen.getByLabelText("Phone"), { target: { value: "555-0100" } });
    expect(JSON.stringify(last().value)).toBe(clean);
  });
});
