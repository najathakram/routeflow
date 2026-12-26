import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { Modal, useToast } from "@routeflow/ui/web";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/** W-2858 fix round 1: the customer payment form is the house dialog; what is left over is said under the amount. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));
const mockPost = jest.fn();
let mockBalance = 69;
const mockOpen = () => [
  {
    id: "b",
    invoiceNumber: "INV-B",
    status: "SENT",
    issueDate: "2026-09-01T00:00:00.000Z",
    createdAt: "2026-09-01T00:00:00.000Z",
    balanceDue: mockBalance,
  },
];
const mockPreview = jest.fn(previewRoute(mockOpen));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
  },
}));

const amountBox = () => screen.getAllByPlaceholderText("0.00")[0] as HTMLInputElement;
const start = {
  amount: "100",
  method: "CASH" as const,
  paidAt: "2026-10-05",
  settledAt: "",
  reference: "",
  notes: "",
};

let raise: ReturnType<typeof useToast>["toast"];
function Opener({ inside, from = start }: { inside?: boolean; from?: typeof start }) {
  const [open, setOpen] = React.useState(false);
  raise = useToast().toast;
  const body = (
    <>
      <button onClick={() => setOpen(true)}>Open it</button>
      {open ? (
        <>
          <CustomerRecordPaymentModal
            customerId="c1"
            focusInvoiceId="b"
            invoiceIds={["b"]}
            start={from}
            onClose={() => setOpen(false)}
          />
        </>
      ) : null}
    </>
  );
  return inside ? (
    <Modal open onClose={outerClosed} title="Outer window">
      {body}
    </Modal>
  ) : (
    body
  );
}
const outerClosed = jest.fn();
const openIt = async (props: Parameters<typeof Opener>[0] = {}) => {
  const user = userEvent.setup();
  renderWithProviders(<Opener {...props} />);
  await user.click(screen.getByRole("button", { name: "Open it" }));
  return user;
};
const dialog = () => screen.getByRole("dialog", { name: /^Record payment/ });
const gone = () => expect(screen.queryByRole("dialog", { name: /^Record payment/ })).toBeNull();

describe("CustomerRecordPaymentModal is the house dialog", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    clearPaymentKeyRegistry();
    mockBalance = 69;
  });

  it("starts in Amount Received, keeps Tab inside and gives focus back on Escape", async () => {
    const user = await openIt();
    expect(amountBox()).toHaveFocus();
    for (let i = 0; i < 25; i++) {
      await user.tab();
      expect(dialog()).toContainElement(document.activeElement as HTMLElement);
    }
    await user.keyboard("{Escape}");
    gone();
    await waitFor(() => expect(screen.getByRole("button", { name: "Open it" })).toHaveFocus());
  });

  it("a press outside keeps what was typed", async () => {
    await openIt();
    fireEvent.change(amountBox(), { target: { value: "42" } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0)); // Radix arms its outside listener on the next tick
    });
    fireEvent.pointerDown(document.querySelector("[data-modal-overlay]")!);
    fireEvent.click(document.querySelector("[data-modal-overlay]")!);
    expect(amountBox().value).toBe("42");
  });

  it("Escape waits while the save is pending", async () => {
    mockPost.mockReturnValue(new Promise(() => {}));
    const user = await openIt();
    const save = screen.getByRole("button", { name: "Save as paid" });
    await waitFor(() =>
      expect(mockPreview.mock.calls.at(-1)?.[1]).toMatchObject({ pinned: [{ amount: 69 }] }),
    );
    await screen.findByText("$31.00 will be kept as credit."); // the plan of what is on screen
    await waitFor(() => expect(save).toBeEnabled());
    await user.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled());
    await user.keyboard("{Escape}");
    expect(dialog()).toBeInTheDocument();
  });

  it("inside another window, Escape closes this form only", async () => {
    const user = await openIt({ inside: true });
    expect(amountBox()).toHaveFocus();
    await user.keyboard("{Escape}");
    gone();
    expect(outerClosed).not.toHaveBeenCalled();
  });

  it("a message raised while it is open can still be pressed", async () => {
    await openIt();
    act(() => void raise({ title: "A message" }));
    const toast = (await screen.findByText("A message")).closest("li")!;
    expect(toast.style.pointerEvents).toBe("auto");
  });

  it("says under the amount how much is kept, only when money is left over", async () => {
    await openIt();
    const note = await screen.findByText("$31.00 will be kept as credit.");
    expect(amountBox().parentElement).toContainElement(note);
    fireEvent.change(amountBox(), { target: { value: "69" } });
    await waitFor(() => expect(screen.queryByText(/will be kept as credit/)).toBeNull());
  });

  it("a balance raised meanwhile takes the whole amount, and Save works", async () => {
    mockBalance = 120;
    mockPost.mockResolvedValue({ data: { payments: [] } });
    const user = await openIt();
    const save = screen.getByRole("button", { name: "Save as paid" });
    await waitFor(() =>
      expect(mockPreview.mock.calls.at(-1)?.[1]).toMatchObject({
        pinned: [{ invoiceId: "b", amount: 100 }],
      }),
    );
    await waitFor(() => expect(save).toBeEnabled());
    expect(screen.queryByText(/add up to more/)).toBeNull();
    await user.click(save);
    await waitFor(() => expect(mockPost).toHaveBeenCalled());
    expect(mockPost.mock.calls[0][1]).toMatchObject({
      totalAmount: 100,
      allocations: [{ invoiceId: "b", amount: 100 }],
    });
  });

  it("an emptied payment date is today, as on a form just opened", async () => {
    await openIt({ from: { ...start, paidAt: "" } });
    const date = within(dialog())
      .getByText("Payment Date *")
      .parentElement!.querySelector("input")!;
    expect(date.value).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});
