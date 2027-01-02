import * as React from "react";
import { act, configure, fireEvent, waitFor } from "@testing-library/react";
import { createTestQueryClient, renderWithProviders, screen } from "@/test-utils/render";
import CreditNoteDetailPage from "@/app/(dashboard)/credit-notes/[id]/page";
import { CreditAmountPane } from "@/app/(dashboard)/credit-notes/_components/CreditAmountPane";
import { CreateEstimateModal } from "@/app/(dashboard)/estimates/EstimateFormModal";
import NewExpensePage from "@/app/(dashboard)/finance/expenses/new/page";
import { CreatePOModal } from "@/app/(dashboard)/inventory/_components/PurchaseOrdersCreateModal";
import { emptyPOLine } from "@/app/(dashboard)/inventory/_components/purchase-orders-shared";
import NewRecurringInvoicePage from "@/app/(dashboard)/invoices/recurring/new/page";
import {
  CreditNotePicker,
  type CreditSelection,
} from "@/app/(dashboard)/orders/_components/CreditNotePicker";
import { apiClient } from "@/lib/api-client";
import { useUnapplyCreditNote } from "@/lib/api/credit-notes";
import { forgetKey } from "@/lib/create-key";

/** W-3715, second part: the other pages that make a paper. Same rule as create-once-doors.test.tsx. */
type Body = {
  amount?: number;
  invoiceId?: string;
  customerId?: string;
  supplierId?: string;
  expenses?: (Body & { rowKey?: string })[];
};
type Paper = { id: string; url: string; text: string; body: Body };
const papers: Paper[] = [];
let byKey = new Map<string, Paper>();
let loseNext = false;
/** What the page gets in place of the answer: nothing, or the server's own failure. */
let lostAs: object = {};
/** The next request never arrives: nothing is saved. */
let dropNext = false;
/** The next request is refused before anything is saved. */
let refuseNext = false;
let asked = 0;
let answered = 0;
/** While set, the server has worked but its answer is still out. */
let out: Promise<void> | null = null;
/** The memo can't be read: that answer never comes. */
let stuck = false;
/** The memo can't be read: the server fails. */
let unread = false;
/** What a colleague did meanwhile on another device: uses made (newest first), and uses taken off. */
let theirs: { invoiceId: string; amount: number }[] = [];
const takenOff = new Set<string>();
/** The customer's open memos, as the list shows them. */
let listed: object[] = [];
/** A fresh use that the answer doesn't name. */
let unnamed = false;
const SAVED_ID: Record<string, string> = {
  "/credit-notes": "savedCreditNoteId",
  "/estimates": "savedEstimateId",
  "/recurring-invoices": "savedRecurringInvoiceId",
  "/inventory/purchase-orders": "savedPurchaseOrderId",
};
const OLD_CODE = /credit-notes|purchase-orders/;

