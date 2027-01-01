import * as React from "react";
import { act, fireEvent, waitFor } from "@testing-library/react";
import { createTestQueryClient, renderWithProviders, screen } from "@/test-utils/render";
import CreditNoteDetailPage from "@/app/(dashboard)/credit-notes/[id]/page";
import { CreditAmountPane } from "@/app/(dashboard)/credit-notes/_components/CreditAmountPane";
import { CreateEstimateModal } from "@/app/(dashboard)/estimates/EstimateFormModal";
import NewExpensePage from "@/app/(dashboard)/finance/expenses/new/page";
import { CreatePOModal } from "@/app/(dashboard)/inventory/_components/PurchaseOrdersCreateModal";
import { emptyPOLine } from "@/app/(dashboard)/inventory/_components/purchase-orders-shared";
import NewRecurringInvoicePage from "@/app/(dashboard)/invoices/recurring/new/page";
import { CreditNotePicker } from "@/app/(dashboard)/orders/_components/CreditNotePicker";
import { apiClient } from "@/lib/api-client";
import { useUnapplyCreditNote } from "@/lib/api/credit-notes";
import { forgetKey } from "@/lib/create-key";

/** W-3715, second part: the other pages that make a paper. Same rule as create-once-doors.test.tsx. */
type Body = { amount?: number; invoiceId?: string; expenses?: (Body & { rowKey?: string })[] };
type Paper = { id: string; url: string; text: string; body: Body };
const papers: Paper[] = [];
let byKey = new Map<string, Paper>();
let loseNext = false;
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
    const id = SAVED_ID[url] && { [SAVED_ID[url]]: first.id };
    throw { response: { status: 409, data: { code, ...id } } };
  }
  const paper = first ?? { id: `p${papers.length + 1}`, url, text, body };
  if (!first) papers.push(paper);
  if (key) byKey.set(url + key, paper);
  return { paper, replayed: !!first };
}
async function mockPost(url: string, body: Body, config?: { headers?: Record<string, string> }) {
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
  }
  await new Promise((r) => setTimeout(r, 0));
  if (loseNext) {
    loseNext = false;
    throw Object.assign(new Error("Network Error"), { request: {} });
  }
  return { data };
}
const MEMO = { id: "cn-1", creditNoteNumber: "CM-1", customerId: "c1", status: "ISSUED" };
const open = (id: string) => ({
  ...{ id, invoiceNumber: `INV-${id}`, status: "SENT", balanceDue: 40 },
});
async function mockGet(url: string) {
  const paper = papers.find((p) => url.endsWith(`/${p.id}`));
  if (paper) return { data: { id: paper.id, amount: paper.body.amount, subtotal: 36 } };
  if (url === "/credit-notes/cn-1") {
    const uses = papers.map((p) => ({
      ...{ id: p.id, invoiceId: p.body.invoiceId, invoiceNumber: `INV-${p.body.invoiceId}` },
      ...{ amount: 40, status: "LIVE", at: "2026-12-01T00:00:00.000Z" },
    }));
    const dates = { createdAt: "2026-12-01T00:00:00.000Z", updatedAt: "2026-12-01T00:00:00.000Z" };
    return { data: { ...MEMO, ...dates, amount: 100, amountUsed: 0, reason: "r", uses } };
  }
  if (url === "/invoices") return { data: { data: [open("a"), open("b")] } };
  if (url.includes("expense-categories") || url.includes("categories"))
    return { data: [{ id: "fuel", name: "Acme Fuel" }] };
  if (url === "/credit-notes") return { data: { data: [] } };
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
  useParams: () => ({ id: "cn-1" }),
  useSearchParams: () => new URLSearchParams(),
}));
jest.mock("@/lib/api/units-v2", () => ({ usePricesV2Enabled: () => false }));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  usePriceEditAllowed: () => true,
  useDeniedGroups: () => [],
}));
const mockCustomer = { id: "c1", businessName: "Acme Foods", pricingTier: 3 };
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
  RecurringInvoiceForm: ({ onSubmit }: { onSubmit: (dto: object) => void }) => {
    const [notes, setNotes] = jest.requireActual("react").useState("");
    return (
      <>
        <textarea value={notes} onChange={(e) => setNotes(e.target.value)} />
        <button onClick={() => onSubmit({ customerId: "c1", notes })}>Create template</button>
      </>
    );
  },
}));

const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
const button = (name: string) => screen.getByRole("button", { name }) as HTMLButtonElement;
const fill = (el: Element | null, value: string) =>
  fireEvent.change(el as HTMLElement, { target: { value } });
