import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import type { QueryClient } from "@tanstack/react-query";
import { apiClient } from "@/lib/api-client";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import CustomersPage from "./page";

/**
 * W-2984: customers with issued invoices block a bulk delete. The server lists each one by id; the message names at most
 * three and counts the rest. Nothing was deleted, so everything stays selected.
 */
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/customers",
  useSearchParams: () => new URLSearchParams(),
}));

const id = (i: number) => `cust-${String(i).padStart(4, "0")}`;
const user = { id: "u", email: "a@b.c", username: "x", status: "ACTIVE" };
const mockRows = Array.from({ length: 51 }, (_, i) => ({
  id: id(i),
  businessName: ["Ann", "Ben", "Cy", "Dee"][i] ?? `Shop ${i + 1}`,
  contactName: "Pat",
  isWalkIn: null,
  user,
  addresses: [],
}));
const mockData = { data: mockRows, meta: { total: 51, page: 1, limit: 100, totalPages: 1 } };
const mockBatchDelete = jest.fn();
let mockRealBatch = false;

jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: mockData, isLoading: false, isError: false, refetch: jest.fn() }),
  useCustomerTags: () => ({ data: [], isLoading: false, isError: false }),
  useUpdateCustomerStatus: () => ({ mutate: jest.fn(), isPending: false }),
  useDeleteCustomer: () => ({ mutate: jest.fn(), isPending: false }),
  // The message-count test below runs the real hook.
  useBatchDeleteCustomers: () =>
    mockRealBatch
      ? jest.requireActual("@/lib/api/customers").useBatchDeleteCustomers()
      : { mutateAsync: mockBatchDelete, isPending: false },
  useExportCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useMergeCustomers: () => ({ mutate: jest.fn(), isPending: false }),
  useRestoreCustomer: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/portal-approvals", () => ({
  ...jest.requireActual("@/lib/api/portal-approvals"),
  usePendingPortalApprovals: () => ({ data: [], isLoading: false, isError: false }),
  useApprovePortalRequest: () => ({ mutate: jest.fn(), isPending: false }),
}));
jest.mock("@/lib/api/routes", () => ({
  ...jest.requireActual("@/lib/api/routes"),
  useCustomerRouteAssignments: () => ({ data: [], isLoading: false, isError: false }),
}));

const HEAD =
  "Bulk delete blocked — the following customers have issued, paid or written-off invoices that cannot be destroyed: ";
/** The API's text (customer-delete-preflight.ts `blockedError`) for the first `n` customers. */
const serverText = (n: number) =>
  `${HEAD}${mockRows
    .slice(0, n)
    .map((c) => `${c.id}: 2 invoice(s)`)
    .join("; ")}.`;
const refuse = (message: string) =>
  mockBatchDelete.mockRejectedValue({ response: { status: 409, data: { message } } });

/** Select everyone, press Delete, confirm. */
async function deleteAll(beforeDelete?: () => void, queryClient?: QueryClient) {
  renderWithProviders(<CustomersPage />, { queryClient });
  fireEvent.click(screen.getByRole("button", { name: /^select$/i }));
  fireEvent.click(within(screen.getByRole("table")).getAllByRole("checkbox")[0]);
  beforeDelete?.();
  fireEvent.click(screen.getByRole("button", { name: "Delete 51" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
  if (!mockRealBatch)
    await waitFor(() => expect(mockBatchDelete).toHaveBeenCalledWith(mockRows.map((c) => c.id)));
}

describe("CustomersPage: bulk delete blocked by invoices (W-2984)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockData.data = mockRows;
    mockRealBatch = false;
  });

  it("with the app's real error handler a refused bulk delete shows one message", async () => {
    mockRealBatch = true;
    const post = jest
      .spyOn(apiClient, "post")
      .mockRejectedValue(refusal(409, { message: serverText(50) }));
    const appToast = jest.fn();
    await deleteAll(undefined, queryClientWithGlobalErrorToast(appToast));
    expect(
      await screen.findByText(`${HEAD}Ann, Ben, Cy and 47 more. Nothing was deleted.`),
    ).toBeInTheDocument();
    expect(appToast).not.toHaveBeenCalled();
    post.mockRestore();
  });

  it.each([
    [3, 1, "Ben, Cy and 1 more."],
    [5, 1, "Ben, Cy, Dee and 2 more."],
    [2, 2, "2 customers not shown in this list."],
    [1, 1, "1 customer not shown in this list."],
  ])("%i blocked, the first %i no longer listed: no id is shown", async (n, gone, ending) => {
    refuse(serverText(n));
    await deleteAll(() => {
      mockData.data = mockRows.slice(gone);
    });
    expect(await screen.findByText(`${HEAD}${ending} Nothing was deleted.`)).toBeInTheDocument();
  });

  it.each([
    [1, "Ann."],
    [2, "Ann and Ben."],
    [3, "Ann, Ben and Cy."],
    [4, "Ann, Ben, Cy and Dee."],
    [50, "Ann, Ben, Cy and 47 more."],
  ])("%i blocked: the message ends in %j and everyone stays selected", async (n, names) => {
    refuse(serverText(n));
    await deleteAll();
    expect(await screen.findByText(`${HEAD}${names} Nothing was deleted.`)).toBeInTheDocument();
    expect(screen.getByText("Failed to delete customers")).toBeInTheDocument();
    expect(screen.getByText("51 customers selected")).toBeInTheDocument();
  });

  it("a refusal that lists no customer is shown as it came", async () => {
    refuse("Try later.");
    await deleteAll();
    expect(await screen.findByText("Try later.")).toBeInTheDocument();
  });

  it.each(["Customer not found", "Customer not found."])(
    "none deleted, reason %j: one full stop before Nothing was deleted",
    async (reason) => {
      mockBatchDelete.mockResolvedValue({ deleted: 0, failed: [{ id: id(1), reason }] });
      await deleteAll();
      expect(
        await screen.findByText("Customer not found. Nothing was deleted."),
      ).toBeInTheDocument();
    },
  );

  it("some deleted, some not: the ones that were not deleted stay selected", async () => {
    mockBatchDelete.mockResolvedValue({
      deleted: 49,
      failed: [
        { id: id(1), reason: "Reason one" },
        { id: id(2), reason: "Reason two" },
      ],
    });
    await deleteAll();
    expect(await screen.findByText("Deleted 49, 2 failed")).toBeInTheDocument();
    expect(screen.getByText("Reason one; Reason two")).toBeInTheDocument();
    expect(screen.getByText("2 customers selected")).toBeInTheDocument();
  });
});