/** One save, as #6222 answers it: the same key and body the first paper, another body 409, no key a new paper. */
function save(url: string, body: Body, key?: string) {
  const text = JSON.stringify(body);
  const first = key ? byKey.get(url + key) : undefined;
  if (first && first.text !== text) {
    const code = OLD_CODE.test(url) ? "IDEMPOTENCY_KEY_CONFLICT" : "CREATE_KEY_CONFLICT";
    const id = url.endsWith("/apply")
      ? { savedInvoiceId: first.body.invoiceId }
      : SAVED_ID[url] && { [SAVED_ID[url]]: first.id };
    throw { response: { status: 409, data: { code, ...id } } };
  }
  const paper = first ?? { id: `p${papers.length + 1}`, url, text, body };
  if (!first) papers.push(paper);
  if (key) byKey.set(url + key, paper);
  return { paper, replayed: !!first };
}
const mockPost = async (...a: Parameters<typeof answer>) => {
  asked += 1;
  return answer(...a).finally(async () => {
    await out;
    answered += 1;
  });
};
async function answer(url: string, body: Body, config?: { headers?: Record<string, string> }) {
  if (dropNext) {
    dropNext = false;
    throw Object.assign(new Error("Network Error"), { request: {} });
  }
  if (refuseNext) {
    refuseNext = false;
    throw { response: { status: 400, data: { message: "raw" } } };
  }
  if (url.endsWith("/unapply")) return { data: { customerId: "c1" } };
  let data: object;
  if (body.expenses) {
    const out = { created: 0, replayed: 0, errors: [] as string[], failed: [] as object[] };
    for (const { rowKey, ...row } of body.expenses)
      try {
        if (row.amount === 13) throw { response: { data: {} } };
        out[save(url, row, rowKey).replayed ? "replayed" : "created"] += 1;
      } catch (e) {
        const spent = (e as { response: { data: { code?: string } } }).response.data.code;
        out.errors.push("raw");
        out.failed.push({ rowKey, code: spent && "EXPENSE_KEY_CONFLICT" });
      }
    data = out;
  } else {
    const { paper, replayed } = save(url, body, config?.headers?.["Idempotency-Key"]);
    const names = { creditNoteNumber: `CM-${paper.id}`, estimateNumber: `EST-${paper.id}` };
    const row = { id: paper.id, customerId: "c1", status: "ISSUED", amount: body.amount };
    data = { ...row, ...names, amountUsed: 0, reason: "r", replayed };
    if (url.endsWith("/apply")) {
      // the invoice as it is now, with every use of the memo on it
      const on = papers.filter((p) => p.url === url && p.body.invoiceId === body.invoiceId);
      const payments = on.map((p) => ({
        creditNoteId: url.split("/")[2],
        status: takenOff.has(p.id) ? "VOID" : "COMPLETED",
      }));
      data = { id: body.invoiceId, customerId: "c1", payments: unnamed ? [] : payments };
    }
  }
  await new Promise((r) => setTimeout(r, 0));
  if (loseNext) {
    loseNext = false;
    throw Object.assign(new Error("Network Error"), lostAs);
  }
  return { data };
}
const MEMO = { creditNoteNumber: "CM-1", customerId: "c1", status: "ISSUED" };
let mockMemoId = "cn-1";
const open = (id: string) => ({
  ...{ id, invoiceNumber: `INV-${id}`, status: "SENT", balanceDue: 40 },
});
async function mockGet(url: string) {
  const paper = papers.find((p) => url.endsWith(`/${p.id}`));
  if (paper) return { data: { id: paper.id, amount: paper.body.amount, subtotal: 36 } };
  if (url.startsWith("/credit-notes/cn-")) {
    if (stuck) return new Promise<never>(() => {});
    if (unread) throw { response: { status: 500, data: {} } };
    const id = url.split("/")[2];
    const mine = papers.filter((p) => p.url.startsWith(`${url}/`));
    // newest first, as the server lists them; one that was taken off stays in the list
    const uses = [
      ...theirs.map((use, i) => ({ id: `their-${i}`, status: "LIVE", ...use })),
      ...[...mine].reverse().map((p) => ({
        ...{ id: p.id, invoiceId: p.body.invoiceId, amount: 40 },
        status: takenOff.has(p.id) ? "UNDONE" : "LIVE",
      })),
    ].map((u) => ({ ...u, invoiceNumber: `INV-${u.invoiceId}`, at: "2026-12-01T00:00:00.000Z" }));
    const dates = { createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
    return { data: { id, ...MEMO, ...dates, amount: 100, amountUsed: 0, reason: "r", uses } };
  }
  if (url === "/invoices") return { data: { data: [open("a"), open("b")] } };
  if (url.includes("expense-categories") || url.includes("categories"))
    return { data: [{ id: "fuel", name: "Acme Fuel" }] };
  if (url === "/credit-notes") return { data: { data: listed } };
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
const mockToast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast }),
}));
const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: mockPush, replace: jest.fn() }),
  usePathname: () => "/",
  useParams: () => ({ id: mockMemoId }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => true,
  useDeniedGroups: () => [],
}));
const ACME = { id: "c1", businessName: "Acme Foods", pricingTier: 3 };
const OTHER = { id: "c2", businessName: "Acme Market", pricingTier: 3 };
/** Whom the form is for. */
let mockCustomer = ACME;
jest.mock("@/lib/api/customers", () => ({
  ...jest.requireActual("@/lib/api/customers"),
  useCustomers: () => ({ data: { data: [mockCustomer] }, isLoading: false }),
  useCustomer: () => ({ data: mockCustomer, isLoading: false }),
  useCustomerPrices: () => ({ data: [], isLoading: false, refetch: jest.fn() }),
}));
const mockProduct = { id: "w", name: "Widget", sku: "W-1", pricePerUnit: 42, priceTier3: 36 };
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [{ ...mockProduct, isActive: true }] }, isLoading: false }),
}));
/** The template's own form has specs of its own; here it only hands the page what was typed. */
jest.mock("@/app/(dashboard)/invoices/recurring/_components/RecurringInvoiceForm", () => ({
  RecurringInvoiceForm: (props: { onSubmit: (dto: object) => void; isPending: boolean }) => {
    const [notes, setNotes] = jest.requireActual("react").useState("");
    return (
      <>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
        <button
          disabled={props.isPending}
          onClick={() => props.onSubmit({ customerId: mockCustomer.id, notes })}
        >
          Create template
        </button>
      </>
    );
  },
}));

