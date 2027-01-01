import * as React from "react";
import { act, renderHook } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SplitInvoiceModal } from "@/app/(dashboard)/orders/_components/SplitInvoiceModal";
import { RecordPayoutModal } from "@/app/(dashboard)/finance/commissions/_components/RecordPayoutModal";
import { useConvertEstimateToInvoice } from "@/lib/api/estimates";
import { useDuplicateInvoiceAction } from "@/lib/use-duplicate-invoice-action";
import { toSplitInvoiceLine } from "@/lib/split-invoice-line";

/** W-3715: a save works, its answer is lost, staff press again: one paper, and the page says it is saved. */
type Sent = { amount?: number; items?: { qty: number }[]; send?: boolean };
type Paper = { id: string; url: string; body: string; sent: Sent; status: string };
const papers: Paper[] = [];
let byKey = new Map<string, Paper>();
let loseNext = false;
/** What the invoice has become since, when another person touched it. */
let touched: string | null = null;

/** The server of #6222: the same key and body answer the first paper, another body 409, no key a new paper each time. */
async function mockPost(url: string, body?: Sent, config?: { headers?: Record<string, string> }) {
  const key = config?.headers?.["Idempotency-Key"];
  const text = JSON.stringify(body);
  const first = key ? byKey.get(key) : undefined;
  const payout = url.endsWith("/payouts");
  if (first && first.body !== text) {
    const data = payout
      ? { code: "CREATE_KEY_CONFLICT", savedPayoutId: first.id }
      : { code: "INVOICE_CREATE_KEY_CONFLICT", savedInvoiceId: first.id };
    throw { response: { status: 409, data } };
  }
  const status = body?.send ? "SENT" : "DRAFT";
  const paper = first ?? { id: `p${papers.length + 1}`, url, body: text, sent: body ?? {}, status };
  if (!first) papers.push(paper);
  if (key) byKey.set(key, paper);
  await new Promise((r) => setTimeout(r, 0));
  if (loseNext) {
    loseNext = false;
    throw Object.assign(new Error("Network Error"), { request: {} });
  }
  // a repeat's own status is not to be trusted: it says Draft
  const answer = { id: paper.id, invoiceNumber: `INV-${paper.id}`, status: "DRAFT" };
  return { data: { ...answer, ...(first && { replayed: true, changedSince: !!touched }) } };
}
/** An invoice at $5 a piece, or the statement with its payouts. */
const mockGet = jest.fn(async (url: string) => {
  const paper = papers.find((p) => url === `/invoices/${p.id}`);
  if (!paper) {
    const payouts = papers.map((p) => ({ id: p.id, amount: p.sent.amount }));
    return { data: { totalAmount: 80, paidAmount: 40, payouts } };
  }
  const subtotal = 5 * (paper.sent.items ?? []).reduce((s, i) => s + i.qty, 0);
  return { data: { id: paper.id, subtotal, status: touched ?? paper.status } };
});
jest.mock("@/lib/api-client", () => {
  const apiClient = {
    post: (...a: Parameters<typeof mockPost>) => mockPost(...a),
    get: (url: string) => mockGet(url),
  };
  return { __esModule: true, default: apiClient, apiClient };
});
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

/** Keys outlive a closed form, so each test works on an order, statement or invoice of its own. */
let n = 0;
beforeEach(() => {
  n += 1;
  papers.length = 0;
  byKey = new Map();
  loseNext = false;
  touched = null;
  mockToast.mockClear();
});
afterEach(() => jest.restoreAllMocks());

