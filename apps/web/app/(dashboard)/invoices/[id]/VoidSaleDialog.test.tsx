import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { VoidSaleDialog, useVoidSaleMenu } from "./VoidSaleDialog";

/**
 * IF-1S.5 PR 5b: the "Void sale" dialog over POST /invoices/:id/void-sale. The server decides which lines shipped (it answers
 * 409 INVOICE_VOID_SALE_ANSWER_MISSING naming them); the dialog never works that out. Each attempt carries an Idempotency-Key.
 */
jest.mock("@/lib/api-client", () => ({ apiClient: { get: jest.fn(), post: jest.fn() } }));
const post = apiClient.post as jest.Mock;
let mockRole = "TENANT_ADMIN";
let mockDenied: string[] = [];
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: mockRole } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => mockDenied,
}));

const refusal = (status: number, data: Record<string, unknown>) =>
  Object.assign(new Error("refused"), { response: { status, data } });
const ANSWER_MISSING = refusal(409, {
  code: "INVOICE_VOID_SALE_ANSWER_MISSING",
  message: "Say for each shipped line whether the customer kept it or it came back.",
  orderItemIds: ["oi-1", "oi-2"],
});
const invoice = {
  id: "inv-1",
  invoiceNumber: "INV-0014",
  items: [
    { id: "l1", orderItemId: "oi-1", description: "Apples 10kg" },
    { id: "l2", orderItemId: "oi-2", description: "Pears 5kg" },
    { id: "l3", orderItemId: "oi-3", description: "Plums" },
  ],
};
const open = (onVoided = jest.fn(), onClose = jest.fn(), reasonText = "Rang it twice") => {
  renderWithProviders(
    <VoidSaleDialog open invoice={invoice as any} onClose={onClose} onVoided={onVoided} />,
  );
  // W-1504 Flip: the reason is required, so every attempt below starts with one typed (the no-reason test opts out).
  if (reasonText)
    fireEvent.change(screen.getByLabelText(/why are you voiding/i), {
      target: { value: reasonText },
    });
  return { onVoided, onClose };
};
const voidBtn = () => screen.getByRole("button", { name: /^void sale$/i });
const keyOf = (call: number) => post.mock.calls[call][2]?.headers?.["Idempotency-Key"];

beforeEach(() => {
  post.mockReset();
  mockRole = "TENANT_ADMIN";
  mockDenied = [];
});

