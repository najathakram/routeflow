import * as React from "react";
import { renderWithProviders, screen, waitFor } from "@/test-utils/render";
import userEvent from "@testing-library/user-event";
import { RecordSupplierPaymentModal } from "./RecordSupplierPaymentModal";

/** W-3005: the supplier payment window keeps one Idempotency-Key per supplier until the outcome is known. */
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("@/lib/tenant-timezone", () => ({
  useTenantTimeZone: () => "America/Chicago",
  tenantTodayIso: () => "2026-12-03",
  useResyncOnZone: () => {},
}));

type Config = { headers?: Record<string, string> };
const mockPost = jest.fn((_url: string, _body?: unknown, _config?: Config) =>
  Promise.resolve({ data: {} as unknown }),
);
const reads = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: () => {
      reads();
      return Promise.resolve({
        data: {
          data: [
            {
              id: "b-1",
              billNumber: "BILL-A",
              billDate: "2026-11-01",
              createdAt: "2026-11-01T09:00:00.000Z",
              totalOwed: "100.00",
              totalPaid: "0.00",
              status: "OPEN",
            },
          ],
        },
      });
    },
    post: (url: string, body?: unknown, config?: Config) => mockPost(url, body, config),
  },
}));

const lost = () => Promise.reject({ request: {}, message: "Network Error" });
const conflict = () =>
  Promise.reject({
    response: { status: 409, data: { code: "SUPPLIER_PAYMENT_KEY_CONFLICT" } },
  });
const keys = () => mockPost.mock.calls.map(([, , config]) => config?.headers?.["Idempotency-Key"]);

let n = 0;
beforeEach(() => {
  n++;
  jest.clearAllMocks();
  mockPost.mockImplementation(() => Promise.resolve({ data: {} }));
});

async function openWindow() {
  const user = userEvent.setup();
  const onClose = jest.fn();
  const supplierId = `sup-${n}`;
  const mount = () =>
    renderWithProviders(<RecordSupplierPaymentModal supplierId={supplierId} onClose={onClose} />);
  let view = mount();
  const fill = async (value: string) => {
    await screen.findByText("BILL-A");
    const total = screen.getByPlaceholderText("0.00");
    await user.clear(total);
    await user.type(total, value);
  };
  const button = () => screen.getByRole("button", { name: "Record payment" });
  const press = () => user.click(button());
  const sent = async (count: number) => {
    await waitFor(() => expect(mockPost).toHaveBeenCalledTimes(count));
    await waitFor(() => expect(mockToast).toHaveBeenCalledTimes(count));
  };
  const reopen = () => {
    view.unmount(); // the supplier page mounts the window per open
    view = mount();
  };
  return { user, onClose, fill, button, press, sent, reopen };
}

describe("RecordSupplierPaymentModal: a payment sent again is recorded once (W-3005)", () => {
  it("lost answer, closed and opened again: same key, a plain sentence, and a re-read", async () => {
    mockPost.mockImplementationOnce(lost);
    const w = await openWindow();
    await w.fill("40");
    const before = reads.mock.calls.length;
    await w.press();
    await w.sent(1);
    expect(mockToast).toHaveBeenCalledWith({
      title: "We don't know if this payment was saved",
      description: "Check the supplier's statement before you pay again.",
      variant: "error",
    });
    await waitFor(() => expect(reads.mock.calls.length).toBeGreaterThan(before));
    w.reopen();
    await w.fill("40");
    await w.press();
    await w.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).toBe(keys()[0]);
  });

  it("success on a kept key says it is already saved; the next payment has a new key, never a third", async () => {
    mockPost.mockImplementationOnce(lost);
    const w = await openWindow();
    await w.fill("140");
    await w.press();
    await w.sent(1);
    await w.press();
    await w.sent(2);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "This payment is already saved",
      description: "Record it again only if you paid twice. $40.00 left as account credit.",
      variant: "success",
    });
    // The second payment's answer is lost too: its key is kept, so there is no third.
    mockPost.mockImplementationOnce(lost);
    w.reopen();
    await w.fill("140");
    await w.press();
    await w.sent(3);
    expect(keys()[2]).not.toBe(keys()[1]);
    await w.press();
    await w.sent(4);
    expect(keys()[3]).toBe(keys()[2]);
    w.reopen();
    await w.fill("140");
    await w.press();
    await w.sent(5);
    expect(keys()[4]).not.toBe(keys()[3]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Payment recorded",
      description: "$40.00 left as account credit.",
      variant: "success",
    });
  });

  it("changed allocation after a lost answer: same key; the 409 closes the window", async () => {
    mockPost.mockImplementationOnce(lost).mockImplementationOnce(conflict);
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    const [, row] = screen.getAllByRole("spinbutton");
    await w.user.clear(row);
    await w.user.type(row, "15");
    await w.press();
    await w.sent(2);
    expect(keys()[1]).toBe(keys()[0]);
    expect(mockToast).toHaveBeenLastCalledWith({
      title: "Failed to record payment",
      description: expect.stringContaining("Your first try was saved as a supplier payment"),
      variant: "error",
    });
    expect(w.onClose).toHaveBeenCalled();
  });

  it("two equal payments on purpose: two keys", async () => {
    const w = await openWindow();
    await w.fill("40");
    await w.press();
    await w.sent(1);
    w.reopen();
    await w.fill("40");
    await w.press();
    await w.sent(2);
    expect(keys()[0]).toEqual(expect.any(String));
    expect(keys()[1]).not.toBe(keys()[0]);
  });

  it("a double click sends one request", async () => {
    mockPost.mockImplementation(() => new Promise(() => {}));
    const w = await openWindow();
    await w.fill("40");
    await w.user.dblClick(w.button());
    expect(mockPost).toHaveBeenCalledTimes(1);
  });
});
