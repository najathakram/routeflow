import * as React from "react";
import userEvent from "@testing-library/user-event";
import { renderWithProviders, screen, within } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { seedSession } from "@/test-utils/session";
import { INVOICE_STATUS_VALUES } from "@routeflow/types";
import { invoiceTakesCredit, offersUseOn } from "../_components/memo-invoice-status";
import CreditNoteDetailPage from "./page";

// B1660 PR-1 (amendment A1): a credit memo that came from a return is undone from its own page header, one click from
// where the clerk is. Edit and Void are hidden for it (the server refuses both: CREDIT_NOTE_RETURN_BACKED).
let mockSearch = new URLSearchParams();
jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "cn-1" }),
  useRouter: () => ({ push: jest.fn() }),
  useSearchParams: () => mockSearch,
}));
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn().mockResolvedValue({ data: {} }), post: jest.fn() },
}));
// W-1504 R16: the staff-only History panel reads its own endpoint; this spec counts the page's other calls.
jest.mock("@/lib/api/audit", () => ({
  ...jest.requireActual("@/lib/api/audit"),
  useAuditHistory: () => ({ isPending: true, isError: false }),
}));
const baseCn = {
  id: "cn-1",
  creditNoteNumber: "CN-0001",
  customerId: "c1",
  status: "ISSUED",
  amount: 708,
  amountUsed: 0,
  reason: "Return RET-7",
  items: [],
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
};
let mockCn: any = baseCn;
let mockPreview: any;
let mockPending = false;
let mockOpenInvoices: unknown[] = [];
let mockAddon = true;
// A test can change the memo and its preview mid-flight (the cancel lands, the memo comes back VOID): the mocked hooks subscribe.
let mockVersion = 0;
const mockSubs = new Set<() => void>();
const mockBump = () => {
  mockVersion += 1;
  mockSubs.forEach((f) => f());
};
const mockSubscribe = (f: () => void) => {
  mockSubs.add(f);
  return () => {
    mockSubs.delete(f);
  };
};
jest.mock("@/lib/api/credit-notes", () => ({
  ...jest.requireActual("@/lib/api/credit-notes"),
  useCreditNote: () => {
    require("react").useSyncExternalStore(mockSubscribe, () => mockVersion);
    return { data: mockCn, isLoading: false, isError: false };
  },
  useApplyCreditNote: () => ({ mutateAsync: jest.fn(), isPending: false }),
  useVoidPreview: () => {
    require("react").useSyncExternalStore(mockSubscribe, () => mockVersion);
    return { data: mockPreview, isLoading: mockPending, isError: false };
  },
}));
jest.mock("@/lib/api/invoices", () => ({
  ...jest.requireActual("@/lib/api/invoices"),
  useInvoices: () => ({ data: { data: mockOpenInvoices }, isLoading: false }),
}));
jest.mock("@/lib/api/tobacco", () => ({
  ...jest.requireActual("@/lib/api/tobacco"),
  useHasAddon: () => mockAddon,
}));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));

const backedBy = (kind: "INLINE" | "STANDARD") => ({
  refusal: "RAW SERVER TEXT",
  refusalCode: "CREDIT_NOTE_RETURN_BACKED",
  restoresTotal: 0,
  invoices: [],
  backingReturn: { id: "ret-7", returnNumber: "RET-7", kind, status: "REFUNDED" },
});