const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const fill = (el: Element | null, value: string) =>
  fireEvent.change(el as HTMLElement, { target: { value } });
const box = () => document.querySelector("textarea");
const number = (i = 0) => document.querySelectorAll('input[type="number"]')[i];
/** All the page says, in messages and on itself. */
const words = () => JSON.stringify(mockToast.mock.calls) + document.body.textContent;
const LOST = () => expect(words()).toContain("it can't be saved twice");
/** Presses, and goes on when the server has answered every request and `until` holds: no fixed wait. */
const pressUntil = async (name: string, until: () => void, times = 1) => {
  await waitFor(() => expect(button(name)).toBeEnabled());
  const before = asked;
  const el = button(name);
  act(() => {
    for (let i = 0; i < times; i++) el.click();
  });
  await waitFor(() => {
    expect(asked).toBeGreaterThan(before);
    expect(answered).toBe(asked);
    until();
  });
};
/** Presses, and with `leave` the page is gone before the answer comes. */
const pressOnce = async (name: string, page: { unmount: () => void }, leave = true) => {
  let arrive = () => {};
  out = new Promise((r) => (arrive = r));
  const before = asked;
  act(() => button(name).click());
  await waitFor(() => expect(asked).toBeGreaterThan(before));
  if (leave) page.unmount();
  await act(async () => arrive());
  await waitFor(() => expect(answered).toBe(asked));
  await act(() => new Promise((r) => setTimeout(r, 50)));
};
const messages = () => mockToast.mock.calls.map(([t]) => t);
const saved = () => mockToast.mock.calls.map(([t]) => t).filter((t) => t.variant === "success");

const onChange = jest.fn();
const onCreated = jest.fn();
const done = jest.fn();

