import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { invoiceDraftKey } from "@/lib/invoice-draft-storage";
import { INVOICE_REPLAY_TARGET_REMOVED_COPY } from "@routeflow/types/sale-attempt";
import NewInvoicePage from "./page";
import { queryClientWithGlobalErrorToast } from "@/test-utils/global-error-toast";

/**
 * W-2762 + W-2754: an invoice can be saved while the answer is lost. The create key lives in the stored draft, so a
 * reload + Restore resends it; the page says what it knows (unconfirmed, or already saved). Real create hook and draft.
 */

window.HTMLElement.prototype.scrollIntoView = jest.fn();

const UNCONFIRMED =
  "We couldn't confirm that your invoice was saved. Press Save again. It won't be made twice.";
const REPLAYED = "Your earlier invoice had already been saved. No second invoice was made.";
const CHANGED =
  "Your earlier invoice was already saved and has been updated since. Here is the latest.";
const REPLACED = "Your earlier invoice was voided or deleted, so this is a new one.";

const mockPush = jest.fn();
jest.mock("next/navigation", () => ({
  useRouter: () => ({ push: (...a: unknown[]) => mockPush(...a) }),
}));
jest.mock("@/lib/auth-context", () => ({
  ...jest.requireActual("@/lib/auth-context"),
  useAuth: () => ({
    user: { id: "user-1", role: "SUPER_ADMIN", tenantSlug: "acme" },
    isAuthenticated: true,
    isLoading: false,
  }),
}));

let mockToastSeq = 0;
const mockToast = jest.fn((_t: unknown) => `t-${++mockToastSeq}`);
const mockDismiss = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast: mockToast, dismiss: mockDismiss }),
}));

jest.mock("@/lib/api/customers", () => ({
  useCustomers: () => ({
    data: {
      data: [
        { id: "cust-1", businessName: "Acme Co" },
        { id: "cust-2", businessName: "Acme Beta" },
        { id: "cust-3", businessName: "Acme Gamma", defaultDepositPercent: 20 },
      ],
    },
  }),
  useCustomerPrices: () => ({ data: [] }),
}));
jest.mock("@/lib/api/products", () => ({
  ...jest.requireActual("@/lib/api/products"),
  useProducts: () => ({ data: { data: [] } }),
  useCreateProduct: () => ({ mutate: jest.fn(), mutateAsync: jest.fn(), isPending: false }),
}));

const mockPost = jest.fn();
const mockPatch = jest.fn();
const mockGet = jest.fn();
jest.mock("@/lib/api-client", () => ({
  apiClient: {
    get: (url: string) => mockGet(url),
    post: (...a: unknown[]) => mockPost(...a),
    patch: (...a: unknown[]) => mockPatch(...a),
    delete: jest.fn(),
  },
}));

let mockRealUpdate = false;
const mockUpdateStub = () => ({
  mutate: jest.fn((_v: unknown, o: { onSuccess?: () => unknown }) => o.onSuccess?.()),
  mutateAsync: jest.fn().mockResolvedValue({}),
  isPending: false,
});
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useUpdateInvoice: (...a: unknown[]) =>
    mockRealUpdate
      ? jest.requireActual("@/lib/api/invoices").useUpdateInvoice(...a)
      : mockUpdateStub(),
  useCreateInvoiceFromOrder: () => ({ mutate: jest.fn(), isPending: false }),
  useInvoiceSettings: () => ({ data: undefined }),
}));
const mockCreateSale = jest.fn();
jest.mock("@/lib/api/orders", () => ({
  ...jest.requireActual("@/lib/api/orders"),
  useCreateSale: () => ({ mutate: mockCreateSale, isPending: false }),
  useUninvoicedOrders: () => ({ orders: [], isLoading: false }),
}));
jest.mock("@/lib/api/margin", () => ({
  useMarginConfig: () => ({ data: undefined }),
  floorForCategory: () => null,
}));
jest.mock("@/lib/api/tracked-categories", () => ({
  useTrackedCategories: () => ({ data: [] }),
}));
let capturedOnScan: ((code: string) => void) | undefined;
jest.mock("@/components/BarcodeScannerButton", () => ({
  BarcodeScannerButton: (props: { onScan: (code: string) => void }) => {
    capturedOnScan = props.onScan;
    return null;
  },
}));
jest.mock("@/components/InlineCreateProductModal", () => ({
  InlineCreateProductModal: () => null,
}));