const split = (open: number, isOpen = true) => (
  <SplitInvoiceModal
    isOpen={isOpen}
    onClose={jest.fn()}
    orderId={`ord-${n}`}
    orderNumber="ORD-1"
    items={[
      toSplitInvoiceLine(
        { id: "li-1", qty: 8, invoicedQty: 8 - open, unitPrice: 5, subtotal: 40 },
        "Widget",
      ),
    ]}
  />
);
const payout = (left: number, isOpen = true) => (
  <RecordPayoutModal
    open={isOpen}
    onClose={jest.fn()}
    statement={{ id: `st-${n}`, totalAmount: 80, paidAmount: 80 - left * 10 } as never}
  />
);
const DOORS = [
  { name: "split", el: split, button: "Create invoice", field: "spinbutton" },
  { name: "payout", el: payout, button: "Record payout", field: "textbox" },
];
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const saved = () => mockToast.mock.calls.map(([t]) => t).filter((t) => t.variant === "success");
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const press = async (name: string, lose = false) => {
  loseNext = lose;
  act(() => button(name).click());
  await settle();
};
const type = (el: HTMLElement, value: string) => {
  const { fireEvent } = jest.requireActual("@testing-library/react");
  fireEvent.change(el, { target: { value } });
};

describe.each(DOORS)("$name", ({ name: door, el, button: name, field }) => {
  const input = () =>
    (door === "payout" ? screen.getByLabelText("Amount") : screen.getByRole(field)) as HTMLElement;

  it("answer lost, the page read again, pressed again: one paper, and success", async () => {
    const { rerender } = renderWithProviders(el(8));
    await press(name, true);
    expect(papers).toHaveLength(1);
    expect(saved()).toHaveLength(0);
    rerender(el(0)); // the page under the form now shows what the first try saved
    await press(name);
    expect(papers).toHaveLength(1);
    expect(saved()).toHaveLength(1);
  });

  it("the lost answer says that pressing again is safe, never to refresh and check", async () => {
    renderWithProviders(el(8));
    await press(name, true);
    const said = JSON.stringify(mockToast.mock.calls);
    expect(said).toContain(`Press ${name} again`);
    expect(said).not.toContain("Refresh and check");
  });

  it("two fast presses: one paper, and success once", async () => {
    renderWithProviders(el(8));
    act(() => {
      button(name).click();
      button(name).click();
    });
    await settle();
    expect(papers).toHaveLength(1);
    expect(mockToast.mock.calls.map(([t]) => t.variant)).toEqual(["success"]);
  });

  it("changed while the answer is lost: says what was saved and what wasn't, and the next press saves", async () => {
    renderWithProviders(el(8));
    await press(name, true);
    type(input(), "7");
    await press(name);
    expect(papers).toHaveLength(1);
    const [was, now] = door === "payout" ? ["$80.00", "$7.00"] : ["$40.00", "$35.00"];
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(
      `The first try was saved: ${was}. Your change to ${now} isn't in it.`,
    );
    expect(alert.querySelector("a")).toHaveAttribute(
      "href",
      door === "payout" ? `/finance/commissions/st-${n}` : "/invoices/p1",
    );
    expect(mockToast).toHaveBeenCalledTimes(1); // the lost answer's; the refusal is said once, in the form
    expect((input() as HTMLInputElement).value).toMatch(/^7/); // the form stays filled
    await press(name);
    expect(papers).toHaveLength(2);
    expect(saved()).toHaveLength(1);
  });

  it("closed and opened again while the answer is lost: still one paper", async () => {
    const { rerender } = renderWithProviders(el(8));
    await press(name, true);
    rerender(el(8, false));
    rerender(el(8));
    await press(name);
    expect(papers).toHaveLength(1);
    expect(saved()).toHaveLength(1);
  });
});

it("split: the order read again, the second press sends the same quantities and says so first", async () => {
  const { rerender } = renderWithProviders(split(8));
  type(screen.getByRole("spinbutton"), "3");
  await press("Create invoice", true);
  rerender(split(2));
  expect(screen.getByText(/sends your first try again as it was: \$15\.00/)).toBeInTheDocument();
  await press("Create invoice");
  expect(papers.map((p) => p.sent.items?.[0].qty)).toEqual([3]);
  expect(saved()).toHaveLength(1);
});