const box = () => document.querySelector("textarea");
const number = (i = 0) => document.querySelectorAll('input[type="number"]')[i];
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
}
const DOORS: Door[] = [
  {
    name: "credit memo on an order",
    el: () => <CreditNotePicker customerId="c1" value={[]} onChange={onChange} />,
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
  },
  {
    name: "estimate",
    el: () => <CreateEstimateModal isOpen onClose={jest.fn()} onSuccess={done} />,
    ready: async () => {
      fill(screen.getByPlaceholderText(/search customers/i), "Acme");
      fireEvent.click(await screen.findByText("Acme Foods"));
      fill(screen.getByPlaceholderText(/search by name, sku/i), "Widget");
      fireEvent.click(await screen.findByText("Widget"));
    },
    button: "Create estimate",
    change: () => fill(screen.getByLabelText("Price for Widget"), "30"),
    says: "The first try was saved: $36.00. Your change to $30.00 isn't in it.",
    href: "/estimates/p1",
    ok: () => done.mock.calls.length,
  },
  {
    name: "purchase order",
    el: () => (
      <CreatePOModal
        suppliers={[{ id: "s1", name: "Acme Supply", isActive: true }] as never}
        products={[mockProduct] as never}
        defaultSupplierId="s1"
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
  },
];

beforeEach(() => {
  jest.clearAllMocks();
  papers.length = 0;
  byKey = new Map();
  loseNext = false;
  ["memo", "memo-apply:cn-1", "estimate", "po", "recurring"].forEach(forgetKey);
});

describe.each(DOORS)("$name", (door) => {
  const press = async (lose = false, times = 1) => {
    loseNext = lose;
    if (door.first) act(() => button(door.first as string).click());
    const el = button(door.button);
    act(() => {
      for (let i = 0; i < times; i++) el.click();
    });
    await settle();
  };
  const start = async () => {
    renderWithProviders(door.el());
    await door.ready();
  };

  it("answer lost, pressed again: one paper, success, and the page said it was safe", async () => {
    await start();
    await press(true);
    expect(papers).toHaveLength(1);
    expect(door.ok()).toBe(0);
    const said = JSON.stringify(mockToast.mock.calls) + document.body.textContent;
    expect(said).toContain("it can't be saved twice");
    expect(said).not.toContain("Refresh and check");
    await press();
    expect(papers).toHaveLength(1);
    expect(door.ok()).toBe(1);
  });

  it("two fast presses: one paper, and success once", async () => {
    await start();
    await press(false, 2);
    expect(papers).toHaveLength(1);
    expect(door.ok()).toBe(1);
    expect(mockToast.mock.calls.filter(([t]) => t.variant === "error")).toEqual([]);
  });

  it("changed while the answer is lost: says what was saved, and the next press saves", async () => {
    await start();
    await press(true);
    door.change();
    await press();
    expect(papers).toHaveLength(1);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(door.says);
    expect(alert.querySelector("a")).toHaveAttribute("href", door.href);
    expect(mockToast).toHaveBeenCalledTimes(door.name.startsWith("credit memo") ? 0 : 1); // the lost answer's
    await press();
    expect(papers).toHaveLength(2);
    expect(door.ok()).toBe(1);
  });
});

describe("applying one credit memo more than once on purpose", () => {
  const apply = async (lose = false) => {
    loseNext = lose;
    act(() => button("Apply credit memo").click());
    await settle();
  };
  const pick = async (invoice: string) => {
    fireEvent.click((await screen.findAllByRole("button", { name: /^Apply to invoice/ }))[0]);
    fill(await screen.findByRole("combobox"), invoice);
  };

  it("in two parts, to two invoices and to the same one again: each is made", async () => {
    renderWithProviders(<CreditNoteDetailPage />);
    for (const invoice of ["a", "b", "b"]) {
      await pick(invoice);
      await apply();
    }
    expect(papers.map((p) => p.body.invoiceId)).toEqual(["a", "b", "b"]);
    expect(saved()).toHaveLength(3);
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
    await apply(true);
    await act(async () => void (await unapply.mutateAsync({ id: "cn-1", invoiceId: "a" })));
    await apply();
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
  const save = async () => {
    act(() => button("Save all").click());
    await settle();
  };
  await save();
  const titles = () => mockToast.mock.calls.map(([t]) => t.title);
  expect(titles()).toEqual(["1 expense saved", "1 row failed"]);
  fill(number(1), "14");
  mockToast.mockClear();
  await save();
  expect(papers.map((p) => p.body.amount)).toEqual([40, 14]);
  expect(titles()).toEqual(["2 expenses saved"]);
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