const KEY = invoiceDraftKey("acme", "user-1")!;
const storedKey = () => JSON.parse(window.localStorage.getItem(KEY) ?? "null")?.data?.submitKey;
const creates = () => mockPost.mock.calls.filter((c) => c[0] === "/invoices");
const bodyOf = (n: number) => creates()[n]?.[1];
const keyOf = (n: number) => creates()[n]?.[2]?.headers?.["Idempotency-Key"];
const toasts = () => mockToast.mock.calls.map((c) => c[0] as Record<string, any>);
const said = (title: string) => toasts().filter((t) => t.title === title);
const fail = (status?: number, data: object = {}) =>
  status ? { response: { status, data } } : new Error("Network Error");

const SAVE = /save as draft/i;
const BUTTONS: Array<[string, RegExp]> = [
  ["Save as draft", SAVE],
  ["Save and send", /save and send/i],
  ["Preview", /^preview$/i],
  ["Download", /^download$/i],
];

async function open(
  basis: RegExp = /^fee or correction \(no products\)$/i,
  customer = "Acme Co",
  app?: jest.Mock,
) {
  const user = userEvent.setup();
  const view = renderWithProviders(
    <NewInvoicePage />,
    app && { queryClient: queryClientWithGlobalErrorToast(app) },
  );
  await user.click(await screen.findByRole("button", { name: basis }));
  await user.click(screen.getByPlaceholderText(/search customers/i));
  await user.click(await screen.findByText(customer));
  capturedOnScan!("012345678905");
  await screen.findByDisplayValue("Widget");
  return { user, view };
}
async function reload(view: ReturnType<typeof renderWithProviders>) {
  view.unmount();
  const user = userEvent.setup();
  renderWithProviders(<NewInvoicePage />);
  await user.click(await screen.findByRole("button", { name: "Restore" }));
  await screen.findByDisplayValue("Widget");
  return user;
}
const press = (user: ReturnType<typeof userEvent.setup>, name: RegExp) =>
  user.click(screen.getByRole("button", { name }));

beforeEach(() => {
  jest.clearAllMocks();
  mockToastSeq = 0;
  capturedOnScan = undefined;
  window.localStorage.clear();
  mockPost.mockResolvedValue({ data: { id: "inv-1", invoiceNumber: "INV-1" } });
  mockGet.mockImplementation((url: string) =>
    Promise.resolve({
      data: url.startsWith("/products/barcode/")
        ? { id: "prod-1", name: "Widget", pricePerUnit: "9.99" }
        : url === "/settings"
          ? { timezone: "America/New_York" }
          : {},
    }),
  );
});

