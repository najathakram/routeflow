import * as React from "react";
import { act, fireEvent, renderHook, waitFor } from "@testing-library/react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { SplitInvoiceModal } from "@/app/(dashboard)/orders/_components/SplitInvoiceModal";
import { RecordPayoutModal } from "@/app/(dashboard)/finance/commissions/_components/RecordPayoutModal";
import { useConvertEstimateToInvoice } from "@/lib/api/estimates";
import { useDuplicateInvoice } from "@/lib/api/invoices";
import type { IdWithAck } from "@/lib/api/restriction-warning";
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
/** The paper is saved, but the step after it (issuing it) is refused. */
let refuseAfter = false;
/** The next request never arrives: nothing is saved. */
let dropNext = false;
/** The next request is refused, nothing is saved. */
let refuseNext = false;
/** Pieces the server still has to bill. */
let left = Infinity;
/** How long the page waits for what it reads. */
let readTakes = 0;

let asked = 0;
let answered = 0;
const mockPost = async (...a: Parameters<typeof answer>) => {
  asked += 1;
  return answer(...a).finally(() => (answered += 1));
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
/** The server of #6222: the same key and body answer the first paper, another body 409, no key a new paper each time. */
async function answer(url: string, body?: Sent, config?: { headers?: Record<string, string> }) {
  const key = config?.headers?.["Idempotency-Key"];
  const text = JSON.stringify(body);
  if (dropNext) {
    dropNext = false;
    throw Object.assign(new Error("Network Error"), { request: {} });
  }
  if (refuseNext) {
    refuseNext = false;
    throw { response: { status: 400, data: { message: "raw" } } };
  }
  const first = key ? byKey.get(key) : undefined;
  if (!first && (body?.items ?? []).some((i) => i.qty > left))
    throw { response: { status: 400, data: { message: "raw" } } };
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
  if (refuseAfter)
    throw { response: { status: 409, data: { code: "ISSUE_REFUSED", invoiceId: paper.id } } };
  // a repeat's own status is not to be trusted: it says Draft
  const row = {
    id: paper.id,
    amount: paper.sent.amount,
    invoiceNumber: `INV-${paper.id}`,
    status: "DRAFT",
  };
  return { data: { ...row, ...(first && { replayed: true, changedSince: !!touched }) } };
}
/** An invoice at $5 a piece, or the statement with its payouts. */
const mockGet = jest.fn(async (url: string) => {
  if (readTakes) await sleep(readTakes);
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
  refuseAfter = false;
  dropNext = false;
  left = Infinity;
  readTakes = 0;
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
/** Goes on when the server has answered every request and the page has said so, in a message or in the form. */
const said = async (go: () => void) => {
  const [asks, toasts, was] = [asked, mockToast.mock.calls.length, screen.queryByRole("alert")];
  act(go);
  await waitFor(() => {
    expect(asked).toBeGreaterThan(asks);
    expect(answered).toBe(asked);
    const now = screen.queryByRole("alert");
    expect(mockToast.mock.calls.length > toasts || (now && now !== was)).toBe(true);
  });
};
const press = async (name: string, lose = false, times = 1) => {
  await waitFor(() => expect(button(name)).toBeEnabled());
  loseNext = lose;
  await said(() => {
    for (let i = 0; i < times; i++) button(name).click();
  });
};
/** A press as the browser sends it: `detail` counts the clicks, a key gives 0. */
const click = (name: string, detail: number) => fireEvent.click(button(name), { detail });
const type = (el: HTMLElement, value: string) => {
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
    const text = JSON.stringify(mockToast.mock.calls);
    expect(text).toContain(`Press ${name} again`);
    expect(text).not.toContain("Refresh and check");
  });

  it("two fast presses: one paper, and success once", async () => {
    renderWithProviders(el(8));
    await press(name, false, 2);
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

  it.each([
    ["Enter twice", 0],
    ["a double click", 2],
  ])(
    "changed, then %s, the notice still being read: one paper, and a later press saves",
    async (_, detail) => {
      renderWithProviders(el(8));
      await press(name, true);
      type(input(), "7");
      await waitFor(() => expect(button(name)).toBeEnabled());
      readTakes = 120;
      click(name, Math.min(detail, 1));
      await act(() => sleep(200));
      click(name, detail);
      await act(() => sleep(200));
      expect(papers).toHaveLength(1);
      expect(screen.getByRole("alert")).toHaveTextContent("The first try was saved");
      await press(name);
      expect(papers).toHaveLength(2);
      expect(saved()).toHaveLength(1);
    },
  );

  it("the notice says to press again only once the button is active, and gives it the focus back", async () => {
    const { rerender } = renderWithProviders(el(8));
    await press(name, true);
    type(input(), "2");
    readTakes = 120;
    await waitFor(() => expect(button(name)).toBeEnabled());
    act(() => button(name).focus());
    click(name, 0);
    await act(() => sleep(60));
    expect(button(name)).toBeDisabled();
    act(() => screen.getByRole("dialog").focus()); // where a browser puts it; jsdom leaves it on the disabled button
    await act(() => sleep(200));
    rerender(el(4)); // the page has read it again: there is some left
    const again = `Press ${name} again to save it as another one.`;
    expect(screen.getByRole("alert")).not.toHaveTextContent(again);
    await waitFor(() => expect(button(name)).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent(again);
    expect(button(name)).toHaveFocus();
    rerender(el(0)); // nothing left: it would not be true
    expect(screen.getByRole("alert")).not.toHaveTextContent(again);
  });

  it("a plain refusal: the button is active again at once", async () => {
    renderWithProviders(el(8));
    refuseNext = true;
    act(() => button(name).click());
    await act(() => sleep(50));
    expect(answered).toBe(asked);
    expect(button(name)).toBeEnabled();
  });

  it.each([
    ["stayed", false],
    ["left before the answer is lost", true],
  ])("%s: one message, the right one", async (_, leave) => {
    const { rerender } = renderWithProviders(el(8));
    loseNext = true;
    act(() => button(name).click());
    if (leave) rerender(<p>another page</p>);
    await act(() => sleep(50));
    expect(mockToast.mock.calls.map(([t]) => t.title)).toEqual([
      door === "payout" ? "Payout not confirmed" : "Invoice not confirmed",
    ]);
  });

  it.each<[string, number, "another page" | "closed" | "opened again" | null]>([
    ["left at once", 0, "another page"],
    ["closed at once", 0, "closed"],
    ["left during the read", 60, "another page"],
    ["closed during the read", 60, "closed"],
    ["closed and opened again during the read", 60, "opened again"],
    ["nobody leaves", 60, null],
  ])("changed and pressed again, %s: said once", async (_, after, then) => {
    const { rerender } = renderWithProviders(el(8));
    await press(name, true);
    type(input(), "7");
    await waitFor(() => expect(button(name)).toBeEnabled());
    mockToast.mockClear();
    readTakes = 120;
    act(() => button(name).click());
    if (after) await act(() => sleep(after));
    if (then === "another page") rerender(<p>another page</p>);
    else if (then) rerender(el(8, false));
    if (then === "opened again") rerender(el(8));
    await act(() => sleep(250));
    expect(papers).toHaveLength(1);
    const inWindow = screen.queryAllByRole("alert");
    if (!then || then === "opened again") {
      expect(inWindow).toHaveLength(1);
      expect(inWindow[0]).toHaveTextContent("The first try was saved");
      expect(mockToast).not.toHaveBeenCalled();
      return;
    }
    expect(inWindow).toHaveLength(0);
    expect(mockToast.mock.calls.map(([t]) => t)).toEqual([
      {
        title: "Nothing new was saved",
        description: expect.stringMatching(/^The first try was saved.* in it\.$/),
        variant: "error",
      },
    ]);
  });

  it.each([
    ["the window closed 300 ms after the notice", 300, false, 1],
    ["the page left 300 ms after the notice", 300, true, 1],
    ["the window closed 700 ms after the notice", 700, false, 0],
    ["the page left 700 ms after the notice", 700, true, 0],
  ])("changed and pressed again, %s: messages", async (_, after, leave, count) => {
    const { rerender } = renderWithProviders(el(8));
    await press(name, true);
    type(input(), "7");
    await press(name);
    mockToast.mockClear();
    await act(() => sleep(after));
    rerender(leave ? <p>another page</p> : el(8, false));
    await act(() => sleep(700));
    const notSaved = {
      title: "Nothing new was saved",
      description: expect.stringMatching(/^The first try was saved: .* in it\.$/),
      variant: "error",
    };
    expect(mockToast.mock.calls.map(([t]) => t)).toEqual(count ? [notSaved] : []);
    expect(papers).toHaveLength(1);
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

it("split: answer lost, nothing left to bill, a wrong custom term: the button waits for the term", async () => {
  const { rerender } = renderWithProviders(split(8));
  await press("Create invoice", true);
  rerender(split(0));
  expect(button("Create invoice")).toBeEnabled();
  expect(screen.queryByText(/already been invoiced/)).toBeNull(); // the first try can still go
  expect(screen.queryByText("$0.00")).toBeNull();
  expect(screen.getByText("Invoice subtotal").nextSibling).toHaveTextContent("$40.00"); // as it was
  type(screen.getByLabelText("Terms"), "__custom__");
  const days = screen.getByLabelText("Number of days");
  type(days, "0");
  act(() => days.focus());
  act(() => days.blur());
  expect(button("Create invoice")).toBeDisabled();
});

it("split: nothing left to bill and no first try kept: both lines as always", () => {
  renderWithProviders(split(0));
  expect(screen.getByText(/already been invoiced/)).toBeInTheDocument();
  expect(screen.getByText("Invoice subtotal").nextSibling).toHaveTextContent("$0.00");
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

it("split with issue now: the draft is saved, the issue refused; the same split again is a second invoice", async () => {
  refuseAfter = true;
  const { rerender } = renderWithProviders(split(4));
  const issue = () => act(() => screen.getByRole("checkbox", { name: /Issue it now/ }).click());
  issue();
  await press("Create invoice", true); // the answer is lost too: still one paper
  await press("Create invoice");
  expect(papers).toHaveLength(1);
  expect(mockToast).toHaveBeenLastCalledWith(
    expect.objectContaining({ title: "Saved as a draft, not issued" }),
  );
  rerender(split(4, false)); // the page closes the window
  rerender(split(4));
  issue();
  await press("Create invoice");
  expect(papers.map((p) => p.sent.items?.[0].qty)).toEqual([4, 4]);
});

it("split: the answer lost, nothing saved, a colleague bills part: the next press but one bills what is left", async () => {
  const { rerender } = renderWithProviders(split(8));
  dropNext = true;
  await press("Create invoice");
  left = 3;
  rerender(split(3));
  await press("Create invoice"); // the first try as it was: refused
  expect(papers).toHaveLength(0);
  await press("Create invoice");
  expect(papers.map((p) => p.sent.items?.[0].qty)).toEqual([3]);
  expect(saved()).toHaveLength(1);
});

it("payout: a day after a lost answer the form reads the statement and shows what is paid", async () => {
  const { rerender } = renderWithProviders(payout(8));
  await press("Record payout", true);
  const read = mockGet.mock.calls.length;
  rerender(payout(8, false));
  const later = Date.now() + 25 * 60 * 60 * 1000;
  jest.spyOn(Date, "now").mockReturnValue(later);
  rerender(payout(4));
  await waitFor(() => expect(mockGet.mock.calls.length).toBeGreaterThan(read));
  expect(await screen.findByRole("alert")).toHaveTextContent("$40.00 of $80.00 is paid");
  expect(button("Record payout").disabled).toBe(false); // it informs, it doesn't refuse
});

it.each([
  ["", false, 1],
  [", and the statement can't be read: it saves, as every press does", true, 2],
])("payout: the window open for over a day, then pressed%s", async (_, unread, count) => {
  renderWithProviders(payout(8));
  await press("Record payout", true);
  const later = Date.now() + 25 * 60 * 60 * 1000;
  jest.spyOn(Date, "now").mockReturnValue(later);
  byKey.clear(); // the server forgets a key after a day
  if (unread) mockGet.mockRejectedValueOnce(new Error("offline"));
  act(() => button("Record payout").click());
  await act(() => sleep(50));
  expect(papers).toHaveLength(count);
  if (unread) return;
  expect(screen.getByRole("alert")).toHaveTextContent("$40.00 of $80.00 is paid");
  await press("Record payout");
  expect(papers).toHaveLength(2);
});

it("payout: open for over a day, pressed, closed during the read: says that nothing new was saved", async () => {
  const { rerender } = renderWithProviders(payout(8));
  await press("Record payout", true);
  const later = Date.now() + 25 * 60 * 60 * 1000;
  jest.spyOn(Date, "now").mockReturnValue(later);
  mockToast.mockClear();
  readTakes = 120;
  act(() => button("Record payout").click());
  rerender(payout(8, false));
  await act(() => sleep(200));
  expect(papers).toHaveLength(1);
  expect(mockToast.mock.calls.map(([t]) => t)).toEqual([
    {
      title: "Nothing new was saved",
      description:
        "An earlier payout wasn't confirmed. $40.00 of $80.00 is paid on this statement.",
      variant: "error",
    },
  ]);
});

it.each([
  ["closed before the notice", null, true],
  ["closed 300 ms after the notice", 300, true],
  ["closed 700 ms after the notice", 700, false],
])(
  "payout: changed, pressed again, %s: what the window says opened again",
  async (_, after, tells) => {
    const { rerender } = renderWithProviders(payout(8));
    await press("Record payout", true);
    type(screen.getByLabelText("Amount"), "30");
    if (after === null) {
      await waitFor(() => expect(button("Record payout")).toBeEnabled());
      readTakes = 60;
      act(() => button("Record payout").click());
      await act(() => sleep(20));
    } else {
      await press("Record payout");
      await act(() => sleep(after));
    }
    rerender(payout(4, false));
    await act(() => sleep(700));
    mockToast.mockClear();
    rerender(payout(4));
    if (tells) {
      const alert = screen.getByRole("alert");
      expect(alert).toHaveTextContent(
        "The first try was saved: $80.00. Your change to $30.00 isn't in it.",
      );
      expect(alert).not.toHaveTextContent("again"); // the form is filled in anew, "it" would be another amount
    } else expect(screen.queryByRole("alert")).toBeNull();
    rerender(payout(4, false));
    rerender(payout(4));
    expect(screen.queryByRole("alert")).toBeNull();
    expect(mockToast).not.toHaveBeenCalled();
    await press("Record payout"); // it informs, it doesn't refuse
    expect(papers).toHaveLength(2);
  },
);

it("payout: open for over a day, pressed, closed at once: opened again it says what is paid by then", async () => {
  const { rerender } = renderWithProviders(payout(8));
  await press("Record payout", true);
  const later = Date.now() + 25 * 60 * 60 * 1000;
  jest.spyOn(Date, "now").mockReturnValue(later);
  mockToast.mockClear();
  act(() => button("Record payout").click());
  await screen.findByRole("alert");
  rerender(payout(8, false));
  expect(mockToast).toHaveBeenCalledTimes(1);
  rerender(payout(2, false)); // another payout was recorded meanwhile
  rerender(payout(2));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "An earlier payout wasn't confirmed. $60.00 of $80.00 is paid on this statement.",
  );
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
      const toasts = mockToast.mock.calls.length;
      rtl.act(() => button("Record payout").click());
      await rtl.waitFor(() => expect(mockToast.mock.calls.length).toBeGreaterThan(toasts));
      view.unmount();
    };
  };
  await load()(true);
  expect(papers).toHaveLength(1);
  await load()();
  expect(papers).toHaveLength(1);
  expect(saved()[0]).toMatchObject({
    title: "Payout was already recorded",
    description:
      "Your first try saved $80.00. Nothing new was recorded now. To pay more, record another payout.",
  });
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
      await said(() => result.current.duplicate(`inv-${n}`));
    };
    await copy(true);
    expect(JSON.stringify(mockToast.mock.calls)).toContain("Press Duplicate again");
    await copy();
    expect(papers).toHaveLength(1);
    expect(saved()).toHaveLength(1);
    await copy();
    expect(papers).toHaveLength(2);
  });

  it.each<[string, () => { mutateAsync: (id: string) => Promise<unknown> }]>([
    ["copy", useDuplicateInvoice],
    ["convert", useConvertEstimateToInvoice],
  ])("%s: saved, but a later step is refused: the next press is a new one", async (_, useDoor) => {
    const { result } = renderHook(() => useDoor(), { wrapper });
    const go = () => act(() => result.current.mutateAsync(`kept-${n}`).catch(() => undefined));
    refuseAfter = true;
    await go();
    refuseAfter = false;
    await go();
    expect(papers).toHaveLength(2);
  });

  it.each<[string, string, () => (id: string) => void]>([
    ["copy", "Copy not confirmed", () => useDuplicateInvoiceAction().duplicate],
    ["convert", "Invoice not confirmed", () => useConvertEstimateToInvoice().mutate],
  ])(
    "%s: left before the answer is lost: one message, the right one",
    async (_, title, useDoor) => {
      const { result, unmount } = renderHook(() => useDoor(), { wrapper });
      loseNext = true;
      act(() => result.current(`left-${n}`));
      unmount();
      await act(() => sleep(50));
      expect(mockToast.mock.calls.map(([t]) => t.title)).toEqual([title]);
    },
  );

  it.each<[string, () => { mutateAsync: (v: IdWithAck) => Promise<unknown> }]>([
    ["copy", useDuplicateInvoice],
    ["convert", useConvertEstimateToInvoice],
  ])(
    "%s: refused for another body after the page was left: the app says it",
    async (_, useDoor) => {
      const { result, unmount } = renderHook(() => useDoor(), { wrapper });
      const id = `ack-${n}`;
      loseNext = true;
      await act(() => result.current.mutateAsync(id).catch(() => undefined));
      mockToast.mockClear();
      const asks = asked;
      act(() => {
        result.current
          .mutateAsync({ id, restrictionOverrides: [], warningHash: "rw1:abc" })
          .catch(() => undefined);
      });
      unmount();
      await act(() => sleep(50));
      expect(asked).toBe(asks + 1);
      expect(papers).toHaveLength(1);
      expect(mockToast).not.toHaveBeenCalled(); // app/providers.tsx does; a second message would be one too many
    },
  );

  it("convert: answer lost and pressed again is one invoice", async () => {
    const { result } = renderHook(() => useConvertEstimateToInvoice(), { wrapper });
    loseNext = true;
    await act(() => result.current.mutateAsync(`est-${n}`).catch(() => undefined));
    const again = await act(() => result.current.mutateAsync(`est-${n}`));
    expect(papers).toHaveLength(1);
    expect(again.id).toBe("p1");
  });
});
