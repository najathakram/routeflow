import * as React from "react";
import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { renderWithProviders } from "@/test-utils/render";
import CreditNoteDetailPage from "@/app/(dashboard)/credit-notes/[id]/page";
import { CreditBackButton } from "@/app/(dashboard)/invoices/[id]/_components/CreditBackButton";
import { useCustomerAdvancePayments, type AdvancePayment } from "@/lib/api/customers";
import { useRefundSheetState } from "@/lib/api/refunds";
import { rememberSavedCredit } from "@/lib/credit-back";
import { forgetKey } from "@/lib/create-key";
import { RefundCreditSheet } from "./RefundCreditSheet";

/** W-3996: one refund is paid once, on each of the three pages with the refund window, and the person is told. */
type Body = { sourceId: string; amount: number; tender: string };
let refunds: Body[] = [];
let byKey = new Map<string, { text: string; amount: number }>();
let keys: string[] = [];
/** What happens to the next refund: its answer is lost after the save, or it is refused before one. */
let next: "lost" | "refused" | null = null;
/** While set, the server has saved and its answer is still out. */
let out: Promise<void> | null = null;

/** POST /refunds as refund-writer.ts answers it: same key and body the first refund, another body a 409. */
async function mockPost(_url: string, body: Body, config: { headers: Record<string, string> }) {
  const key = config.headers["Idempotency-Key"];
  const text = JSON.stringify(body);
  const fate = next;
  const wait = out;
  next = null;
  out = null;
  keys.push(key);
  const first = byKey.get(key);
  if (first && first.text !== text)
    throw {
      response: {
        status: 409,
        data: { code: "IDEMPOTENCY_KEY_CONFLICT", savedAmount: first.amount },
      },
    };
  if (fate === "refused")
    throw { response: { status: 409, data: { code: "REFUND_CREDIT_CHANGED" } } };
  if (!first) {
    refunds.push(body);
    byKey.set(key, { text, amount: body.amount });
  }
  await wait;
  if (fate === "lost") throw Object.assign(new Error("Network Error"), { request: {} });
  return { data: { id: "r", status: "PAID", amount: body.amount, replayed: !!first } };
}
const left = () => 30 - refunds.reduce((t, r) => t + r.amount, 0);
async function mockGet(url: string) {
  const at = "2026-12-01T00:00:00.000Z";
  if (url === "/credit-notes/src-1")
    return {
      data: {
        ...{ id: "src-1", creditNoteNumber: "CM-1", customerId: "c1", status: "ISSUED" },
        ...{ customer: { id: "c1", businessName: "Acme Foods" }, reason: "r", uses: [] },
        ...{ createdAt: at, updatedAt: at, amount: 30, amountUsed: 30 - left() },
      },
    };
  if (url === "/customers/c1/advance-payments")
    return { data: [{ id: "src-1", amount: 30, balance: left(), sourcePaymentId: "pay-1" }] };
  throw new Error("not read here");
}
jest.mock("@/lib/api-client", () => {
  const apiClient = {
    post: (...a: Parameters<typeof mockPost>) => mockPost(...a),
    get: (url: string) => mockGet(url),
    interceptors: { request: { use: jest.fn() }, response: { use: jest.fn() } },
  };
  return { __esModule: true, default: apiClient, apiClient };
});
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: jest.fn(), replace: jest.fn() }),
  usePathname: () => "/",
  useParams: () => ({ id: "src-1" }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useOptionalAuth: () => ({ user: { id: "u1", role: "OPERATOR" } }),
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));

/** The customer page's own lines around the window (customers/[id]/page.tsx), without the rest of that page. */
function Advance() {
  const { data } = useCustomerAdvancePayments("c1");
  const [row, openSheet, close] = useRefundSheetState<AdvancePayment>();
  return (
    <>
      {data?.map((a) => (
        <button key={a.id} onClick={() => openSheet(a)}>
          Refund of ${Number(a.balance).toFixed(2)}
        </button>
      ))}
      {row && (
        <RefundCreditSheet
          open
          onClose={close}
          source={{
            ...{ sourceKind: "ADVANCE", sourceId: row.id, customerId: "c1" },
            ...{ customerName: "Acme Foods", available: Number(row.balance) },
          }}
        />
      )}
    </>
  );
}
const invoice = {
  ...{ id: "inv-1", customerId: "c1", customer: { businessName: "Acme Foods" } },
  payments: [{ id: "pay-1" }],
};
const PAGES: [string, () => React.ReactElement, RegExp][] = [
  ["credit memo", () => <CreditNoteDetailPage />, /^Refund$/],
  ["advance", () => <Advance />, /^Refund of/],
  ["Give back on the invoice", () => <CreditBackButton invoice={invoice} />, /^Give back/],
];