interface Door {
  name: string;
  el: () => React.ReactElement;
  ready: () => Promise<void> | void;
  button: string;
  /** Pressed before the button: the pane asks first. */
  first?: string;
  change: () => void;
  says: string;
  href: string;
  ok: () => number;
  /** The open form is changed to be for `mockCustomer`. */
  turn?: () => Promise<void> | void;
  /** What the changed form sends. */
  sends: RegExp;
  /** The title of the one message after the page was left and the answer lost. None: silent, as it always was. */
  left?: string;
  /** The message when a repeat finds the paper there. None: the page names no new paper. */
  again?: string;
}
const DOORS: Door[] = [
  {
    name: "credit memo on an order",
    el: () => <CreditNotePicker customerId={mockCustomer.id} value={[]} onChange={onChange} />,
    ready: () => {
      fireEvent.click(button("+ New credit memo"));
      fill(screen.getByPlaceholderText("0.00"), "40");
      fill(screen.getByPlaceholderText("e.g. Damaged goods"), "Broken");
    },
    button: "Create",
    change: () => fill(screen.getByPlaceholderText("0.00"), "45"),
    says: "The first try was saved: $40.00. Your change to $45.00 isn't in it.",
    href: "/credit-notes/p1",
    ok: () => onChange.mock.calls.length,
    sends: /"amount":45/,
  },
  {
    name: "credit memo form",
    el: () => (
      <CreditAmountPane customer={mockCustomer} invoiceId="" {...{ onCancel: done, onCreated }} />
    ),
    ready: () => {
      fill(screen.getByLabelText("Amount ($)"), "40");
      fill(box(), "Broken");
    },
    first: "Continue",
    button: "Give credit",
    change: () => fill(screen.getByLabelText("Amount ($)"), "45"),
    says: "The first try was saved: $40.00. Your change to $45.00 isn't in it.",
    href: "/credit-notes/p1",
    ok: () => onCreated.mock.calls.length,
    sends: /"amount":45/,
    again: "Credit memo CM-p1 was already saved",
  },
  {
    name: "apply a credit memo",
    el: () => <CreditNoteDetailPage />,
    ready: async () => {
      fireEvent.click((await screen.findAllByRole("button", { name: /^Apply to invoice/ }))[0]);
      fill(await screen.findByRole("combobox"), "a");
    },
    button: "Apply credit memo",
    change: () => fill(screen.getByRole("combobox"), "b"),
    says: "The first try was saved: $40.00 is on INV-a. Your change isn't in it.",
    href: "/invoices/a",
    ok: () => saved().length,
    sends: /"invoiceId":"b"/,
    left: "Failed to apply credit memo",
  },
  {
    name: "estimate",
    el: () => <CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={done} />,
    ready: async () => {
      fill(screen.getByPlaceholderText(/search customers/i), "Acme");
      fireEvent.click(await screen.findByText(mockCustomer.businessName));
      fill(screen.getByPlaceholderText(/search by name, sku/i), "Widget");
      fireEvent.click(await screen.findByText("Widget"));
    },
    button: "Create estimate",
    change: () => fill(screen.getByLabelText("Price for Widget"), "30"),
    says: "The first try was saved: $36.00. Your change to $30.00 isn't in it.",
    href: "/estimates/p1",
    ok: () => done.mock.calls.length,
    turn: async () => {
      const chosen = screen.getByText(/^Acme (Foods|Market)$/).parentElement;
      fireEvent.click(chosen?.parentElement?.querySelector("button") as HTMLElement);
      await DOORS[3].ready();
    },
    sends: /"unitPrice":30/,
    left: "Couldn't create the estimate",
    again: "Estimate EST-p1 was already saved",
  },
  {
    name: "purchase order",
    el: () => (
      <CreatePOModal
        suppliers={["c1", "c2"].map((id) => ({ id, name: `Acme ${id}`, isActive: true })) as never}
        products={[mockProduct] as never}
        defaultSupplierId={mockCustomer.id}
        initialLines={[{ ...emptyPOLine(), productId: "w", qty: "3", unitCost: "2" }]}
        onClose={done}
      />
    ),
    ready: () => undefined,
    button: "Create PO",
    change: () => fill(box(), "call first"),
    says: "The first try was saved. Your changes aren't in it.",
    href: "/purchase-orders/p1",
    ok: () => done.mock.calls.length,
    turn: () => void fill(document.querySelector("select"), mockCustomer.id),
    sends: /call first/,
    left: "Failed to create purchase order.",
    again: "Purchase order was already saved",
  },
  {
    name: "repeating invoice",
    el: () => <NewRecurringInvoicePage />,
    ready: () => undefined,
    button: "Create template",
    change: () => fill(box(), "call first"),
    says: "The first try was saved. Your changes aren't in it.",
    href: "/invoices/recurring/p1/edit",
    ok: () => saved().length,
    turn: () => undefined,
    sends: /call first/,
    left: "Failed to create template",
    again: "Recurring template was already saved",
  },
  {
    name: "several expenses",
    el: () => <NewExpensePage />,
    ready: async () => {
      fireEvent.click(button("Bulk add expenses"));
      await screen.findAllByRole("option", { name: "Acme Fuel" });
      fill(document.querySelector('input[type="date"]'), "2026-12-01");
      fill(document.querySelector("tbody select"), "fuel");
      fill(number(), "40");
    },
    button: "Save all",
    change: () => fill(number(), "45"),
    says: "Your first try was saved as an expense, so these changes weren't saved.",
    href: "/vendor-bills?tab=other",
    ok: () => mockPush.mock.calls.length,
    sends: /"amount":45/,
    left: "Failed to save expenses",
    again: "1 expense saved",
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  papers.length = 0;
  byKey = new Map();
  loseNext = dropNext = refuseNext = stuck = unread = unnamed = false;
  theirs = [];
  listed = [];
  takenOff.clear();
  mockMemoId = "cn-1";
  mockCustomer = ACME;
  out = null;
  lostAs = { request: {} };
  asked = answered = 0;
  for (const who of ["", ":c1", ":c2"])
    ["memo", "estimate", "po", "recurring"].forEach((what) => forgetKey(what + who));
  ["memo-apply:cn-1", "memo-apply:cn-2"].forEach(forgetKey);
});

