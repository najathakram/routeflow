import * as React from "react";
import { fireEvent, renderWithProviders, screen, waitFor, within } from "@/test-utils/render";
import { clearPaymentKeyRegistry } from "@routeflow/types/payment-submit-key";
import { planReady, previewRoute } from "@/test-utils/payment-preview-fake";
import { CustomerRecordPaymentModal } from "./CustomerRecordPaymentModal";

/** W-2931, with the real messages: one refused payment is never recorded twice through a leftover button. */
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
const mockPost = jest.fn();
let mockOpen: object[] = [];
const mockPreview = jest.fn(previewRoute(() => mockOpen as never));
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: jest.fn(async () => ({ data: { data: [], meta: {} } })),
    post: (url: string, ...a: unknown[]) =>
      url === "/invoices/payments/preview" ? mockPreview(url, ...a) : mockPost(url, ...a),
  },
}));

const dupError = () =>
  Object.assign(new Error("x"), {
    response: {
      status: 409,
      data: {
        code: "DUPLICATE_PAYMENT_REF",
        existingPayment: {
          id: "pay-1",
          paymentNumber: "PAY-A-0001",
          paidAt: "2026-10-01T12:00:00.000Z",
          amount: 150,
          invoiceId: "inv-1",
          invoiceNumber: "INV-0042",
        },
      },
    },
  });
const saved = { data: { payments: [{ id: "p2" }], paymentGroupId: "g2", excess: 0 } };

const form = () => screen.getByRole("dialog", { name: /^Record payment/, hidden: true });
const inForm = () => within(form()).queryByRole("button", { name: "Record anyway", hidden: true });
const all = () => screen.queryAllByRole("button", { name: "Record anyway", hidden: true });
const amount = () => screen.getAllByPlaceholderText("0.00")[0];
const reference = () => screen.getByPlaceholderText("Transaction ID…");
const save = () => fireEvent.click(screen.getByRole("button", { name: "Save as paid" }));
const onClose = jest.fn();

function Host() {
  const [open, setOpen] = React.useState(true);
  return open ? (
    <CustomerRecordPaymentModal
      customerId="cust-1"
      onClose={() => {
        onClose();
        setOpen(false);
      }}
    />
  ) : null;
}

/** A refused save; returns the message's own button. */
async function refused() {
  mockPost.mockRejectedValueOnce(dupError());
  renderWithProviders(<Host />);
  fireEvent.change(amount(), { target: { value: "150" } });
  fireEvent.change(reference(), { target: { value: "R-1" } });
  await planReady();
  save();
  await waitFor(() => expect(all()).toHaveLength(2)); // the message's and the form's
  return all().find((b) => !form().contains(b))!;
}

describe("CustomerRecordPaymentModal: the old duplicate message after another save (W-2931)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockReset();
    clearPaymentKeyRegistry();
  });

  it.each(["form", "message"])(
    "the %s's button records once and no Record anyway is left",
    async (which) => {
      const onMessage = await refused();
      mockPost.mockResolvedValue(saved);
      fireEvent.click(which === "form" ? inForm()! : onMessage);
      await waitFor(() => expect(onClose).toHaveBeenCalled());
      expect(mockPost).toHaveBeenCalledTimes(2);
      await waitFor(() => expect(all()).toHaveLength(0));
    },
  );

  it("saving a new reference takes the old message away", async () => {
    await refused();
    mockPost.mockReturnValue(new Promise(() => {}));
    fireEvent.change(reference(), { target: { value: "R-2" } });
    await planReady();
    save();
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(all()).toHaveLength(0);
  });

  it("closing the form is not a new save: the message's button still records once", async () => {
    const onMessage = await refused();
    mockPost.mockResolvedValue(saved);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog", { name: /^Record payment/ })).toBeNull();
    expect(onMessage).toBeInTheDocument();
    fireEvent.click(onMessage);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost.mock.calls[1][1]).toMatchObject({ reference: "R-1", recordAnyway: true });
  });

  it.each([
    ["reference", () => fireEvent.change(reference(), { target: { value: "R-2" } })],
    [
      "method",
      () =>
        fireEvent.change(screen.getByLabelText("Payment method *"), { target: { value: "ZELLE" } }),
    ],
  ])("a changed %s takes the form's button away", async (_name, change) => {
    await refused();
    change();
    expect(inForm()).toBeNull();
  });

  it("a changed amount keeps the button, off while the plan loads, and sends what is on screen", async () => {
    await refused();
    mockPost.mockResolvedValue(saved);
    fireEvent.change(amount(), { target: { value: "160" } });
    expect(inForm()).toBeDisabled();
    await waitFor(() => expect(inForm()).toBeEnabled());
    fireEvent.click(inForm()!);
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(2));
    expect(mockPost.mock.calls[1][1]).toMatchObject({ totalAmount: 160, recordAnyway: true });
  });
});

