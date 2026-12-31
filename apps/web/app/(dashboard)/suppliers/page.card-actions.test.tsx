import * as React from "react";
import { screen, within, renderWithProviders, fireEvent, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { queryClientWithGlobalErrorToast, refusal } from "@/test-utils/global-error-toast";
import SuppliersPage from "./page";

/** OB-3 (F140, F150): card actions act in place; bulk delete asks first. */

const push = jest.fn();
const deactivate = jest.fn().mockResolvedValue({});
const del = jest.fn().mockResolvedValue({});
let mockRealDelete = false;
jest.mock("@/lib/hooks/useBusinessColumns", () => ({
  useBusinessColumns: () => ({ show: () => true, loading: false, picker: null }),
}));
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push, replace: jest.fn() }),
  usePathname: () => "/suppliers",
  useSearchParams: () => new URLSearchParams(),
}));

const rows = [
  { id: "s1", name: "Acme Foods", isActive: true, outstandingBalance: 0 },
  { id: "s2", name: "Bolt Supply", isActive: true, outstandingBalance: 0 },
];
const data = { data: rows, meta: { total: 2 } };
jest.mock("@/lib/api/suppliers", () => ({
  useSuppliers: () => ({ data, isLoading: false, isError: false }),
  useCreateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useUpdateSupplier: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useDeactivateSupplier: () => ({ mutateAsync: deactivate, isPending: false }),
  // The message-count test below runs the real hook.
  useDeleteSupplier: () =>
    mockRealDelete
      ? jest.requireActual("@/lib/api/suppliers").useDeleteSupplier()
      : { mutateAsync: del, isPending: false },
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockRealDelete = false;
});

describe("OB-3 supplier actions", () => {
  it("grid view: Deactivate (and its confirm) never opens the supplier", async () => {
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByTitle("Grid view"));
    fireEvent.click(screen.getAllByRole("button", { name: "Deactivate" })[0]);
    fireEvent.click(screen.getByRole("button", { name: "Yes" }));
    expect(push).not.toHaveBeenCalled();
    await waitFor(() => expect(deactivate).toHaveBeenCalledWith("s1"));
  });

  it("bulk Delete 2 asks first; nothing is deleted until confirmed", async () => {
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
    expect(del).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
  });

  it("grid view: the header Edit pencil edits in place; the card body still opens the supplier", () => {
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByTitle("Grid view"));
    fireEvent.click(screen.getAllByTitle("Edit supplier")[0]);
    expect(push).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText("Bolt Supply"));
    expect(push).toHaveBeenCalledWith("/suppliers/s2");
  });

  it("bulk delete with one failure: honest toast count, only the failed id stays selected", async () => {
    del.mockImplementation((id: string) =>
      id === "s2" ? Promise.reject(new Error("has bills")) : Promise.resolve({}),
    );
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
    await waitFor(() => expect(del).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Deleted 1 of 2/)).toBeInTheDocument();
    expect(screen.getByText(/1 couldn.t be deleted: Bolt Supply/)).toBeInTheDocument();
    // only the failed supplier stays selected
    expect(screen.getByText("1 supplier selected")).toBeInTheDocument();
  });

  it("with the app's real error handler 50 refusals show one message (W-2984)", async () => {
    mockRealDelete = true;
    const remove = jest
      .spyOn(apiClient, "delete")
      .mockRejectedValue(refusal(400, { message: "has bills" }));
    const appToast = jest.fn();
    data.data = Array.from({ length: 50 }, (_, i) => ({
      ...rows[0],
      id: `m${i}`,
      name: ["Ann", "Ben", "Cy"][i] ?? `Shop ${i + 1}`,
    }));
    try {
      renderWithProviders(<SuppliersPage />, {
        queryClient: queryClientWithGlobalErrorToast(appToast),
      });
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText("Select all"));
      fireEvent.click(screen.getByRole("button", { name: "Delete 50" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
      expect(
        await screen.findByText(
          "50 couldn't be deleted: Ann, Ben, Cy and 47 more. Nothing was deleted.",
        ),
      ).toBeInTheDocument();
      expect(remove).toHaveBeenCalledTimes(50);
      expect(appToast).not.toHaveBeenCalled();
    } finally {
      data.data = rows;
      remove.mockRestore();
    }
  });

  it.each([
    [
      "a lost connection",
      new Error("Network Error"),
      "Failed to delete supplier. Refresh to check.",
    ],
    ["a 5xx", refusal(500, { message: "Server error." }), "Server error. Refresh to check."],
    ["a plain refusal", refusal(400, { message: "has bills" }), "has bills"],
  ])("single delete after %s (W-2984)", async (_case, error, message) => {
    del.mockRejectedValueOnce(error);
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByTitle("Grid view"));
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]); // ask
    fireEvent.click(screen.getAllByRole("button", { name: "Delete" })[0]); // confirm
    expect(await screen.findByText(message)).toBeInTheDocument();
  });

  it.each([
    ["a lost connection", new Error("Network Error")],
    ["a 5xx", refusal(502, {})],
  ])("bulk delete with one %s says to refresh (W-2984)", async (_case, error) => {
    del.mockImplementation((id: string) =>
      id === "s2" ? Promise.reject(error) : Promise.resolve({}),
    );
    renderWithProviders(<SuppliersPage />);
    fireEvent.click(screen.getByRole("button", { name: "Select" }));
    fireEvent.click(screen.getByLabelText("Select all"));
    fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
    expect(
      await screen.findByText("1 couldn't be deleted: Bolt Supply. Refresh to check."),
    ).toBeInTheDocument();
  });

  it("bulk delete with many failures: names three, counts the rest, and keeps them all selected (W-2984)", async () => {
    del.mockRejectedValue(new Error("has bills"));
    data.data = Array.from({ length: 50 }, (_, i) => ({
      ...rows[0],
      id: `m${i}`,
      name: ["Ann", "Ben", "Cy"][i] ?? `Shop ${i + 1}`,
    }));
    try {
      renderWithProviders(<SuppliersPage />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText("Select all"));
      fireEvent.click(screen.getByRole("button", { name: "Delete 50" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
      expect(
        await screen.findByText(
          "50 couldn't be deleted: Ann, Ben, Cy and 47 more. Refresh to check.",
        ),
      ).toBeInTheDocument();
      expect(screen.getByText("50 suppliers selected")).toBeInTheDocument();
    } finally {
      data.data = rows;
    }
  });

  it.each([
    [1, "2 couldn't be deleted: Shop 2 and 1 more. Refresh to check."],
    [2, "2 couldn't be deleted. Refresh to check."],
  ])("%i failed supplier(s) no longer listed: no id is shown (W-2984)", async (gone, message) => {
    del.mockRejectedValue(new Error("has bills"));
    const two = [1, 2].map((i) => ({ ...rows[0], id: `m${i}`, name: `Shop ${i}` }));
    data.data = two;
    try {
      renderWithProviders(<SuppliersPage />);
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText("Select all"));
      data.data = two.slice(gone);
      fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
      expect(await screen.findByText(message)).toBeInTheDocument();
    } finally {
      data.data = rows;
    }
  });

  it.each([
    ["every one a 404", [404, 404], ["2 suppliers are no longer in your list"], 0],
    ["one deleted and one 404", [200, 404], ["Deleted 1 of 2", "1 is no longer in your list."], 0],
    [
      "one 404 and one refused",
      [404, 409],
      ["Deleted 0 of 2", "1 couldn't be deleted: Bolt Supply. 1 is no longer in your list."],
      1,
    ],
    [
      "one 404 and one 5xx",
      [404, 500],
      [
        "Deleted 0 of 2",
        "1 couldn't be deleted: Bolt Supply. Refresh to check. 1 is no longer in your list.",
      ],
      1,
    ],
  ])("bulk delete, %s: a 404 is its own count (W-2984)", async (_case, statuses, texts, ticked) => {
    mockRealDelete = true;
    const remove = jest.spyOn(apiClient, "delete").mockImplementation((url: string) => {
      const status = statuses[url.endsWith("s1") ? 0 : 1];
      return status === 200 ? Promise.resolve({ data: {} }) : Promise.reject(refusal(status, {}));
    });
    const client = queryClientWithGlobalErrorToast(jest.fn());
    const reread = jest.spyOn(client, "invalidateQueries");
    try {
      renderWithProviders(<SuppliersPage />, { queryClient: client });
      fireEvent.click(screen.getByRole("button", { name: "Select" }));
      fireEvent.click(screen.getByLabelText("Select all"));
      fireEvent.click(screen.getByRole("button", { name: "Delete 2" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("button", { name: /^delete/i }));
      for (const text of texts) expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByText(/suppliers? deleted|Nothing was deleted/)).not.toBeInTheDocument();
      expect(reread).toHaveBeenCalled();
      expect(screen.queryAllByText(/suppliers? selected/)).toHaveLength(ticked);
      if (ticked) expect(screen.getByText("1 supplier selected")).toBeInTheDocument();
    } finally {
      remove.mockRestore();
    }
  });
});