describe.each(DOORS)("$name", (door) => {
  const press = async (until: () => void, times = 1) => {
    if (door.first) {
      await waitFor(() => expect(button(door.first as string)).toBeEnabled());
      act(() => button(door.first as string).click());
    }
    return pressUntil(door.button, until, times);
  };
  const lost = () => {
    loseNext = true;
    return press(LOST);
  };
  const done = () => expect(door.ok()).toBe(1);
  const start = async () => {
    const page = renderWithProviders(door.el());
    await door.ready();
    return page;
  };

  it.each([
    ["answer lost", { request: {} }],
    ["a 500 after the save", { response: { status: 500, data: {} } }],
  ])("%s, pressed again: one paper, success, and the page said it was safe", async (_, as) => {
    lostAs = as;
    await start();
    await lost();
    expect(papers).toHaveLength(1);
    expect(door.ok()).toBe(0);
    expect(words()).not.toContain("Refresh and check");
    await press(done);
    expect(papers).toHaveLength(1);
    if (door.again)
      expect(saved()).toEqual([
        expect.objectContaining({
          title: door.again,
          description: expect.stringMatching(/first try/),
        }),
      ]);
  });

  it("two fast presses: one paper, and success once", async () => {
    await start();
    await press(done, 2);
    expect(papers).toHaveLength(1);
    expect(mockToast.mock.calls.filter(([t]) => t.variant === "error")).toEqual([]);
  });

  it("changed while the answer is lost: says what was saved, and the next press saves", async () => {
    await start();
    await lost();
    door.change();
    await press(() => expect(screen.getByRole("alert")).toHaveTextContent(door.says));
    expect(papers).toHaveLength(1);
    expect(screen.getByRole("alert").querySelector("a")).toHaveAttribute("href", door.href);
    expect(mockToast).toHaveBeenCalledTimes(door.name.startsWith("credit memo") ? 0 : 1); // the lost answer's
    await press(done);
    expect(papers).toHaveLength(2);
  });

  it("changed, then two fast presses: the notice is seen before anything more is saved", async () => {
    await start();
    await lost();
    door.change();
    await press(() => expect(screen.getByRole("alert")).toHaveTextContent(door.says));
    for (const name of [door.first, door.button].filter(Boolean))
      act(() => screen.queryByRole("button", { name })?.click());
    await act(() => new Promise((r) => setTimeout(r, 100)));
    expect(papers).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent(door.says);
    await press(done);
    expect(papers).toHaveLength(2);
  });

  it("changed, then the page is left with the answer out: one message says it wasn't saved", async () => {
    const page = await start();
    await lost();
    door.change();
    mockToast.mockClear();
    if (door.first) act(() => button(door.first as string).click());
    await pressOnce(door.button, page);
    expect(papers).toHaveLength(1);
    expect(messages()).toEqual([
      expect.objectContaining({
        title: "Nothing new was saved",
        description: expect.stringMatching(/first try was saved/),
      }),
    ]);
  });

  it("nothing was saved, then the changed form is refused: the next press saves what it shows", async () => {
    await start();
    dropNext = true;
    await press(LOST);
    door.change();
    refuseNext = true;
    const toasts = mockToast.mock.calls.length;
    await press(() =>
      expect(
        mockToast.mock.calls.length > toasts ||
          !document.body.textContent?.includes("it can't be saved twice"),
      ).toBe(true),
    );
    expect(papers).toHaveLength(0);
    await press(done);
    expect(papers.map((p) => p.text)).toEqual([expect.stringMatching(door.sends)]);
  });
});

it.each(DOORS.filter((d) => d.left))(
  "$name, answer lost: one message, with the window still open and with the page left",
  async (door) => {
    for (const leave of [false, true]) {
      // the rows of several expenses hold their keys: once they are gone, pressing again is not safe
      const safe = !(leave && door.name === "several expenses");
      const says = safe ? "it can't be saved twice" : "Refresh and check";
      const one = [
        expect.objectContaining({ title: door.left, description: expect.stringContaining(says) }),
      ];
      mockToast.mockClear();
      const page = renderWithProviders(door.el());
      await door.ready();
      loseNext = true;
      await pressOnce(door.button, page, leave);
      expect(messages()).toEqual(one);
      page.unmount();
    }
  },
);