describe("W-2762: the create key survives a lost answer", () => {
  type User = ReturnType<typeof userEvent.setup>;
  const typeThenClear = (placeholder: RegExp) => async (user: User) => {
    await user.type(screen.getByPlaceholderText(placeholder), "x");
    await user.clear(screen.getByPlaceholderText(placeholder));
  };
  // The server compares the whole body: a restored form that sends another one is refused, not recognized.
  it.each<[string, string, (user: User) => Promise<unknown>]>([
    ["no deposit", "Acme Co", async () => undefined],
    ["the customer's deposit", "Acme Gamma", async () => undefined],
    [
      "a deposit taken off",
      "Acme Gamma",
      (user) => user.click(screen.getByRole("button", { name: /remove deposit/i })),
    ],
    ["notes typed and deleted", "Acme Co", typeThenClear(/any notes visible/i)],
    ["terms typed and deleted", "Acme Co", typeThenClear(/terms and conditions for/i)],
  ])("reload while out, Restore, Save: the same key and body (%s)", async (_n, customer, edit) => {
    mockPost.mockReturnValueOnce(new Promise(() => {}));
    const { user, view } = await open(undefined, customer);
    await edit(user);
    await press(user, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(1));
    expect(storedKey()).toBe(keyOf(0));
    const again = await reload(view);
    await press(again, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(2));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(bodyOf(1)).toEqual(bodyOf(0));
    expect(JSON.stringify(bodyOf(1))).toBe(JSON.stringify(bodyOf(0))); // null and a missing field are not the same
  });

  it.each<[string, () => unknown]>([
    ["refused", () => fail(400, { message: "no" })],
    ["lost", () => fail()],
  ])(
    "%s, reload, Restore, a customer with a default deposit: none shown, so null is sent",
    async (_n, error) => {
      mockPost.mockRejectedValueOnce(error());
      const { user, view } = await open();
      await press(user, /save and send/i);
      await waitFor(() => expect(creates()).toHaveLength(1));
      expect(bodyOf(0)).not.toHaveProperty("depositPercent");
      const again = await reload(view);
      await again.click(screen.getByTitle("Remove customer"));
      await again.click(screen.getByPlaceholderText(/search customers/i));
      await again.click(await screen.findByText("Acme Gamma")); // 20%
      expect(screen.queryByText("Deposit %")).not.toBeInTheDocument();
      await press(again, /save and send/i);
      await waitFor(() => expect(creates()).toHaveLength(2));
      expect(bodyOf(1)).toMatchObject({ customerId: "cust-3", depositPercent: null });
    },
  );

  it("told 'already saved', Open invoice, back, Restore, Save: a new key, never refused again", async () => {
    mockPost
      .mockRejectedValueOnce(fail())
      .mockRejectedValueOnce(fail(409, { code: "INVOICE_CREATE_KEY_CONFLICT" }));
    const { user, view } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    await user.type(screen.getByDisplayValue("Widget"), " two");
    await press(user, SAVE);
    await waitFor(() => expect(said("Invoice already saved")).toHaveLength(1));
    expect(window.localStorage.getItem(KEY)).toContain("Widget two");
    expect(storedKey()).toBeUndefined();
    view.unmount();
    const again = userEvent.setup();
    renderWithProviders(<NewInvoicePage />);
    await again.click(await screen.findByRole("button", { name: "Restore" }));
    await screen.findByDisplayValue("Widget two");
    await press(again, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(3));
    expect(keyOf(2)).toEqual(expect.any(String));
    expect(keyOf(2)).not.toBe(keyOf(0));
  });

  it("the answer comes after the person left the page: nobody was told, so the draft keeps its key", async () => {
    let answer!: (v: unknown) => void;
    mockPost.mockReturnValueOnce(new Promise((done) => (answer = done)));
    const { user, view } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(1));
    view.unmount();
    await act(async () => answer({ data: { id: "inv-1", invoiceNumber: "INV-1" } }));
    expect(storedKey()).toBe(keyOf(0));
  });

  it("lost answer, edit, told the earlier one was saved, Save again: a new invoice, never a dead end", async () => {
    mockPost
      .mockRejectedValueOnce(fail())
      .mockRejectedValueOnce(fail(409, { code: "INVOICE_CREATE_KEY_CONFLICT" }));
    const { user } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    await user.type(screen.getByDisplayValue("Widget"), " two");
    await press(user, SAVE);
    await waitFor(() => expect(said("Invoice already saved")).toHaveLength(1));
    await press(user, SAVE);
    await waitFor(() => expect(creates()).toHaveLength(3));
    expect(keyOf(1)).toBe(keyOf(0));
    expect(keyOf(2)).not.toBe(keyOf(0));
    await waitFor(() => expect(said("Draft saved")).toHaveLength(1));
  });

  it.each(BUTTONS)(
    "%s: lost answer, that invoice deleted, Save: one press saves under a new key",
    async (_n, button) => {
      mockPost
        .mockRejectedValueOnce(fail())
        .mockRejectedValueOnce(fail(410, { code: "INVOICE_REPLAY_TARGET_REMOVED" }));
      const { user, view } = await open();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
      const again = await reload(view);
      mockToast.mockClear();
      await press(again, button);
      await waitFor(() => expect(creates()).toHaveLength(3));
      expect(keyOf(1)).toBe(keyOf(0));
      expect(keyOf(2)).not.toBe(keyOf(0));
      expect(JSON.stringify(toasts())).not.toContain(INVOICE_REPLAY_TARGET_REMOVED_COPY);
      await waitFor(() => expect(said(REPLACED)).toHaveLength(1));
      if (button === SAVE) await waitFor(() => expect(said("Draft saved")).toHaveLength(1));
    },
  );

  it.each(
    BUTTONS.flatMap(([n, b]) => [
      [n, "no answer", b, undefined],
      [n, "a 500", b, 500],
    ]) as Array<[string, string, RegExp, number | undefined]>,
  )(
    "%s with %s: the one message, stays, closes on the next press",
    async (_n, _w, button, code) => {
      mockPost.mockRejectedValue(fail(code));
      const { user } = await open();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
      expect(toasts()).toHaveLength(1);
      expect(said(UNCONFIRMED)[0].duration).toBe(Infinity);
      expect(mockDismiss).not.toHaveBeenCalled();
      await press(user, button);
      await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(2));
      expect(mockDismiss.mock.calls).toEqual([["t-1"]]);
    },
  );

  it("every message sits above the action bar, and above its open menu; leaving takes the offset away", async () => {
    const heights: Record<string, number> = { "invoice-action-bar": 96, menu: 184 };
    const offsetHeight = jest
      .spyOn(HTMLElement.prototype, "offsetHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return heights[this.dataset.testid ?? this.getAttribute("role") ?? ""] ?? 0;
      });
    const inset = () => document.documentElement.style.getPropertyValue("--toast-bottom-inset");
    try {
      const { user, view } = await open();
      expect(inset()).toBe("108px"); // the bar + a 12 px gap
      await user.click(screen.getByRole("button", { name: "More actions" }));
      expect(await screen.findByRole("menu")).toBeInTheDocument();
      expect(inset()).toBe("292px");
      await user.keyboard("{Escape}");
      await waitFor(() => expect(inset()).toBe("108px"));
      view.unmount();
      expect(inset()).toBe("");
    } finally {
      offsetHeight.mockRestore();
    }
  });

  it("leaving the page closes the message", async () => {
    mockPost.mockRejectedValue(fail(500));
    const { user, view } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    view.unmount();
    expect(mockDismiss.mock.calls).toEqual([["t-1"]]);
  });

  it("a 400 keeps today's words", async () => {
    mockPost.mockRejectedValue(fail(400));
    const { user } = await open();
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to create invoice")).toHaveLength(1));
    expect(said("Failed to create invoice")[0].description).toBe(
      "Please check your inputs and try again.",
    );
    expect(said(UNCONFIRMED)).toHaveLength(0);
  });

  it.each([
    ["Preview", /^preview$/i, "Couldn't build preview"],
    ["Download", /^download$/i, "Couldn't generate PDF"],
  ])("%s: a PDF read that fails after a good create keeps today's words", async (_n, b, title) => {
    mockPost.mockResolvedValue({ data: { id: "inv-1", updatedAt: "T" } });
    const { user } = await open();
    mockGet.mockRejectedValue(fail(500));
    await press(user, b);
    await waitFor(() => expect(said(title)).toHaveLength(1));
    expect(said(UNCONFIRMED)).toHaveLength(0);
  });

  it.each(BUTTONS)("%s answered by a replay says no second invoice was made", async (_n, b) => {
    mockPost.mockResolvedValue({ data: { id: "inv-1", invoiceNumber: "INV-1", replayed: true } });
    const { user } = await open();
    await press(user, b);
    await waitFor(() => expect(said(REPLAYED)).toHaveLength(1));
    expect(said("Draft saved")).toHaveLength(0);
    expect(said("Invoice sent")).toHaveLength(0);
  });

  it("customer switch: the fresh create has a new key and says a replay", async () => {
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith("/change-customer"))
        return Promise.reject(fail(409, { code: "CHANGE_CUSTOMER_OFF" }));
      const first = creates().length === 1;
      return Promise.resolve({ data: { id: first ? "a" : "b", replayed: !first } });
    });
    const { user } = await open();
    await press(user, /^preview$/i);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/a/pdf"));
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Beta"));
    await press(user, SAVE);
    await waitFor(() => expect(said(REPLAYED)).toHaveLength(1));
    expect(keyOf(1)).toEqual(expect.any(String));
    expect(keyOf(1)).not.toBe(keyOf(0));
  });

  // Save and send never gets the flag: the send itself moves the time.
  it.each(BUTTONS.filter(([n]) => n !== "Save and send"))(
    "W-3358: %s answered by an invoice saved again since: it is opened, never saved over",
    async (_n, b) => {
      mockPost.mockResolvedValue({ data: { id: "inv-1", replayed: true, changedSince: true } });
      const { user } = await open();
      await press(user, b);
      await waitFor(() => expect(mockPush.mock.calls).toEqual([["/invoices/inv-1"]]));
      expect(toasts().map((t) => t.title)).toEqual([CHANGED]);
      expect(mockGet).not.toHaveBeenCalledWith("/invoices/inv-1/pdf");
      expect(window.localStorage.getItem(KEY)).toBeNull(); // else a restore would make a second one
    },
  );

  it("W-3358: customer switch: the fresh invoice was saved again since: opened, never saved over", async () => {
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith("/change-customer"))
        return Promise.reject(fail(409, { code: "CHANGE_CUSTOMER_OFF" }));
      const again = creates().length > 1;
      return Promise.resolve({
        data: again ? { id: "b", replayed: true, changedSince: true } : { id: "a" },
      });
    });
    const { user } = await open();
    await press(user, /^preview$/i);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/a/pdf"));
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Beta"));
    mockToast.mockClear();
    await press(user, SAVE);
    await waitFor(() => expect(mockPush.mock.calls).toEqual([["/invoices/b"]]));
    expect(toasts().map((t) => t.title)).toEqual([CHANGED]);
  });

  it("customer switch: the fresh create loses its answer; one message, and Save again resends key and body", async () => {
    let lost = true;
    mockPost.mockImplementation((url: string) => {
      if (url.endsWith("/change-customer"))
        return Promise.reject(fail(409, { code: "CHANGE_CUSTOMER_OFF" }));
      if (creates().length === 1) return Promise.resolve({ data: { id: "a" } });
      if (!lost) return Promise.resolve({ data: { id: "b", replayed: true } });
      lost = false;
      return Promise.reject(fail());
    });
    const { user } = await open();
    await press(user, /^preview$/i);
    await waitFor(() => expect(mockGet).toHaveBeenCalledWith("/invoices/a/pdf"));
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Beta"));
    mockToast.mockClear();
    await press(user, SAVE);
    await waitFor(() => expect(said(UNCONFIRMED)).toHaveLength(1));
    expect(toasts()).toHaveLength(1);
    await press(user, SAVE);
    await waitFor(() => expect(said(REPLAYED)).toHaveLength(1));
    expect(creates()).toHaveLength(3);
    expect(keyOf(2)).toBe(keyOf(1));
    expect(bodyOf(2)).toEqual(bodyOf(1));
  });

  // /orders/sell compares products and counts only: the old key would open the first sale at its old prices.
  it("New sale is as before: its key is not kept in the draft, so Restore sends a new one", async () => {
    const { user, view } = await open(/^new invoice/i);
    await press(user, /issue invoice/i);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(1));
    window.dispatchEvent(new Event("pagehide")); // a real reload writes the draft
    expect(window.localStorage.getItem(KEY)).toContain("Widget");
    expect(storedKey()).toBeUndefined();
    const again = await reload(view);
    await press(again, /issue invoice/i);
    await waitFor(() => expect(mockCreateSale).toHaveBeenCalledTimes(2));
    const [first, second] = mockCreateSale.mock.calls.map((c) => c[0].idempotencyKey);
    expect(second).toEqual(expect.any(String));
    expect(second).not.toBe(first);
  });
});

