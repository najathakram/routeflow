import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { removeBlockedLines, useInvoiceLicenseGuard } from "./InvoiceLicenseGuard";

/**
 * C-1 PR 1b (W1-W4): the New invoice page's license guard. A 409 REGULATED_AUTH_REQUIRED from a create (plain, first
 * server-draft save, or bill-an-order) opens the shared License modal with its exits, instead of a toast or a generic
 * error, and the blocked action is retried once the license is on file.
 */
jest.mock("@/lib/tenant-timezone", () => ({ useTenantToday: () => "2026-12-02" }));
const overrideMutate = jest.fn().mockResolvedValue({});
jest.mock("@/lib/api/authorizations", () => ({
  ...jest.requireActual("@/lib/api/authorizations"),
  useCreateAuthorization: () => ({
    mutateAsync: jest.fn().mockResolvedValue({}),
    isPending: false,
  }),
  useCreateAuthorizationOverride: () => ({ mutateAsync: overrideMutate, isPending: false }),
}));

const refusal = (names: string[] = ["cat-1"]) => ({
  response: {
    status: 409,
    data: {
      code: "REGULATED_AUTH_REQUIRED",
      blockedCategories: names.map((id) => ({
        trackedCategoryId: id,
        categoryName: id === "cat-1" ? "Tobacco" : "Vapes",
        reason: "NO_AUTH",
      })),
    },
  },
});

function Harness(props: {
  err: unknown;
  orderId?: string;
  retry: () => void;
  onRemoveLines?: (ids: string[]) => void;
  customerId?: string;
}) {
  const guard = useInvoiceLicenseGuard(
    { id: props.customerId ?? "cust-1", businessName: "Acme Co" },
    props.onRemoveLines,
  );
  return (
    <>
      <button onClick={() => guard.handle(props.err, props.retry, props.orderId)}>fire</button>
      {guard.dialog}
    </>
  );
}

describe("InvoiceLicenseGuard (C-1 PR 1b)", () => {
  beforeEach(() => overrideMutate.mockClear());

  it("W1: a plain create refused with REGULATED_AUTH_REQUIRED opens the License modal, and the license retries once", async () => {
    const retry = jest.fn();
    renderWithProviders(<Harness err={refusal()} retry={retry} onRemoveLines={jest.fn()} />);
    await userEvent.click(screen.getByText("fire"));
    expect(screen.getByText("License needed")).toBeInTheDocument();
    // three exits
    expect(screen.getByRole("button", { name: /Add the license/ })).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Sell and take responsibility/ }),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Remove Tobacco items/ })).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Add the license/ }));
    await userEvent.type(screen.getByLabelText("License number"), "TOB-1");
    await userEvent.type(screen.getByLabelText("Expiry date"), "2027-12-31");
    await userEvent.click(screen.getByRole("button", { name: /Verify/ }));
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
    expect(screen.queryByText("License needed")).not.toBeInTheDocument();
  });

  it("is not handled for any other error, or a refusal with no categories", () => {
    const retry = jest.fn();
    let handled: boolean | undefined;
    function Probe({ err }: { err: unknown }) {
      const guard = useInvoiceLicenseGuard({ id: "cust-1" });
      handled = guard.handle(err, retry);
      return null;
    }
    renderWithProviders(<Probe err={{ response: { status: 500, data: {} } }} />);
    expect(handled).toBe(false);
    renderWithProviders(<Probe err={refusal([])} />);
    expect(handled).toBe(false);
    renderWithProviders(<Probe err={new Error("boom")} />);
    expect(handled).toBe(false);
  });

  it("W2: a bill-an-order refusal opens the modal and its override carries the ORDER scope", async () => {
    const retry = jest.fn();
    renderWithProviders(<Harness err={refusal()} orderId="ord-9" retry={retry} />);
    await userEvent.click(screen.getByText("fire"));
    // the order branch has no lines to remove here
    expect(screen.queryByRole("button", { name: /Remove Tobacco items/ })).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: /Sell and take responsibility/ }));
    await userEvent.type(screen.getByLabelText(/Type your business name to confirm/), "Acme Co");
    await userEvent.click(screen.getByRole("button", { name: "Confirm and save" }));
    await waitFor(() => expect(overrideMutate).toHaveBeenCalled());
    expect(overrideMutate.mock.calls[0][0].scope).toBe("ORDER:ord-9");
    await waitFor(() => expect(retry).toHaveBeenCalledTimes(1));
  });

  it("W3: Remove items hands the blocked category ids to the page, which keeps the rest", async () => {
    const onRemoveLines = jest.fn();
    renderWithProviders(
      <Harness err={refusal(["cat-1", "cat-2"])} retry={jest.fn()} onRemoveLines={onRemoveLines} />,
    );
    await userEvent.click(screen.getByText("fire"));
    await userEvent.click(screen.getByRole("button", { name: /Remove Tobacco, Vapes items/ }));
    expect(onRemoveLines).toHaveBeenCalledWith(["cat-1", "cat-2"]);

    const items = [
      { key: "a", productId: "p-tobacco", description: "Cigs" },
      { key: "b", productId: "p-soda", description: "Soda" },
      { key: "c", productId: undefined, description: "Typed line" },
      { key: "d", productId: "p-vape", description: "Vape" },
    ];
    const cat: Record<string, string | null> = {
      "p-tobacco": "cat-1",
      "p-soda": null,
      "p-vape": "cat-2",
    };
    expect(
      removeBlockedLines(items, ["cat-1", "cat-2"], (pid) => cat[pid]).map((i) => i.key),
    ).toEqual(["b", "c"]);
  });

  it("W4: the first server-draft save is handled too, and the typed lines are kept", () => {
    // the draft save (page.tsx upsertDraft) rejects into the same handle(); a typed line has no product so it is
    // never removed, and an unknown product id (not picked in this session) is kept rather than guessed at
    const items = [
      { key: "t", productId: undefined, description: "Typed" },
      { key: "u", productId: "p-restored", description: "Restored" },
    ];
    expect(removeBlockedLines(items, ["cat-1"], () => undefined)).toEqual(items);
  });
});