describe.each(DOORS.filter((d) => !["apply a credit memo", "several expenses"].includes(d.name)))(
  "$name, answer lost and the form left",
  (door) => {
    const press = async () => {
      if (door.first) act(() => button(door.first as string).click());
      await pressUntil(door.button, () => undefined);
    };
    const lostAndLeft = async () => {
      const page = renderWithProviders(door.el());
      await door.ready();
      loseNext = true;
      await press();
      page.unmount();
      expect(papers).toHaveLength(1);
    };

    it("then one for somebody else: saved with the first press, and no word of the other one", async () => {
      await lostAndLeft();
      mockCustomer = OTHER;
      renderWithProviders(door.el());
      await door.ready();
      await press();
      expect(papers).toHaveLength(2);
      expect(papers[1].text).toContain('"c2"');
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("then typed again the same: still one", async () => {
      await lostAndLeft();
      renderWithProviders(door.el());
      await door.ready();
      await press();
      expect(papers).toHaveLength(1);
      await waitFor(() => expect(door.ok()).toBe(1));
    });
  },
);

describe.each(DOORS.filter((d) => d.turn))("$name, changed to somebody else", (door) => {
  const press = () => pressUntil(door.button, () => undefined);
  const form = async (who: typeof ACME) => {
    mockCustomer = who;
    const page = renderWithProviders(door.el());
    await door.ready();
    return page;
  };
  const turn = async (who: typeof ACME) => {
    mockCustomer = who;
    await door.turn?.();
  };
  const onePaper = async (who: typeof ACME) => {
    expect(papers.map((p) => p.body.customerId ?? p.body.supplierId)).toEqual([who.id]);
    await waitFor(() => expect(door.ok()).toBe(1));
    expect(saved()).toEqual([expect.objectContaining({ title: door.again })]);
  };

  it("the first never arrives, the changed one is saved and its answer lost, typed again in a new form: one", async () => {
    const page = await form(ACME);
    dropNext = true;
    await press();
    await turn(OTHER);
    loseNext = true;
    await press();
    page.unmount();
    await form(OTHER);
    await press();
    await onePaper(OTHER);
  });

  it("saved and the answer lost, a new form never arrives and is changed to the first one: one", async () => {
    const page = await form(ACME);
    loseNext = true;
    await press();
    page.unmount();
    await form(OTHER);
    dropNext = true;
    await press();
    await turn(ACME);
    await press();
    await onePaper(ACME);
  });
});

describe("credit memo on an order: the lost one shows up in the list, then Create is pressed again", () => {
  const memo = (id: string, amount: number) => ({
    ...{ id, ...MEMO, creditNoteNumber: `CM-${id}`, amount, amountUsed: 0, reason: "r" },
  });
  let picked: CreditSelection[] = [];
  const Order = () => {
    const [value, setValue] = React.useState<CreditSelection[]>([]);
    picked = value;
    return <CreditNotePicker customerId="c1" value={value} onChange={setValue} />;
  };

  it.each([
    ["it is ticked", "p1", "", [{ creditNoteId: "p1" }], "−$11.00"],
    ["it is ticked for a part", "p1", "4", [{ creditNoteId: "p1", amount: 4 }], "−$4.00"],
    ["nothing is ticked", "", "", [{ creditNoteId: "p1" }], "−$11.00"],
    ["another is ticked", "o", "", [{ creditNoteId: "o" }, { creditNoteId: "p1" }], "−$16.00"],
  ])("%s: picked once", async (_, tick, part, selection, total) => {
    const queryClient = createTestQueryClient();
    listed = [memo("o", 5)];
    renderWithProviders(<Order />, { queryClient });
    await DOORS[0].ready();
    fill(screen.getByPlaceholderText("0.00"), "11");
    loseNext = true;
    await pressUntil("Create", LOST);
    listed = [memo("o", 5), memo("p1", 11)];
    await act(() => queryClient.invalidateQueries());
    const row = await screen.findByRole("checkbox", { name: /CM-p1/ });
    if (tick) fireEvent.click(tick === "p1" ? row : screen.getByRole("checkbox", { name: /CM-o/ }));
    if (part) fill(screen.getByPlaceholderText("up to remaining"), part);
    await pressUntil("Create", () => expect(button("+ New credit memo")).toBeInTheDocument());
    expect(papers).toHaveLength(1);
    const sum = screen.getByText("Credits to apply at invoicing").nextSibling?.textContent;
    expect({ picked, sum }).toEqual({ picked: selection, sum: total });
  });
});

it("estimate: the notice of the last one is gone when the window opens again", async () => {
  const door = DOORS[3];
  const modal = (isOpen: boolean) => (
    <CreateEstimateModal isOpen={isOpen} onClose={jest.fn()} onSuccess={done} />
  );
  const page = renderWithProviders(modal(true));
  await door.ready();
  loseNext = true;
  await pressUntil(door.button, LOST);
  door.change();
  await pressUntil(door.button, () =>
    expect(screen.getByRole("alert")).toHaveTextContent(door.says),
  );
  page.rerender(modal(false));
  page.rerender(modal(true));
  await waitFor(() => expect(button(door.button)).toBeInTheDocument());
  expect(screen.queryByText(/first try was saved/)).toBeNull();
});

it("several expenses, two rows changed after a lost answer: the message names the amounts that weren't saved", async () => {
  const page = renderWithProviders(<NewExpensePage />);
  await DOORS[6].ready();
  const row = document.querySelectorAll("tbody tr")[1];
  fill(row.querySelector('input[type="date"]'), "2026-12-02");
  fill(row.querySelector("select"), "fuel");
  fill(number(1), "14");
  loseNext = true;
  await pressUntil("Save all", LOST);
  fill(number(), "45");
  fill(number(1), "15");
  mockToast.mockClear();
  await pressOnce("Save all", page);
  expect(messages().map((t) => t.description)).toEqual([
    expect.stringContaining("Not saved: $45.00. Not saved: $15.00."),
  ]);
});

it("several expenses, one saved and one already saved before its change: left, the message doesn't say nothing was saved", async () => {
  const { ready } = DOORS[6];
  const page = renderWithProviders(<NewExpensePage />);
  await ready();
  loseNext = true;
  await pressUntil("Save all", LOST);
  fill(number(), "45");
  const row = document.querySelectorAll("tbody tr")[1];
  fill(row.querySelector('input[type="date"]'), "2026-12-02");
  fill(row.querySelector("select"), "fuel");
  fill(number(1), "14");
  mockToast.mockClear();
  await pressOnce("Save all", page);
  const titles = messages().map((t) => t.title);
  expect(titles.sort()).toEqual(["1 expense saved", "Not every row was saved"]);
});

describe("applying one credit memo more than once on purpose", () => {
  const apply = (until: () => void) => pressUntil("Apply credit memo", until);
  const pick = async (invoice: string) => {
    fireEvent.click((await screen.findAllByRole("button", { name: /^Apply to invoice/ }))[0]);
    fill(await screen.findByRole("combobox"), invoice);
  };

  it("in two parts, to two invoices and to the same one again: each is made", async () => {
    renderWithProviders(<CreditNoteDetailPage />);
    for (const invoice of ["a", "b", "b"]) {
      await pick(invoice);
      const before = saved().length;
      await apply(() => expect(saved()).toHaveLength(before + 1));
    }
    expect(papers.map((p) => p.body.invoiceId)).toEqual(["a", "b", "b"]);
    expect(saved()).toHaveLength(3);
  });

  /** Applied to INV-a, and the answer lost. */
  const lostOnA = async () => {
    const page = renderWithProviders(<CreditNoteDetailPage />);
    await pick("a");
    loseNext = true;
    await apply(LOST);
    return page;
  };
  const notice = (says: RegExp) =>
    apply(() => expect(screen.getByRole("alert")).toHaveTextContent(says));

  it("a colleague used the rest on another invoice: the notice names the first invoice and its own amount", async () => {
    await lostOnA();
    theirs = [{ invoiceId: "z", amount: 60 }];
    fill(screen.getByRole("combobox"), "b");
    await notice(/^The first try was saved: \$40\.00 is on INV-a\. Your change isn't in it\./);
    expect(screen.getByRole("alert").querySelector("a")).toHaveAttribute("href", "/invoices/a");
    await apply(() => expect(saved()).toHaveLength(1));
    expect(papers.map((p) => p.body.invoiceId)).toEqual(["a", "b"]);
  });

  it("a colleague took the first use off: the notice doesn't say that it is on the invoice", async () => {
    await lostOnA();
    takenOff.add("p1");
    theirs = [{ invoiceId: "z", amount: 60 }];
    fill(screen.getByRole("combobox"), "b");
    await notice(/^The first try was saved\. Your change isn't in it\.$/);
  });

  it("the memo can't be read again: the page and its window stay, and the notice comes without the amount", async () => {
    await lostOnA();
    fill(screen.getByRole("combobox"), "b");
    unread = true;
    await notice(/^The first try was saved\. Your change isn't in it\.$/);
    expect(document.body.textContent).not.toMatch(/not found/i);
    await waitFor(() => expect(button("Apply credit memo")).toBeEnabled());
  });

  it("a colleague took the use off, applied again to the same invoice: it is applied, not only said", async () => {
    await lostOnA();
    takenOff.add("p1");
    await apply(() => expect(saved()).toHaveLength(1));
    expect(papers.map((p) => p.body.invoiceId)).toEqual(["a", "a"]);
    expect(papers.filter((p) => !takenOff.has(p.id))).toHaveLength(1);
  });

  it("a first press whose answer names no use is sent once", async () => {
    unnamed = true;
    renderWithProviders(<CreditNoteDetailPage />);
    await pick("a");
    await apply(() => expect(saved()).toHaveLength(1));
    expect(papers).toHaveLength(1);
  });

  it("two memos of one customer: each is applied once, also when the first answer was lost", async () => {
    (await lostOnA()).unmount();
    for (const memo of ["cn-2", "cn-1"]) {
      mockMemoId = memo;
      const page = renderWithProviders(<CreditNoteDetailPage />);
      await pick("a");
      const before = saved().length;
      await apply(() => expect(saved()).toHaveLength(before + 1));
      page.unmount();
    }
    expect(papers.map((p) => p.url)).toEqual([
      "/credit-notes/cn-1/apply",
      "/credit-notes/cn-2/apply",
    ]);
  });

  it("the memo can't be read in 10 seconds: the notice comes without the amount, and the button is free", async () => {
    const real = window.setTimeout;
    configure({ asyncUtilTimeout: 9_000 }); // its own 10 seconds stay as they are
    window.setTimeout = ((f: () => void, ms?: number) => real(f, ms === 10_000 ? 20 : ms)) as never;
    renderWithProviders(<CreditNoteDetailPage />);
    await pick("a");
    loseNext = true;
    await apply(LOST);
    fill(screen.getByRole("combobox"), "b");
    stuck = true;
    await apply(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        /^The first try was saved\. Your change isn't in it\.$/,
      ),
    );
    await waitFor(() => expect(button("Apply credit memo")).toBeEnabled());
    window.setTimeout = real;
    configure({ asyncUtilTimeout: 10_000 });
  });

  it("answer lost, the use taken off, applied again: it is applied, not only said", async () => {
    let unapply!: ReturnType<typeof useUnapplyCreditNote>;
    const TakeOff = () => ((unapply = useUnapplyCreditNote()), null);
    renderWithProviders(
      <>
        <CreditNoteDetailPage />
        <TakeOff />
      </>,
    );
    await pick("a");
    loseNext = true;
    await apply(LOST);
    await act(async () => void (await unapply.mutateAsync({ id: "cn-1", invoiceId: "a" })));
    await apply(() => expect(saved()).toHaveLength(1));
    expect(papers).toHaveLength(2);
  });
});

it("several expenses: a repeat counts what the first try saved, and saves only what was missing", async () => {
  const { ready } = DOORS[6];
  renderWithProviders(<NewExpensePage />);
  await ready();
  const row = document.querySelectorAll("tbody tr")[1];
  fill(row.querySelector('input[type="date"]'), "2026-12-02");
  fill(row.querySelector("select"), "fuel");
  fill(number(1), "13"); // the server refuses this one
  const titles = () => mockToast.mock.calls.map(([t]) => t.title);
  await pressUntil("Save all", () => expect(titles()).toEqual(["1 expense saved", "1 row failed"]));
  fill(number(1), "14");
  mockToast.mockClear();
  await pressUntil("Save all", () => expect(titles()).toEqual(["2 expenses saved"]));
  expect(papers.map((p) => p.body.amount)).toEqual([40, 14]);
  expect(saved()[0].description).toBe("1 already saved by your first try.");
});

it("the unused second apply hook sends the key too", async () => {
  const { useApplyCreditNote } = jest.requireActual("@/lib/api/invoices");
  let hook!: ReturnType<typeof useApplyCreditNote>;
  const Probe = () => ((hook = useApplyCreditNote()), null);
  renderWithProviders(<Probe />, { queryClient: createTestQueryClient() });
  const post = jest.spyOn(apiClient, "post");
  await act(
    async () => void (await hook.mutateAsync({ creditNoteId: "cn-1", invoiceId: "a", amount: 5 })),
  );
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  expect(post.mock.calls[0][2]?.headers).toHaveProperty("Idempotency-Key");
});