describe("VoidSaleDialog", () => {
  it("a sale with nothing shipped voids in one click, with a key and no answers", async () => {
    post.mockResolvedValue({ data: { id: "inv-1" } });
    const { onVoided } = open();
    fireEvent.click(voidBtn());
    await waitFor(() => expect(onVoided).toHaveBeenCalledTimes(1));
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][0]).toBe("/invoices/inv-1/void-sale");
    expect(post.mock.calls[0][1]).toEqual({ reason: "Rang it twice" });
    expect(typeof keyOf(0)).toBe("string");
  });

  it("with no reason the button is off, says why, and a form submit sends nothing", () => {
    open(undefined, undefined, "");
    expect(voidBtn()).toBeDisabled();
    expect(screen.getByText("Add a reason to continue.")).toBeInTheDocument();
    expect(screen.getByLabelText("Why are you voiding this sale?")).toBeInTheDocument(); // no "(optional)"
    fireEvent.submit(document.getElementById("void-sale-form")!);
    expect(post).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(/why are you voiding/i), { target: { value: "  " } });
    expect(voidBtn()).toBeDisabled(); // spaces are not a reason
  });

  it("the reason is required, and when typed it is sent trimmed", async () => {
    post.mockResolvedValue({ data: {} });
    open();
    fireEvent.change(screen.getByLabelText(/why are you voiding/i), {
      target: { value: "  Customer cancelled  " },
    });
    fireEvent.click(voidBtn());
    await waitFor(() => expect(post).toHaveBeenCalled());
    expect(post.mock.calls[0][1]).toEqual({ reason: "Customer cancelled" });
  });

  it("when the server names shipped lines, asks kept or came back for each, preselecting neither", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    open();
    fireEvent.click(voidBtn());
    expect(await screen.findByText("Apples 10kg")).toBeInTheDocument();
    expect(screen.getByText("Pears 5kg")).toBeInTheDocument();
    expect(screen.queryByText("Plums")).toBeNull(); // not named by the server
    expect(screen.queryAllByRole("radio", { checked: true })).toHaveLength(0);
    expect(voidBtn()).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: /Apples 10kg.*kept/i }));
    expect(voidBtn()).toBeDisabled(); // one line still unanswered
    fireEvent.click(screen.getByRole("radio", { name: /Pears 5kg.*came back/i }));
    expect(voidBtn()).toBeEnabled();
  });

  it("sends each answer, with a fresh key for the new attempt", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING).mockResolvedValueOnce({ data: {} });
    const { onVoided } = open();
    fireEvent.click(voidBtn());
    fireEvent.click(await screen.findByRole("radio", { name: /Apples 10kg.*kept/i }));
    fireEvent.click(screen.getByRole("radio", { name: /Pears 5kg.*came back/i }));
    fireEvent.click(voidBtn());
    await waitFor(() => expect(onVoided).toHaveBeenCalled());
    expect(post.mock.calls[1][1]).toEqual({
      reason: "Rang it twice",
      shippedLines: [
        { orderItemId: "oi-1", answer: "KEPT" },
        { orderItemId: "oi-2", answer: "CAME_BACK" },
      ],
    });
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  it("says up front that a delivery a driver recorded cannot be taken back here", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    open();
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    expect(screen.getByText(/driver recorded.*kept/i)).toBeInTheDocument();
  });

  it("after the server refuses CAME_BACK for one line, only that line loses Came back", async () => {
    const driver = refusal(409, {
      code: "LINE_ALREADY_DELIVERED",
      message: "A driver recorded this delivery, so it cannot be undone from the invoice.",
      orderItemIds: ["oi-1"],
    });
    post.mockRejectedValueOnce(ANSWER_MISSING).mockRejectedValueOnce(driver);
    open();
    fireEvent.click(voidBtn());
    fireEvent.click(await screen.findByRole("radio", { name: /Apples 10kg.*came back/i }));
    fireEvent.click(screen.getByRole("radio", { name: /Pears 5kg.*came back/i }));
    fireEvent.click(voidBtn());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "A driver recorded this delivery, so it can't be taken back here. Choose Kept.",
    );
    // B986: the server's own text is never rendered
    expect(alert).not.toHaveTextContent("so it cannot be undone from the invoice");
    expect(screen.getByRole("radio", { name: /Apples 10kg.*came back/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Apples 10kg.*came back/i })).not.toBeChecked();
    expect(screen.getByRole("radio", { name: /Pears 5kg.*came back/i })).toBeEnabled();
    expect(screen.getByRole("radio", { name: /Pears 5kg.*came back/i })).toBeChecked(); // still its answer
    expect(voidBtn()).toBeDisabled(); // Apples must be answered again
    fireEvent.click(screen.getByRole("radio", { name: /Apples 10kg.*kept/i }));
    expect(voidBtn()).toBeEnabled();
  });

  it("a refusal that names no lines blocks Came back only on the lines answered Came back", async () => {
    post
      .mockRejectedValueOnce(ANSWER_MISSING)
      .mockRejectedValueOnce(refusal(409, { code: "LINE_ALREADY_DELIVERED" }));
    open();
    fireEvent.click(voidBtn());
    fireEvent.click(await screen.findByRole("radio", { name: /Apples 10kg.*came back/i }));
    fireEvent.click(screen.getByRole("radio", { name: /Pears 5kg.*kept/i }));
    fireEvent.click(voidBtn());
    expect(await screen.findByRole("alert")).toHaveTextContent(/driver recorded this delivery/i);
    expect(screen.getByRole("radio", { name: /Apples 10kg.*came back/i })).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Pears 5kg.*came back/i })).toBeEnabled();
  });

  it("closing and reopening starts clean", async () => {
    post.mockRejectedValueOnce(ANSWER_MISSING);
    const props = { invoice: invoice as any, onClose: jest.fn(), onVoided: jest.fn() };
    const { rerender } = renderWithProviders(<VoidSaleDialog open {...props} />);
    fireEvent.change(screen.getByLabelText(/why are you voiding/i), { target: { value: "x" } });
    fireEvent.click(voidBtn());
    await screen.findByText("Apples 10kg");
    rerender(<VoidSaleDialog open={false} {...props} />);
    rerender(<VoidSaleDialog open {...props} />);
    expect(screen.queryByText("Apples 10kg")).toBeNull();
    expect(screen.getByLabelText(/why are you voiding/i)).toHaveValue("");
    expect(voidBtn()).toBeDisabled(); // clean again: the reason is empty, so Void sale is off
  });

  it("shows fixed copy, never the server's message, for a refusal (a paid sale), and stays open", async () => {
    post.mockRejectedValueOnce(
      refusal(400, { message: "This sale has a payment. Refund or void the payment first." }),
    );
    const { onVoided, onClose } = open();
    fireEvent.click(voidBtn());
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "This sale can't be voided while its invoice has payments. Refund or reverse them on the invoice, then void.",
    );
    // B986: the server's own text is never rendered
    expect(alert).not.toHaveTextContent(
      "This sale has a payment. Refund or void the payment first.",
    );
    expect(onVoided).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(voidBtn()).toBeEnabled();
  });

  const PAYMENTS = /can't be voided while its invoice has payments/i;
  const GENERIC = "Couldn't void this sale. Try again.";
  const attempt = async (err: unknown) => {
    post.mockRejectedValueOnce(err);
    const { onVoided, onClose } = open();
    fireEvent.click(voidBtn());
    const alert = await screen.findByRole("alert");
    expect(onVoided).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    return alert;
  };

  it("a 502 with no response body says the shared server-side sentence, not the payments one", async () => {
    const alert = await attempt(Object.assign(new Error("boom"), { response: { status: 502 } }));
    expect(alert).toHaveTextContent(
      "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.",
    );
    expect(alert).not.toHaveTextContent(PAYMENTS);
  });

  it("a timeout (no response at all) says the void may have gone through, never the payments one", async () => {
    const alert = await attempt(
      Object.assign(new Error("timeout of 30000ms exceeded"), {
        code: "ECONNABORTED",
        request: {},
      }),
    );
    expect(alert).toHaveTextContent("We couldn't confirm whether this went through.");
    expect(alert).not.toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent("timeout of");
  });

  it("an uncoded 409 shows this dialog's own line, never the payments sentence", async () => {
    const alert = await attempt(refusal(409, { message: "Server wording that must not render." }));
    expect(alert).toHaveTextContent(GENERIC);
    expect(alert).not.toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent("must not render");
  });

  it("a coded non-payment refusal shows its table copy, never the payments sentence or the server text", async () => {
    const alert = await attempt(
      refusal(409, {
        code: "ORDER_HAS_CASH_REFUND",
        message: "Server wording about a cash refund that must not render.",
      }),
    );
    expect(alert).toHaveTextContent("Part of this order was refunded in cash.");
    expect(alert).not.toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent("Server wording about a cash refund");
  });

  it.each([
    [
      "INVOICE_VOID_SALE_NOT_A_SALE",
      "This invoice can't be voided as a sale. Open its order to see why, or use Void invoice if it has no order.",
    ],
    [
      "INVOICE_SALE_HAS_SIBLINGS",
      "This sale is billed on more than one invoice, so it can't be changed from one of them. Open the order to handle it.",
    ],
    [
      "INVOICE_ALREADY_WRITTEN_OFF",
      "An invoice for this order was written off, so the order can't be changed.",
    ],
  ])("%s shows its own fixed copy", async (code, copy) => {
    const alert = await attempt(refusal(409, { code, message: "Raw server sentence here." }));
    expect(alert).toHaveTextContent(copy);
    expect(alert).not.toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent(GENERIC);
    expect(alert).not.toHaveTextContent("Raw server sentence here.");
  });

  it("a 500 whose body carries a message shows the shared server-side sentence", async () => {
    const alert = await attempt(refusal(500, { message: "Internal: deadlock on invoices." }));
    expect(alert).toHaveTextContent(
      "Something went wrong on our side, and this may not have gone through. Refresh to check, then try again.",
    );
    expect(alert).not.toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent("deadlock");
  });

  it("an uncoded 400 (the payments refusal) shows the payments sentence", async () => {
    const alert = await attempt(
      refusal(400, { message: "Invoice INV-0014 has a $40.00 payment." }),
    );
    expect(alert).toHaveTextContent(PAYMENTS);
    expect(alert).not.toHaveTextContent("$40.00");
  });

  it("a double click sends one request", async () => {
    let resolve!: (v: unknown) => void;
    post.mockReturnValue(new Promise((r) => (resolve = r)));
    const { onVoided } = open();
    const b = voidBtn();
    fireEvent.click(b);
    fireEvent.click(b);
    await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    fireEvent.click(b);
    expect(post).toHaveBeenCalledTimes(1);
    resolve({ data: {} });
    await waitFor(() => expect(onVoided).toHaveBeenCalledTimes(1));
  });

  it("a retry after a dropped connection reuses the same key", async () => {
    post.mockRejectedValueOnce(new Error("Network Error")).mockResolvedValueOnce({ data: {} });
    const { onVoided } = open();
    fireEvent.click(voidBtn());
    await screen.findByRole("alert");
    fireEvent.click(voidBtn());
    await waitFor(() => expect(onVoided).toHaveBeenCalled());
    expect(keyOf(1)).toBe(keyOf(0));
  });
});

