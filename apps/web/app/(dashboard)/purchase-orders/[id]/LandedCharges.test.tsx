import * as React from "react";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import type { ChargeRow } from "@routeflow/types";
import { createTestQueryClient } from "@/test-utils/render";
import { apiClient } from "@/lib/api-client";
import { LandedCharges } from "./LandedCharges";

const add = jest.fn();
const post = jest.fn();
const voidIt = jest.fn();
let isAdmin = true;
let featureOn = true;
let billsFlag = { enabled: true, resolved: true, failed: false };
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: jest.fn(), post: jest.fn(), patch: jest.fn(), delete: jest.fn() },
}));
jest.mock("@/lib/api/inventory", () => ({
  useAddPoCharge: () => ({ mutateAsync: add, isPending: false }),
  usePoChargeAction: (action: "post" | "void") => ({
    mutateAsync: action === "post" ? post : voidIt,
    isPending: false,
  }),
}));
jest.mock("@/lib/auth", () => ({
  getStoredUser: () => ({ role: isAdmin ? "TENANT_ADMIN" : "OPERATOR" }),
  isAccountAdmin: (u: { role?: string } | null) => u?.role === "TENANT_ADMIN",
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => featureOn }));
jest.mock("@/lib/api/plan-flags", () => ({ usePlanFlag: () => billsFlag }));
const toast = jest.fn();
jest.mock("@routeflow/ui/web", () => ({
  ...jest.requireActual("@routeflow/ui/web"),
  useToast: () => ({ toast }),
}));

const get = apiClient.get as jest.Mock;
const BILL = "11111111-1111-4111-8111-111111111111";
const charge = (over: Partial<ChargeRow> = {}): ChargeRow => ({
  id: "c1",
  poId: "po1",
  kind: "ACTUAL",
  vendorBillId: BILL,
  vendorBillNumber: "FRT-1",
  basis: "VALUE",
  label: "Freight",
  amount: 120,
  taxAmount: 0,
  effectiveAt: "2026-12-01T00:00:00.000Z",
  createdAt: "2026-12-01T00:00:00.000Z",
  voidedAt: null,
  ...over,
});
const po = (charges: ChargeRow[] = [], over: Record<string, unknown> = {}) =>
  ({
    id: "po1",
    status: "SENT",
    supplier: { id: "s1" },
    costVisible: true,
    charges,
    items: [
      { id: "i1", qtyReceived: "5", product: { name: "Widget A" } },
      { id: "i2", qtyReceived: "3", product: { name: "Widget B" } },
      { id: "i3", qtyReceived: "0", product: { name: "Widget C" } },
    ],
    ...over,
  }) as never;
const mount = (p: never) =>
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <LandedCharges po={p} />
    </QueryClientProvider>,
  );

const openForm = async () => {
  fireEvent.click(screen.getByRole("button", { name: "Add charge" }));
  await screen.findByRole("option", { name: /FRT-1/ });
  fireEvent.change(screen.getByLabelText("Bill"), { target: { value: BILL } });
};
const setAmount = (v: string) =>
  fireEvent.change(screen.getByLabelText("Amount"), { target: { value: v } });
const save = () =>
  screen.getByRole("button", { name: "Add charge from bill" }) as HTMLButtonElement;

beforeEach(() => {
  featureOn = true;
  isAdmin = true;
  post.mockReset().mockResolvedValue({});
  voidIt.mockReset().mockResolvedValue({});
  billsFlag = { enabled: true, resolved: true, failed: false };
  add.mockReset().mockResolvedValue({});
  toast.mockReset();
  get.mockReset().mockResolvedValue({
    data: {
      data: [
        { id: BILL, billNumber: "FRT-1", status: "OPEN", totalOwed: 150 },
        {
          id: "22222222-2222-4222-8222-222222222222",
          billNumber: "PO-BILL",
          status: "OPEN",
          purchaseOrderId: "po1",
        },
        { id: "33333333-3333-4333-8333-333333333333", billNumber: "VOID-1", status: "VOID" },
      ],
    },
  });
});