describe("W-2977: a draft's save answer is lost", () => {
  const LOST = "Your changes may already be saved. Open the invoice to check.";
  const STALE = "This save didn't go through. An earlier one may have. Open the invoice to check.";
  const app = jest.fn();
  const stale = () => fail(409, { code: "INVOICE_STALE" });
  const movedStale = () => fail(409, { code: "INVOICE_CUSTOMER_MOVE_REFUSED", reason: "STALE" });
  /** The move answers in turn; a create always works. */
  const moves = (...errors: unknown[]) =>
    mockPost.mockImplementation((url: string) =>
      url.endsWith("/change-customer")
        ? Promise.reject(errors.shift())
        : Promise.resolve({ data: { id: "inv-2" } }),
    );
  beforeEach(() => {
    mockPatch.mockReset(); // a case that fails must not leave its answer queued for the next
    mockRealUpdate = true;
  });
  afterEach(() => {
    mockRealUpdate = false;
  });
  /** A draft on screen: Preview made it, its PDF failed. */
  async function draftOpen() {
    const { user } = await open(undefined, "Acme Co", app);
    mockGet.mockRejectedValue(fail(500));
    await press(user, /^preview$/i);
    await waitFor(() => expect(said("Couldn't build preview")).toHaveLength(1));
    mockToast.mockClear();
    app.mockClear();
    return user;
  }
  type User = Awaited<ReturnType<typeof draftOpen>>;
  async function pickBeta(user: User) {
    await user.click(screen.getByTitle("Remove customer"));
    await user.click(screen.getByPlaceholderText(/search customers/i));
    await user.click(await screen.findByText("Acme Beta"));
  }
  it.each([
    ["no answer", undefined],
    ["a 500", 500],
    ["a 408", 408],
  ])("%s, then our own save reads as stale: never 'someone else'", async (_n, code) => {
    const user = await draftOpen();
    mockPatch.mockRejectedValueOnce(fail(code)).mockRejectedValueOnce(stale());
    await press(user, SAVE);
    await waitFor(() => expect(said(LOST)).toHaveLength(1));
    await press(user, SAVE);
    await waitFor(() => expect(said(STALE)).toHaveLength(1));
    expect(app).not.toHaveBeenCalled(); // one message, not two
    expect(JSON.stringify(toasts())).not.toContain("Someone else");
    expect(screen.getByDisplayValue("Widget")).toBeInTheDocument();
    const opened = jest.spyOn(window, "open").mockReturnValue(null);
    said(STALE)[0].action.onClick();
    expect(opened).toHaveBeenCalledWith("/invoices/inv-1", "_blank", "noopener");
    opened.mockRestore();
  });

  it.each([
    [/^preview$/i, "Couldn't build preview"],
    [/^download$/i, "Couldn't generate PDF"],
  ])("%s: the draft save inside it loses its answer", async (button, title) => {
    const user = await draftOpen();
    mockPatch.mockRejectedValueOnce(fail()).mockRejectedValueOnce(stale());
    await press(user, button);
    await waitFor(() => expect(said(title)).toHaveLength(1));
    expect(said(title)[0].description).toBe(LOST);
    await press(user, button);
    await waitFor(() => expect(said(title)).toHaveLength(2));
    expect(said(title)[1].description).toBe(STALE);
    expect(app).not.toHaveBeenCalled();
  });

  it("a new draft forgets the lost save of the one before", async () => {
    const user = await draftOpen();
    mockPatch.mockRejectedValueOnce(fail());
    await press(user, SAVE);
    await waitFor(() => expect(said(LOST)).toHaveLength(1));
    await pickBeta(user);
    moves(movedStale());
    mockPatch.mockRejectedValueOnce(fail(400, {})).mockRejectedValueOnce(stale());
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(1));
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(2));
    expect(said("Failed to save invoice")[1].description).toMatch(/^Someone else saved/);
  });

  it("stale with no lost save before it still says someone else", async () => {
    const user = await draftOpen();
    mockPatch.mockRejectedValueOnce(stale());
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(1));
    expect(said("Failed to save invoice")[0].description).toMatch(/^Someone else saved/);
  });

  it.each(BUTTONS.slice(0, 2))(
    "W-3358: %s, changed to 20.00 while the PDF was made: 20.00 stays and nothing is sent",
    async (_n, button) => {
      const db = { price: 10, updatedAt: "T1" };
      const row = () => Promise.resolve({ data: { id: "inv-1", updatedAt: db.updatedAt } });
      const { user } = await open(undefined, "Acme Co", app);
      mockPost.mockImplementation(row);
      mockGet.mockImplementation((url: string) => {
        if (url.endsWith("/pdf")) Object.assign(db, { price: 20, updatedAt: "T2" });
        return url.endsWith("/pdf") ? Promise.resolve({ data: {} }) : row();
      });
      mockPatch.mockImplementation((_url: string, body: any) => {
        if (body.expectedUpdatedAt !== db.updatedAt) return Promise.reject(stale());
        Object.assign(db, { price: body.items[0].unitPrice, updatedAt: "T3" });
        return row();
      });
      await press(user, /^preview$/i);
      await waitFor(() => expect(db.price).toBe(20));
      await waitFor(() => expect(screen.getByRole("button", { name: button })).toBeEnabled());
      await press(user, button);
      await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
      expect(db.price).toBe(20);
      expect(mockPost).not.toHaveBeenCalledWith("/invoices/inv-1/send");
      await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(1));
      expect(said("Failed to save invoice")[0].description).toMatch(/^Someone else saved/);
    },
  );

  it("a 503 with a code was answered on purpose: its own words, and no lost save", async () => {
    const user = await draftOpen();
    const busy = { code: "LOCK_UNAVAILABLE", message: "This is busy right now." };
    mockPatch.mockRejectedValueOnce(fail(503, busy)).mockRejectedValueOnce(stale());
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(1));
    expect(said(LOST)).toHaveLength(0);
    await press(user, SAVE);
    await waitFor(() => expect(said("Failed to save invoice")).toHaveLength(2));
    expect(said("Failed to save invoice")[1].description).toMatch(/^Someone else saved/);
  });

  it("the page is left while the save is out: the app says the answer was lost", async () => {
    const { user, view } = await open(undefined, "Acme Co", app);
    mockGet.mockRejectedValue(fail(500));
    await press(user, /^preview$/i);
    await waitFor(() => expect(said("Couldn't build preview")).toHaveLength(1));
    app.mockClear();
    let drop!: (e: unknown) => void;
    mockPatch.mockReturnValueOnce(new Promise((_r, reject) => (drop = reject)));
    await press(user, SAVE);
    await waitFor(() => expect(mockPatch).toHaveBeenCalledTimes(1));
    view.unmount();
    await act(async () => drop(fail()));
    await waitFor(() => expect(app).toHaveBeenCalledTimes(1));
  });
});