function Reopenable() {
  const [open, setOpen] = React.useState(true);
  return open ? (
    <CustomerRecordPaymentModal customerId="cust-1" onClose={() => setOpen(false)} />
  ) : (
    <button onClick={() => setOpen(true)}>Reopen</button>
  );
}

const messageButtons = () => all().filter((b) => !b.closest("[role=dialog]"));
const settle = () => new Promise((r) => setTimeout(r, 200));

async function fillAndRefuse(button = "Save as paid") {
  fireEvent.change(amount(), { target: { value: "150" } });
  fireEvent.change(reference(), { target: { value: "R-1" } });
  await planReady();
  mockPost.mockRejectedValueOnce(dupError());
  fireEvent.click(screen.getByRole("button", { name: button }));
  await waitFor(() => expect(inForm()).not.toBeNull());
}

async function refusedTwice(button?: string) {
  renderWithProviders(<Reopenable />);
  await fillAndRefuse(button);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(screen.getByText("Reopen"));
  await fillAndRefuse(button);
  mockPost.mockResolvedValue(saved);
}

const oneSaved = async () => {
  await settle();
  expect(mockPost).toHaveBeenCalledTimes(3); // two refused, one saved
};

describe("CustomerRecordPaymentModal: a reopened form and the message from before (W-2931)", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockPost.mockReset();
    clearPaymentKeyRegistry();
    // an open invoice takes the 150: with nothing owed a draft cannot be saved
    mockOpen = [
      {
        id: "b",
        invoiceNumber: "INV-b",
        status: "SENT",
        issueDate: "2026-09-01T00:00:00.000Z",
        createdAt: "2026-09-01T00:00:00.000Z",
        balanceDue: 200,
      },
    ];
  });
  afterEach(() => (mockOpen = []));

  it.each(["Save as paid", "Save as draft"])(
    "%s: newest message closed, the form's button, then any message left",
    async (button) => {
      await refusedTwice(button);
      const x = screen.getAllByRole("button", { name: "Dismiss", hidden: true });
      fireEvent.click(x[x.length - 1]!);
      fireEvent.click(inForm()!);
      await screen.findByText("Reopen");
      messageButtons().forEach((b) => fireEvent.click(b));
      await oneSaved();
    },
  );

  it("the second refusal shows its own message, which records once after Cancel", async () => {
    await refusedTwice();
    expect(messageButtons()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(messageButtons()[0]!);
    await oneSaved();
  });

  it.each(["form first", "messages first"])("both pressed, %s", async (order) => {
    await refusedTwice();
    const inTheForm = inForm()!;
    const messages = messageButtons();
    if (order === "form first") fireEvent.click(inTheForm);
    messages.forEach((b) => fireEvent.click(b));
    if (order === "messages first") fireEvent.click(inTheForm);
    await oneSaved();
  });

  it("opening the form for another customer leaves this message, and it records for its own", async () => {
    const view = renderWithProviders(<Reopenable />);
    await fillAndRefuse();
    view.rerender(<CustomerRecordPaymentModal key="b" customerId="cust-2" onClose={onClose} />);
    expect(messageButtons()).toHaveLength(1);
    mockPost.mockResolvedValue(saved);
    fireEvent.click(messageButtons()[0]!);
    await settle();
    expect(mockPost).toHaveBeenCalledTimes(2);
    expect(mockPost.mock.calls[1]![1]).toMatchObject({ customerId: "cust-1" });
  });
});