describe("LandedCharges", () => {
  it("feature off: no card, no request (no /vendor-bills GET)", async () => {
    featureOn = false;
    const { container } = mount(po([charge()]));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
    expect(get).not.toHaveBeenCalled();
    expect(add).not.toHaveBeenCalled();
  });

  it("a plan without ap_bills (LITE): no card, no /vendor-bills request, no toast", async () => {
    billsFlag = { enabled: false, resolved: true, failed: false };
    const { container } = mount(po([charge()]));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
    expect(get).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
  });

  it("the plan flag not resolved yet: nothing shown, nothing sent", async () => {
    billsFlag = { enabled: false, resolved: false, failed: false };
    const { container } = mount(po([charge()]));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
    expect(get).not.toHaveBeenCalled();
  });

  it("costs hidden for the user: no card, no request", async () => {
    const { container } = mount(po([charge()], { costVisible: false }));
    await new Promise((r) => setTimeout(r, 20));
    expect(container.innerHTML).toBe("");
    expect(get).not.toHaveBeenCalled();
  });

  it("bills are read only once the form is open", async () => {
    mount(po());
    await new Promise((r) => setTimeout(r, 20));
    expect(get).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Add charge" }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    expect(get.mock.calls[0][0]).toBe("/vendor-bills");
  });

  it("lists actual charges with the server's bill number and split, and expected ones read-only", () => {
    mount(
      po([
        charge(),
        charge({
          id: "c2",
          kind: "ESTIMATE",
          vendorBillId: null,
          vendorBillNumber: null,
          label: "Duty",
          amount: 30.5,
        }),
      ]),
    );
    expect(screen.getByRole("heading", { name: "Freight and duty" })).toBeTruthy();
    // The bill list is not loaded (form closed): the number still shows, from the row.
    expect(screen.getByText("FRT-1")).toBeTruthy();
    expect(screen.getByText("Expected")).toBeTruthy();
    expect(screen.getByText("Split by value")).toBeTruthy();
  });

  it("add ACTUAL by VALUE posts bill id, amount, basis to POST …/charges", async () => {
    mount(po());
    await openForm();
    setAmount("120.5");
    fireEvent.click(save());
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0]).toMatchObject({
      id: "po1",
      vendorBillId: BILL,
      amount: 120.5,
      basis: "VALUE",
    });
    expect(add.mock.calls[0][0].lines).toBeUndefined();
    expect(typeof add.mock.calls[0][0].idempotencyKey).toBe("string");
  });

  it("a double click on Save sends one request", async () => {
    let release: (v: unknown) => void = () => {};
    add.mockReturnValue(new Promise((r) => (release = r)));
    mount(po());
    await openForm();
    setAmount("10");
    fireEvent.click(save());
    fireEvent.click(save());
    release({});
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
  });

  it("MANUAL: lists only lines with something received; not summing disables Save and shows the shortfall", async () => {
    mount(po());
    await openForm();
    setAmount("100");
    fireEvent.change(screen.getByLabelText("Split by"), { target: { value: "MANUAL" } });
    expect(screen.queryByLabelText("Widget C amount")).toBeNull();
    fireEvent.change(screen.getByLabelText("Widget A amount"), { target: { value: "60" } });
    expect(save().disabled).toBe(true);
    const status = screen.getByRole("status");
    expect(status.textContent).toContain("40.00");
    expect(screen.getByLabelText("Amount").getAttribute("aria-describedby")).toContain(status.id);
    fireEvent.change(screen.getByLabelText("Widget B amount"), { target: { value: "40" } });
    expect(save().disabled).toBe(false);
    fireEvent.click(save());
    await waitFor(() => expect(add).toHaveBeenCalledTimes(1));
    expect(add.mock.calls[0][0].lines).toEqual([
      { purchaseOrderItemId: "i1", amount: 60 },
      { purchaseOrderItemId: "i2", amount: 40 },
    ]);
  });

  it("a 400 shows fixed words (never the server's text), tied to Amount, and the form stays open", async () => {
    add.mockRejectedValue({
      response: { status: 400, data: { message: "RAW-SERVER-SENTENCE split not exact." } },
    });
    mount(po());
    await openForm();
    setAmount("10");
    fireEvent.click(save());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("That charge wasn't added.");
    expect(alert.textContent).not.toContain("RAW-SERVER-SENTENCE");
    expect(screen.getByLabelText("Amount").getAttribute("aria-describedby")).toContain(alert.id);
  });

  it("a 409 says the bill can't back this charge and that nothing was added", async () => {
    add.mockRejectedValue({
      response: { status: 409, data: { message: "This bill is already booked as an expense." } },
    });
    mount(po());
    await openForm();
    setAmount("10");
    fireEvent.click(save());
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("That bill can't back this charge.");
    expect(alert.textContent).toContain("Nothing was added.");
    expect(alert.textContent).not.toContain("already booked as an expense.");
  });

  it("any other failure goes to the generic toast, not the form", async () => {
    add.mockRejectedValue({ response: { status: 500, data: { message: "boom" } } });
    mount(po());
    await openForm();
    setAmount("10");
    fireEvent.click(save());
    await waitFor(() => expect(toast).toHaveBeenCalledTimes(1));
    expect(JSON.stringify(toast.mock.calls[0][0])).not.toContain("boom");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("MANUAL with nothing received says so and keeps Save off", async () => {
    mount(po([], { items: [{ id: "i1", qtyReceived: "0", product: { name: "Widget A" } }] }));
    await openForm();
    setAmount("10");
    fireEvent.change(screen.getByLabelText("Split by"), { target: { value: "MANUAL" } });
    expect(
      screen.getByText(
        "Nothing has been received on this order yet, so there is nothing to split.",
      ),
    ).toBeTruthy();
    expect(save().disabled).toBe(true);
  });

  it("a search that drops the chosen bill from the list clears the choice", async () => {
    mount(po());
    await openForm();
    expect((screen.getByLabelText("Bill") as HTMLSelectElement).value).toBe(BILL);
    get.mockResolvedValue({ data: { data: [] } });
    fireEvent.change(screen.getByLabelText("Search bills"), { target: { value: "ZZZ" } });
    await waitFor(() =>
      expect((screen.getByLabelText("Bill") as HTMLSelectElement).value).toBe(""),
    );
  });

  it("only offers bills that are not voided and carry no purchase order", async () => {
    mount(po());
    await openForm();
    expect(screen.queryByRole("option", { name: /PO-BILL/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /VOID-1/ })).toBeNull();
  });

  it("the bill search is debounced: typed text reaches the server as one search", async () => {
    mount(po());
    fireEvent.click(screen.getByRole("button", { name: "Add charge" }));
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const box = screen.getByLabelText("Search bills");
    fireEvent.change(box, { target: { value: "F" } });
    fireEvent.change(box, { target: { value: "FR" } });
    fireEvent.change(box, { target: { value: "FRT" } });
    expect(get).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
    expect(get.mock.calls[1][1].params).toMatchObject({ search: "FRT", supplierId: "s1" });
  });

  it("a cancelled purchase order takes no new charge", () => {
    mount(po([charge()], { status: "CANCELLED" }));
    expect(screen.getByText("FRT-1")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Add charge" })).toBeNull();
  });

  it("390 px: stacked rows, no horizontal scroll, 44 px targets", async () => {
    const { container } = mount(po([charge()]));
    await openForm();
    expect(container.querySelector('[class*="overflow-x"]')).toBeNull();
    expect(container.querySelector("table")).toBeNull();
    expect(container.querySelector("li")?.className).toContain("flex-wrap");
    expect(screen.getByLabelText("Amount").className).toContain("max-md:min-h-11");
    expect(save().className).toContain("max-md:min-h-11");
  });

  describe("W-1483 B2: Post and Void", () => {
    const POSTED = "2026-12-02T08:00:00.000Z";
    const conflict = (code?: string) => ({
      response: { status: 409, data: { message: "RAW-SERVER-TEXT", ...(code ? { code } : {}) } },
    });
    const confirmPost = async () => {
      fireEvent.click(screen.getByRole("button", { name: "Post" }));
      return screen.findByRole("dialog");
    };

    it("Post asks first, naming the amount, the bill and the stock cost change", async () => {
      mount(po([charge()]));
      const dialog = await confirmPost();
      expect(dialog.textContent).toContain("120.00");
      expect(dialog.textContent).toContain("FRT-1");
      expect(dialog.textContent).toContain(
        "Stock cost changes now. Invoices dated today use the new cost.",
      );
      expect(post).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Post charge" }));
      await waitFor(() => expect(post).toHaveBeenCalledWith({ id: "po1", chargeId: "c1" }));
    });

    it("an unposted charge says Not posted and offers Post", () => {
      mount(po([charge()]));
      expect(screen.getByText("Not posted")).toBeTruthy();
      expect(screen.getByRole("button", { name: "Post" })).toBeTruthy();
    });

    it("a posted charge shows Posted and no Post button", () => {
      mount(po([charge({ postRequestedAt: POSTED, postedAt: POSTED })]));
      expect(screen.getByText("Posted")).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
    });

    it("postRequestedAt set and postedAt null shows Partly posted, press Post again, and keeps Post", () => {
      mount(po([charge({ postRequestedAt: POSTED, postedAt: null })]));
      expect(screen.getByText(/Partly posted/)).toBeTruthy();
      expect(screen.getByText(/press Post again/i)).toBeTruthy();
      expect(screen.queryByText("Not posted")).toBeNull();
      expect((screen.getByRole("button", { name: "Post" }) as HTMLButtonElement).disabled).toBe(
        false,
      );
    });

    it("estimates are read-only: no Post and no Void", () => {
      mount(po([charge({ kind: "ESTIMATE", vendorBillId: null, vendorBillNumber: null })]));
      expect(screen.queryByRole("button", { name: "Post" })).toBeNull();
      expect(screen.queryByRole("button", { name: /Void/ })).toBeNull();
    });

    it("a filed-period 409 shows the filed-period sentence and the charge stays unposted", async () => {
      const sentence = "This period is already filed. Post this charge after midnight UTC.";
      post.mockRejectedValue(conflict("STOCK_DATE_IN_FILED_PERIOD"));
      mount(po([charge()]));
      await confirmPost();
      fireEvent.click(screen.getByRole("button", { name: "Post charge" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toContain(sentence);
      expect(alert.textContent).not.toContain("RAW-SERVER-TEXT");
      expect(screen.getByText("Not posted")).toBeTruthy();
    });

    const REFUSED_POST =
      "This charge can't be posted as it is. Refresh the list. If it still shows Not posted, ask an admin to void it and enter it again.";
    it("a code-less 409 on Post (voided in a second tab) shows the general line, not the server text", async () => {
      post.mockRejectedValue(conflict());
      mount(po([charge()]));
      await confirmPost();
      fireEvent.click(screen.getByRole("button", { name: "Post charge" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(REFUSED_POST);
    });

    it("a code-less 409 on Post for a line with no pieces left shows the same general line", async () => {
      post.mockRejectedValue({
        response: {
          status: 409,
          data: { message: "This line has no pieces left. Void and re-enter the charge." },
        },
      });
      mount(po([charge({ postRequestedAt: POSTED, postedAt: null })]));
      await confirmPost();
      fireEvent.click(screen.getByRole("button", { name: "Post charge" }));
      const alert = await screen.findByRole("alert");
      expect(alert.textContent).toBe(REFUSED_POST);
    });

    it("a code-less 409 on Void shows the general void line", async () => {
      voidIt.mockRejectedValue(conflict());
      mount(po([charge()]));
      fireEvent.click(screen.getByRole("button", { name: "Void" }));
      await screen.findByRole("dialog");
      fireEvent.click(screen.getByRole("button", { name: "Void charge" }));
      expect((await screen.findByRole("alert")).textContent).toBe(
        "This charge can't be voided right now. Refresh the list and try again.",
      );
    });

    it("admin: an unposted charge has Void, and the confirm says stock cost does not change", async () => {
      mount(po([charge()]));
      fireEvent.click(screen.getByRole("button", { name: "Void" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("Remove this charge? Stock cost doesn't change.");
      fireEvent.click(screen.getByRole("button", { name: "Void charge" }));
      await waitFor(() => expect(voidIt).toHaveBeenCalledWith({ id: "po1", chargeId: "c1" }));
    });

    it("admin: a posted or partly posted charge's confirm says the stock cost is reversed", async () => {
      mount(po([charge({ postRequestedAt: POSTED, postedAt: null })]));
      fireEvent.click(screen.getByRole("button", { name: "Void" }));
      const dialog = await screen.findByRole("dialog");
      expect(dialog.textContent).toContain("The stock cost it added is reversed.");
      expect(dialog.textContent).not.toContain("Stock cost doesn't change");
    });

    it("a double click on Post charge sends one request", async () => {
      let release: (v: unknown) => void = () => {};
      post.mockReturnValue(new Promise((r) => (release = r)));
      mount(po([charge()]));
      await confirmPost();
      const go = screen.getByRole("button", { name: "Post charge" });
      fireEvent.click(go);
      fireEvent.click(go);
      release({});
      await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
    });

    it("admin: a posted charge has Void behind a confirm", async () => {
      mount(po([charge({ postRequestedAt: POSTED, postedAt: POSTED })]));
      fireEvent.click(screen.getByRole("button", { name: "Void" }));
      await screen.findByRole("dialog");
      expect(voidIt).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Void charge" }));
      await waitFor(() => expect(voidIt).toHaveBeenCalledWith({ id: "po1", chargeId: "c1" }));
    });

    it("a void refused in a filed period says so", async () => {
      const sentence =
        "This period is already filed. This charge can't be voided in a filed period.";
      voidIt.mockRejectedValue(conflict("STOCK_DATE_IN_FILED_PERIOD"));
      mount(po([charge({ postRequestedAt: POSTED, postedAt: POSTED })]));
      fireEvent.click(screen.getByRole("button", { name: "Void" }));
      await screen.findByRole("dialog");
      fireEvent.click(screen.getByRole("button", { name: "Void charge" }));
      expect((await screen.findByRole("alert")).textContent).toContain(sentence);
    });

    it("non-admin: no Void button, the ask-an-admin line; Post still offered on an unposted charge", () => {
      isAdmin = false;
      mount(
        po([
          charge({ postRequestedAt: POSTED, postedAt: POSTED }),
          charge({ id: "c2", vendorBillNumber: "FRT-2" }),
        ]),
      );
      expect(screen.queryByRole("button", { name: "Void" })).toBeNull();
      expect(screen.getAllByText("Ask an admin to void this charge.")).toHaveLength(2);
      expect(screen.getByRole("button", { name: "Post" })).toBeTruthy();
    });

    it("390 px: Post and Void are 44 px targets in a wrapping row", () => {
      mount(
        po([
          charge({ postRequestedAt: POSTED, postedAt: POSTED }),
          charge({ id: "c2", vendorBillNumber: "FRT-2" }),
        ]),
      );
      for (const name of ["Post", "Void"]) {
        for (const b of screen.getAllByRole("button", { name })) {
          const cls = b.className;
          expect(cls).toContain("min-h-[44px]");
          expect(cls).toContain("max-md:min-h-11");
        }
      }
    });
  });
});