describe("Credit memo page, refund history (SA-1552 PR5)", () => {
  beforeEach(() => {
    mockPending = false;
    mockPreview = undefined;
    seedSession("OPERATOR");
  });
  afterEach(() => {
    mockCn = baseCn;
    seedSession(null);
  });

  it("a payout reads 'Paid out' apart from 'Applied', Remaining is right, and each refund is one line", async () => {
    mockCn = {
      ...baseCn,
      amount: 100,
      amountUsed: 70, // the writer counts the payout here
      amountApplied: 30,
      paidOut: 40,
      refunds: [
        {
          id: "r1",
          status: "PAID",
          amount: 40,
          tender: "CHECK",
          reference: "1042",
          at: "2026-12-14T15:00:00.000Z",
          by: "Pat",
        },
      ],
    };
    renderWithProviders(<CreditNoteDetailPage />);
    const summary = (await screen.findByText("Summary")).closest("div")!.parentElement!;
    const row = (label: string) => within(summary).getByText(label).parentElement!;
    expect(row("Applied")).toHaveTextContent("$30.00");
    expect(row("Refunded")).toHaveTextContent("$40.00");
    expect(row("Remaining")).toHaveTextContent("$30.00");
    expect(within(summary).getAllByRole("listitem")).toHaveLength(1);
    expect(within(summary).getByRole("listitem")).toHaveTextContent(
      /^Refunded \$40\.00 by check 1042 \u00b7 Pat/,
    );
  });

  it("a memo with no refunds shows what it showed before: no 'Paid out' row, no lines", async () => {
    mockCn = { ...baseCn, amountUsed: 25 };
    renderWithProviders(<CreditNoteDetailPage />);
    await screen.findByText("Summary");
    expect(screen.queryByText("Refunded")).toBeNull();
    expect(screen.queryByRole("list", { name: "Refunds" })).toBeNull();
    expect(screen.getByText("Applied").parentElement).toHaveTextContent("$25.00");
  });

  it("the staff Summary lists 'Used $20.00 on INV-9' and labels the origin row 'Issued against'", async () => {
    mockCn = {
      ...baseCn,
      amountUsed: 20,
      invoiceId: "inv-origin",
      invoice: { id: "inv-origin", invoiceNumber: "INV-1" },
      uses: [
        {
          id: "u1",
          invoiceId: "inv-9",
          invoiceNumber: "INV-9",
          amount: 20,
          status: "LIVE",
          at: "2026-12-03T15:00:00.000Z",
        },
      ],
      usesMore: 0,
    };
    renderWithProviders(<CreditNoteDetailPage />);
    const summary = (await screen.findByText("Summary")).closest("div")!.parentElement!;
    expect(within(summary).getByText("Issued against")).toBeTruthy();
    expect(within(summary).queryByText("Invoice")).toBeNull();
    expect(within(summary).getByRole("list", { name: "Uses" })).toHaveTextContent(
      /^Used \$20\.00 on INV-9/,
    );
  });

  it("W-3658: the header carries Email credit memo, Print and PDF, a void memo no Email", async () => {
    const view = renderWithProviders(<CreditNoteDetailPage />);
    for (const name of ["Email credit memo", "Print", "PDF"]) {
      expect(await screen.findByRole("button", { name })).toBeInTheDocument();
    }
    view.unmount();
    mockCn = { ...baseCn, status: "VOID" };
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByRole("button", { name: "Print" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Email credit memo" })).toBeNull();
  });

  it("partly applied and partly refunded says both; fully refunded has its own badge word", async () => {
    mockCn = {
      ...baseCn,
      status: "APPLIED",
      amount: 100,
      amountUsed: 100,
      amountApplied: 60,
      paidOut: 40,
      refunds: [],
    };
    const view = renderWithProviders(<CreditNoteDetailPage />);
    expect(
      await screen.findByText("This credit memo has been used: $60.00 applied, $40.00 refunded."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Refunded", { selector: "span" })).toBeNull();
    view.unmount();
    mockCn = {
      ...baseCn,
      status: "APPLIED",
      amount: 40,
      amountUsed: 40,
      amountApplied: 0,
      paidOut: 40,
      refunds: [],
    };
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByText("This credit memo has been refunded.")).toBeInTheDocument();
    expect(screen.getAllByText("Refunded").length).toBeGreaterThan(0);
    expect(screen.queryByText("Applied", { selector: "span" })).toBeNull();
  });

  it("a memo paid out in full says so, not 'applied'", async () => {
    mockCn = {
      ...baseCn,
      status: "APPLIED",
      amount: 40,
      amountUsed: 40,
      amountApplied: 0,
      paidOut: 40,
      refunds: [],
    };
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByText("This credit memo has been refunded.")).toBeInTheDocument();
  });
});

describe("Credit memo page, return-backed (B1660 PR-1)", () => {
  beforeEach(() => {
    mockPending = false;
    mockCn = baseCn;
    seedSession("OPERATOR");
  });
  afterEach(() => {
    mockSearch = new URLSearchParams();
    mockOpenInvoices = [];
    seedSession(null);
    (apiClient.get as jest.Mock).mockResolvedValue({ data: {} });
    (apiClient.post as jest.Mock).mockReset();
  });

  it("INLINE return-backed memo: header shows 'Undo' and 'From return RET-7'; no 'Edit', no 'Void'", async () => {
    mockPreview = backedBy("INLINE");
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeEnabled();
    expect(screen.getByText(/From return/)).toBeInTheDocument();
    // m6: Undo is the one primary; Apply to invoice steps down to secondary.
    expect(screen.getAllByRole("button", { name: "Apply to invoice" })[0].className).not.toContain(
      "bg-accent-strong",
    );
    expect(screen.getByRole("link", { name: "RET-7" })).toHaveAttribute("href", "/returns/ret-7");
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void" })).not.toBeInTheDocument();
  });

  it("B1660 PR-2b: STANDARD return-backed memo: header shows 'Undo' and 'From return RET-7'; the support line is gone; no Edit, no Void", async () => {
    mockPreview = backedBy("STANDARD");
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByRole("button", { name: "Undo" })).toBeEnabled();
    expect(screen.getByText(/From return/)).toBeInTheDocument();
    expect(screen.queryByText(/contact support/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void" })).not.toBeInTheDocument();
  });

  // pc-7 on #5046: the STANDARD undo has no add-on gate; only the INLINE cancel does (until PR-5).
  it("B1660 PR-2b: with the inline-returns add-on OFF, a STANDARD memo still shows 'Undo'; an INLINE one shows the support line", async () => {
    mockAddon = false;
    try {
      mockPreview = backedBy("STANDARD");
      const view = renderWithProviders(<CreditNoteDetailPage />);
      expect(await screen.findByRole("button", { name: "Undo" })).toBeEnabled();
      expect(screen.queryByText(/contact support/i)).not.toBeInTheDocument();
      view.unmount();

      mockPreview = backedBy("INLINE");
      renderWithProviders(<CreditNoteDetailPage />);
      expect(await screen.findByText("Contact support to undo this return.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
    } finally {
      mockAddon = true;
    }
  });

  it("L3: while the preview is pending, neither Edit nor Void shows; once settled with no return, both do", async () => {
    mockPending = true;
    mockPreview = undefined;
    const view = renderWithProviders(<CreditNoteDetailPage />);
    expect(
      (await screen.findAllByRole("button", { name: "Apply to invoice" })).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("button", { name: "Edit" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Void" })).not.toBeInTheDocument();
    view.unmount();

    mockPending = false;
    mockPreview = {
      refusal: null,
      refusalCode: null,
      restoresTotal: 0,
      invoices: [],
      backingReturn: null,
    };
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Void" })).toBeInTheDocument();
  });

  describe("SA-1552 PR3b: Refund", () => {
    beforeEach(() => {
      mockPreview = {
        refusal: null,
        refusalCode: null,
        restoresTotal: 0,
        invoices: [],
        backingReturn: null,
      };
    });
    it("opens one sheet at the open balance, in credit memo words", async () => {
      mockCn = { ...baseCn, amount: 20, amountUsed: 5 };
      renderWithProviders(<CreditNoteDetailPage />);
      await userEvent.click(await screen.findByRole("button", { name: "Refund" }));
      expect(screen.getByLabelText("Amount ($)")).toHaveValue(15);
      expect(screen.getByRole("button", { name: /^Refund \$15.00/ })).toBeInTheDocument();
      expect(screen.queryByText(/credit note/i)).not.toBeInTheDocument();
    });
    it.each(["DRIVER", "CUSTOMER"] as const)("%s never sees Refund", async (role) => {
      seedSession(role);
      renderWithProviders(<CreditNoteDetailPage />);
      await screen.findByRole("button", { name: "Edit" });
      expect(screen.queryByRole("button", { name: "Refund" })).not.toBeInTheDocument();
    });
    it.each([
      ["fully used", { amountUsed: 708 }],
      ["voided", { status: "VOID" }],
      ["applied", { status: "APPLIED", amountUsed: 708 }],
      ["expired", { expiresAt: "2020-01-01T00:00:00.000Z" }],
    ])("a %s memo shows no Refund", async (_n, over) => {
      mockCn = { ...baseCn, ...over };
      renderWithProviders(<CreditNoteDetailPage />);
      await screen.findByText("Credit memo");
      expect(screen.queryByRole("button", { name: "Refund" })).not.toBeInTheDocument();
    });
    it("Refund sits beside Apply to invoice, before Void", async () => {
      renderWithProviders(<CreditNoteDetailPage />);
      const texts = (await screen.findAllByRole("button")).map((b) => b.textContent);
      const at = (t: string) => texts.indexOf(t);
      expect(at("Apply to invoice")).toBeGreaterThan(-1);
      expect(at("Refund")).toBe(at("Apply to invoice") + 1);
      expect(at("Void")).toBe(at("Refund") + 1);
    });
  });

  it("a memo with no return keeps Edit and Void (control)", async () => {
    mockPreview = {
      refusal: null,
      refusalCode: null,
      restoresTotal: 0,
      invoices: [],
      backingReturn: null,
    };
    renderWithProviders(<CreditNoteDetailPage />);
    expect(await screen.findByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Void" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Undo" })).not.toBeInTheDocument();
  });

  it("B1660 r2-a #1: undone from the memo page, the memo refetches as VOID and the sheet unmounts, yet the 'Undone' toast still shows", async () => {
    mockPreview = backedBy("INLINE");
    (apiClient.get as jest.Mock).mockImplementation(async (url: string) => ({
      data:
        url === "/returns/ret-7"
          ? {
              id: "ret-7",
              returnNumber: "RET-7",
              kind: "INLINE",
              status: "REFUNDED",
              items: [],
              refundMethod: "CREDIT_NOTE",
              refundAmount: 708,
              creditNoteId: "cn-1",
              creditNote: {
                id: "cn-1",
                creditNoteNumber: "CN-0001",
                amount: 708,
                status: "ISSUED",
              },
            }
          : {},
    }));
    (apiClient.post as jest.Mock).mockImplementation(async () => {
      // the cancel lands: the memo is VOID, so backingReturn is null and the page unmounts the sheet while the undo is still settling
      mockCn = { ...baseCn, status: "VOID" };
      mockPreview = { ...mockPreview, backingReturn: null };
      mockBump();
      return { data: { id: "ret-7", status: "CANCELLED" } };
    });
    const user = userEvent.setup();
    renderWithProviders(<CreditNoteDetailPage />);
    await user.click(await screen.findByRole("button", { name: "Undo" }));
    const sheet = within(await screen.findByRole("dialog"));
    await user.click(await sheet.findByRole("button", { name: "Undo credit memo" }));
    expect(await screen.findByText("Undone. $708.00 credit taken back.")).toBeInTheDocument();
  });

  it("B1660 PR-2b: a VOID memo's Summary shows Remaining $0.00 (it showed the full amount)", async () => {
    mockCn = { ...baseCn, status: "VOID", amount: 20, amountUsed: 0 };
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
    renderWithProviders(<CreditNoteDetailPage />);
    const label = await screen.findByText("Remaining");
    expect(label.nextElementSibling).toHaveTextContent("$0.00");
  });

  it("B1660 PR-2b: an ISSUED memo partly used keeps its open balance in the Summary", async () => {
    mockCn = { ...baseCn, status: "ISSUED", amount: 20, amountUsed: 5 };
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
    renderWithProviders(<CreditNoteDetailPage />);
    const label = await screen.findByText("Remaining");
    expect(label.nextElementSibling).toHaveTextContent("$15.00");
  });

  it("R-1615: ?applyTo=<invoice> opens the apply step with that invoice already chosen", async () => {
    mockCn = { ...baseCn, reason: "Goodwill", amount: 50 };
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
    mockOpenInvoices = [
      { id: "inv-1", invoiceNumber: "INV-104", status: "SENT", balanceDue: "80.00" },
      { id: "inv-2", invoiceNumber: "INV-105", status: "SENT", balanceDue: "30.00" },
    ];
    mockSearch = new URLSearchParams("applyTo=inv-1");
    renderWithProviders(<CreditNoteDetailPage />);
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByRole("combobox") as HTMLSelectElement).value).toBe("inv-1");
  });

  it("W-3912: a memo with no reason shows no empty Reason heading", async () => {
    mockCn = { ...baseCn, reason: "" };
    renderWithProviders(<CreditNoteDetailPage />);
    await screen.findAllByText(new RegExp(baseCn.creditNoteNumber));
    expect(screen.queryByText("Reason")).not.toBeInTheDocument();
  });

  it("R-1615: an applyTo that is not an open invoice of this customer chooses nothing", async () => {
    mockCn = { ...baseCn, reason: "Goodwill", amount: 50 };
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
    mockOpenInvoices = [
      { id: "inv-2", invoiceNumber: "INV-105", status: "SENT", balanceDue: "30.00" },
    ];
    mockSearch = new URLSearchParams("applyTo=inv-1");
    renderWithProviders(<CreditNoteDetailPage />);
    const dialog = within(await screen.findByRole("dialog"));
    expect((dialog.getByRole("combobox") as HTMLSelectElement).value).toBe("");
  });

  // R-1619 (M12): the preselect fills an empty choice only; it never overrides one the clerk made.
  it("R-1619 M12: the preselect never overrides a choice the clerk made", async () => {
    mockCn = { ...baseCn, reason: "Goodwill", amount: 50 };
    mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
    mockOpenInvoices = [
      { id: "inv-1", invoiceNumber: "INV-104", status: "SENT", balanceDue: "80.00" },
      { id: "inv-2", invoiceNumber: "INV-105", status: "SENT", balanceDue: "30.00" },
    ];
    mockSearch = new URLSearchParams("applyTo=inv-1");
    renderWithProviders(<CreditNoteDetailPage />);
    const dialog = within(await screen.findByRole("dialog"));
    const select = dialog.getByRole("combobox") as HTMLSelectElement;
    expect(select.value).toBe("inv-1");
    await userEvent.selectOptions(select, "inv-2");
    expect(select.value).toBe("inv-2"); // the list refreshed under the clerk's pick: it stays
  });

  // R-1619 class pin (the #5027 class): the form offers "Use on INV-n" for exactly the invoices this dialog lists.
  it.each(INVOICE_STATUS_VALUES.filter((s) => invoiceTakesCredit(s)))(
    "R-1619 class pin: a %s invoice is listed in the apply dialog iff the form offers 'Use on'",
    async (status) => {
      mockCn = { ...baseCn, reason: "Goodwill", amount: 50 };
      mockPreview = { refusal: null, refusalCode: null, restoresTotal: 0, invoices: [] };
      mockOpenInvoices = [{ id: "inv-1", invoiceNumber: "INV-104", status, balanceDue: "80.00" }];
      mockSearch = new URLSearchParams("applyTo=inv-1");
      renderWithProviders(<CreditNoteDetailPage />);
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.queryByRole("option", { name: /INV-104/ }) !== null).toBe(offersUseOn(status));
    },
  );
});