it("two different splits in a row: two invoices", async () => {
  const { rerender } = renderWithProviders(split(5));
  await press("Create invoice");
  rerender(split(3));
  await press("Create invoice");
  expect(papers.map((p) => p.sent.items?.[0].qty)).toEqual([5, 3]);
  expect(saved()).toHaveLength(2);
});

it.each([
  [null, "It's issued."],
  ["DRAFT", "It's a draft and has changed since."],
])("a repeated split with send reads the invoice again (now %s)", async (now, description) => {
  renderWithProviders(split(8));
  act(() => screen.getByRole("checkbox", { name: /Issue it now/ }).click());
  await press("Create invoice", true);
  touched = now;
  await press("Create invoice");
  expect(papers).toHaveLength(1);
  expect(saved()[0]).toMatchObject({ title: "Invoice INV-p1 was already saved", description });
});

it("payout: a day after a lost answer the form reads the statement and shows what is paid", async () => {
  const { rerender } = renderWithProviders(payout(8));
  await press("Record payout", true);
  const read = mockGet.mock.calls.length;
  rerender(payout(8, false));
  const later = Date.now() + 25 * 60 * 60 * 1000;
  jest.spyOn(Date, "now").mockReturnValue(later);
  rerender(payout(4));
  await settle();
  expect(mockGet.mock.calls.length).toBeGreaterThan(read);
  expect(screen.getByRole("alert")).toHaveTextContent("$40.00 of $80.00 is paid");
  expect(button("Record payout").disabled).toBe(false); // it informs, it doesn't refuse
});

it("payout: answer lost, the page loaded again, pressed again: one payout", async () => {
  const load = () => {
    jest.resetModules(); // what a reload forgets
    process.env.RTL_SKIP_AUTO_CLEANUP = "true"; // it can't add its hook inside a test
    const rtl = require("@/test-utils/render") as typeof import("@/test-utils/render");
    const { RecordPayoutModal: Window } =
      require("@/app/(dashboard)/finance/commissions/_components/RecordPayoutModal") as {
        RecordPayoutModal: typeof RecordPayoutModal;
      };
    const view = rtl.renderWithProviders(<Window {...payout(8).props} />);
    return async (lose = false) => {
      loseNext = lose;
      await rtl.act(async () => {
        button("Record payout").click();
        await new Promise((r) => setTimeout(r, 20));
      });
      view.unmount();
    };
  };
  await load()(true);
  expect(papers).toHaveLength(1);
  await load()();
  expect(papers).toHaveLength(1);
  expect(saved()[0].title).toBe("Payout was already recorded");
  await load()(); // the outcome is known, so the next one is a new payout
  expect(papers).toHaveLength(2);
});

describe("doors with nothing to type", () => {
  const wrapper = ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
  );
  it("copy: answer lost and pressed again is one copy; once saved, a second copy can be made", async () => {
    const { result } = renderHook(() => useDuplicateInvoiceAction(), { wrapper });
    const copy = async (lose = false) => {
      loseNext = lose;
      act(() => result.current.duplicate(`inv-${n}`));
      await settle();
    };
    await copy(true);
    expect(JSON.stringify(mockToast.mock.calls)).toContain("Press Duplicate again");
    await copy();
    expect(papers).toHaveLength(1);
    expect(saved()).toHaveLength(1);
    await copy();
    expect(papers).toHaveLength(2);
  });

  it("convert: answer lost and pressed again is one invoice", async () => {
    const { result } = renderHook(() => useConvertEstimateToInvoice(), { wrapper });
    loseNext = true;
    await act(() => result.current.mutateAsync(`est-${n}`).catch(() => undefined));
    const again = await act(() => result.current.mutateAsync(`est-${n}`));
    expect(papers).toHaveLength(1);
    expect(again.id).toBe("p1");
  });
});