describe("useVoidSaleMenu: the item agrees with the route (W-2292)", () => {
  const MenuProbe = ({ inv }: { inv: Record<string, unknown> }) => {
    const { items } = useVoidSaleMenu({ ...invoice, voidSaleOffered: true, ...inv } as any);
    return <div data-testid="items">{items.map((i) => i.label).join(",")}</div>;
  };
  const till = { order: { status: "DELIVERED", counterSale: true } };

  it("W1 the Void sale item is hidden from an operator who may not void a till sale", () => {
    mockRole = "OPERATOR";
    mockDenied = ["COUNTER"];
    renderWithProviders(<MenuProbe inv={till} />);
    expect(screen.getByTestId("items")).toHaveTextContent("");
  });

  it("V3 the Void sale item hides for an operator denied COUNTER and shows for one denied only ORDERS (W-2229)", () => {
    mockRole = "OPERATOR";
    mockDenied = ["COUNTER"];
    const { unmount } = renderWithProviders(<MenuProbe inv={till} />);
    expect(screen.getByTestId("items")).toHaveTextContent("");
    unmount();
    mockDenied = ["ORDERS"];
    renderWithProviders(<MenuProbe inv={till} />);
    expect(screen.getByTestId("items")).toHaveTextContent("Void sale");
  });

  it("W2 the item stays for a tenant admin and for an ordinary invoice", () => {
    renderWithProviders(<MenuProbe inv={till} />);
    expect(screen.getByTestId("items")).toHaveTextContent("Void sale");
    mockRole = "OPERATOR";
    mockDenied = ["COUNTER"];
    renderWithProviders(<MenuProbe inv={{ order: { status: "DELIVERED", counterSale: false } }} />);
    expect(screen.getAllByTestId("items")[1]).toHaveTextContent("Void sale");
  });
});