beforeEach(() => {
  refunds = [];
  byKey = new Map();
  keys = [];
  next = null;
  out = null;
  forgetKey("refund:src-1");
  localStorage.clear();
  rememberSavedCredit("inv-1", "c1", [], {
    invoicesRestated: [{ invoiceId: "inv-1", creditCreated: 30 }],
  });
});

describe.each(PAGES)("W-3996 %s", (_name, page, opener) => {
  const said = (text: string | RegExp) => screen.findByText(text);
  const dialog = () => screen.queryByRole("dialog", { name: "Refund to Acme Foods" });
  const show = async () => {
    const r = renderWithProviders(page());
    await screen.findByRole("button", { name: opener });
    return r;
  };
  const press = async (amount: string) => {
    if (!dialog()) fireEvent.click(await screen.findByRole("button", { name: opener }));
    fireEvent.change(await screen.findByLabelText("Amount ($)"), { target: { value: amount } });
    fireEvent.change(screen.getByLabelText("Pay by"), { target: { value: "CASH" } });
    const sent = keys.length;
    fireEvent.click(screen.getByRole("button", { name: `Refund $${Number(amount).toFixed(2)}` }));
    await waitFor(() => expect(keys).toHaveLength(sent + 1));
  };
  const amounts = () => refunds.map((r) => r.amount);
  const LOST = /couldn't confirm whether this was saved.*can't be saved twice/;
  const close = async () => {
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(dialog()).toBeNull());
  };
  /** Goes Back while the refund is out; `arrive` lets its answer (or its loss) come. */
  const back = async (r: { rerender: (ui: React.ReactElement) => void }, lost: boolean) => {
    let arrive = () => {};
    out = new Promise((done) => (arrive = done));
    next = lost ? "lost" : null;
    await press("10");
    r.rerender(<p>Another page</p>);
    return () => act(async () => arrive());
  };

  it("Back while it is out, answer lost: told there; the same refund again is the first one", async () => {
    const r = await show();
    await (
      await back(r, true)
    )();
    const told = screen.queryByText(LOST);
    r.rerender(page());
    await press("10");
    await said(/\$10\.00 .*to Acme Foods\./);
    expect(amounts()).toEqual([10]);
    expect(told).toBeTruthy();
    await said("$10.00 was already refunded to Acme Foods.");
  });

  it("answer lost, window closed and opened again: one refund, and the person is told", async () => {
    await show();
    next = "lost";
    await press("10");
    await close();
    await press("10");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(amounts()).toEqual([10]);
    await said("$10.00 was already refunded to Acme Foods.");
  });

  it("answer lost, then another amount: one refund, its amount is named, the new balance stays; then it can be paid", async () => {
    await show();
    next = "lost";
    await press("10");
    await close();
    await press("5");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(amounts()).toEqual([10]);
    await said("The first refund was saved: $10.00. Nothing more was refunded.");
    await screen.findAllByText(/\$20\.00/);
    await press("5");
    await said("Refunded $5.00 to Acme Foods.");
    expect(amounts()).toEqual([10, 5]);
  });

  it("Back, and another amount while the first is still out: one refund and the message", async () => {
    const r = await show();
    const arrive = await back(r, true);
    r.rerender(page());
    await press("5");
    await waitFor(() => expect(dialog()).toBeNull());
    await arrive();
    expect(amounts()).toEqual([10]);
    await said("The first refund was saved: $10.00. Nothing more was refunded.");
  });

  it("Back while it is out, answer good: told on the next page", async () => {
    const r = await show();
    await (
      await back(r, false)
    )();
    await said("Refunded $10.00 to Acme Foods.");
  });

  it("a lost answer's key outlives a reload, and is gone once the refund is confirmed", async () => {
    await show();
    next = "lost";
    await press("10");
    await close();
    expect(localStorage.getItem("rf-create-key:refund:src-1")).toContain(keys[0]);
    await press("10");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(localStorage.getItem("rf-create-key:refund:src-1")).toBeNull();
  });

  it("stays green: answer lost, pressed again in the same window is one refund", async () => {
    await show();
    next = "lost";
    await press("10");
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled());
    await press("10");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(amounts()).toEqual([10]);
  });

  it("stays green: two refunds of 10.00 on purpose are two", async () => {
    await show();
    await press("10");
    await said("Refunded $10.00 to Acme Foods.");
    await press("10");
    await waitFor(() => expect(dialog()).toBeNull());
    expect(amounts()).toEqual([10, 10]);
  });

  it("stays green: a clear refusal closes the window and drops the key", async () => {
    await show();
    next = "refused";
    await press("10");
    await waitFor(() => expect(dialog()).toBeNull());
    await press("10");
    await waitFor(() => expect(amounts()).toEqual([10]));
    expect(keys[1]).not.toBe(keys[0]);
  });
});
