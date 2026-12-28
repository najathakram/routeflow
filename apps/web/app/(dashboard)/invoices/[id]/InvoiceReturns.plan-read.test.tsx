import * as React from "react";
import userEvent from "@testing-library/user-event";
import { act, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { apiClient } from "@/lib/api-client";
import type { Invoice } from "@/lib/api/invoices";
import { InvoiceMoreMenu, InvoiceReturns } from "./InvoiceMoreMenu";

/** W-3140: the real plan read, made to fail or be slow, under the card and the menu together. */
jest.mock("../../returns/_components/RecordInlineReturnDialog", () => ({
  RecordInlineReturnDialog: ({
    open,
    past,
    onCaptured,
    onClose,
    onRecorded,
  }: {
    open: boolean;
    past: string;
    onCaptured: (ret: unknown) => void;
    onClose: () => void;
    onRecorded: (ret: unknown, info: unknown) => void;
  }) =>
    open ? (
      <div>
        {/* what the save answers: the return, its lines without product names */}
        <button
          onClick={() =>
            onCaptured({
              id: "r2",
              kind: "INLINE",
              createdAt: "2026-12-26T13:00:00.000Z",
              status: "REFUNDED",
              items: [{ qty: 3 }],
              refundAmount: "30",
              creditNoteId: "cn2",
            })
          }
        >
          saved
        </button>
        <button onClick={onClose}>close</button>
        {/* the dialog hands the record from BEFORE the refund, and what was paid beside it */}
        <button
          onClick={() =>
            onRecorded(
              {
                id: "r2",
                kind: "INLINE",
                createdAt: "2026-12-26T13:00:00.000Z",
                status: "RECEIVED",
                items: [{ qty: 3 }],
                refundAmount: null, // as the server sends it before the refund
                refundMethod: "EXTERNAL_REFUND",
              },
              { resolution: "REFUND", tender: "CASH", amount: 30 },
            )
          }
        >
          paid cash
        </button>
        {/* the refund failed and store credit was taken instead */}
        <button
          onClick={() =>
            onRecorded(
              {
                id: "r2",
                kind: "INLINE",
                createdAt: "2026-12-26T13:00:00.000Z",
                status: "REFUNDED",
                items: [{ qty: 3 }],
                refundAmount: "30",
                creditNoteId: "cn2",
              },
              { resolution: "STORE_CREDIT", amount: 30 },
            )
          }
        >
          credit instead
        </button>
        <p data-testid="note">{past}</p>
        <input aria-label="typed line" />
      </div>
    ) : null,
}));
jest.mock("@/lib/api/tobacco", () => ({ useHasAddon: () => true }));
jest.mock("@/lib/api/orders", () => ({ useOrder: () => ({ data: undefined }) }));

const invoice = {
  id: "inv-1",
  status: "PAID",
  orderId: "o1",
  customer: { id: "c1", businessName: "Acme Foods" },
} as unknown as Invoice;
const row = {
  id: "r1",
  returnNumber: "RET-1",
  kind: "INLINE",
  createdAt: "2026-12-26T12:00:00.000Z",
  status: "REFUNDED",
  items: [{ qty: 2 }],
  refundAmount: "20",
  refundMethod: "CREDIT_NOTE",
  creditNoteId: "cn1",
};
const good = { flags: ["flag.returns", "flag.credit_notes"] };
let plan: () => Promise<unknown>;
let planReads = 0;
let list: () => Promise<unknown>;
const down = () => Promise.reject(new Error("down"));
const slow = () => new Promise(() => {});
const answer = (data: unknown) => () => Promise.resolve({ data });

beforeEach(() => {
  seedSession("TENANT_ADMIN");
  planReads = 0;
  list = answer({ data: [row] });
  jest.spyOn(apiClient, "get").mockImplementation((url: string) => {
    if (url === "/billing/subscription") {
      planReads += 1;
      return plan() as never;
    }
    if (url === "/returns") return list() as never;
    if (url.startsWith("/credit-notes/"))
      return answer({ amount: 20, amountUsed: 0, status: "ISSUED", uses: [] })() as never;
    return answer({})() as never;
  });
});
afterEach(() => {
  seedSession(null);
  jest.restoreAllMocks();
});

const page = () =>
  renderWithProviders(
    <>
      <InvoiceMoreMenu invoice={invoice} items={[{ label: "Print", onSelect: jest.fn() }]} />
      <InvoiceReturns invoice={invoice} />
    </>,
  );
const settle = () => act(() => new Promise<void>((done) => setTimeout(done, 100)));
const card = () => screen.queryByTestId("invoice-return-row");
const reread = (client: ReturnType<typeof page>["queryClient"]) =>
  act(async () => void client.refetchQueries({ queryKey: ["billing", "subscription"] }));

it("a failed plan read: no loop, the card shows, and it is right after a later good answer", async () => {
  plan = down;
  const { queryClient } = page();
  await waitFor(() => expect(card()).toHaveTextContent("$20.00"));
  await settle();
  const reads = planReads;
  await settle();
  expect(planReads).toBe(reads);
  expect(reads).toBeLessThanOrEqual(2);
  plan = answer({ flags: ["flag.credit_notes"] }); // the plan has no returns after all
  await reread(queryClient);
  await waitFor(() => expect(card()).not.toBeInTheDocument());
});

it("a slow plan read: the page is usable, no card, and the card comes with the answer", async () => {
  let release!: (value: unknown) => void;
  plan = () => new Promise((resolve) => (release = resolve));
  page();
  await settle();
  expect(card()).not.toBeInTheDocument();
  expect(planReads).toBe(1);
  await userEvent.click(screen.getByRole("button", { name: "More actions" }));
  expect(screen.getByRole("menuitem", { name: "Print" })).toBeInTheDocument();
  await userEvent.keyboard("{Escape}");
  await act(async () => release({ data: good }));
  await waitFor(() => expect(card()).toHaveTextContent("$20.00 left as credit"));
});

it("an open form stays open, with what was typed, while a failed plan read is fetched again", async () => {
  plan = down;
  const { queryClient } = page();
  await waitFor(() => expect(card()).toBeInTheDocument());
  await userEvent.click(screen.getByRole("button", { name: "More actions" }));
  await userEvent.click(screen.getByRole("menuitem", { name: "Record return" }));
  await userEvent.type(await screen.findByLabelText("typed line"), "7");
  for (const next of [slow, down, answer({ flags: [] })]) {
    plan = next;
    await reread(queryClient);
    await settle();
    expect(screen.getByLabelText("typed line")).toHaveValue("7");
  }
});

// D1: the form reads the returns list live; it never stops anything
const openForm = async () => {
  plan = answer(good);
  const view = page();
  await userEvent.click(await screen.findByRole("button", { name: "More actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Record return" }));
  await screen.findByTestId("note");
  return view;
};
const note = () => screen.getByTestId("note").textContent;
const said = /Already returned: 2 pcs on .+, \$20\.00 credited\./;
const listAgain = (client: ReturnType<typeof page>["queryClient"]) =>
  act(async () => void client.refetchQueries({ queryKey: ["returns"] }));

it("a slow returns list: the sentence appears when the list comes", async () => {
  let release!: (value: unknown) => void;
  list = () => new Promise((resolve) => (release = resolve));
  await openForm();
  expect(note()).not.toMatch(/Already returned|Couldn't check/);
  await act(async () => release({ data: { data: [row] } }));
  await waitFor(() => expect(note()).toMatch(said));
});

it("a failed returns read says one quiet line, and a later good one says what came back", async () => {
  list = down;
  const { queryClient } = await openForm();
  await waitFor(() => expect(note()).toContain("Couldn't check earlier returns."));
  list = answer({ data: [row] });
  await listAgain(queryClient);
  await waitFor(() => expect(note()).toMatch(said));
  expect(note()).not.toContain("Couldn't check");
});

it("the saved return is not counted as an earlier one", async () => {
  const { queryClient } = await openForm();
  await waitFor(() => expect(note()).toMatch(said));
  const before = note();
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  list = answer({ data: [{ ...row, id: "r2", items: [{ qty: 3 }] }, row] });
  await listAgain(queryClient);
  await settle();
  expect(note()).toBe(before);
});

it("a list that only comes after the save is not read back as an earlier return", async () => {
  let release!: (value: unknown) => void;
  list = () => new Promise((resolve) => (release = resolve));
  await openForm();
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  await act(async () => release({ data: { data: [{ ...row, id: "r2" }] } }));
  await settle();
  expect(note()).not.toContain("Already returned");
});

const reopen = async () => {
  await userEvent.click(screen.getByRole("button", { name: "close" }));
  await userEvent.click(screen.getByRole("button", { name: "More actions" }));
  await userEvent.click(await screen.findByRole("menuitem", { name: "Record return" }));
  await screen.findByTestId("note");
};
const times = (words: string) => (note() ?? "").split(words).length - 1;

it.each([
  ["before the refreshed list lands", () => new Promise(() => {}), ""],
  ["after the refresh failed", down, "Couldn't check earlier returns."],
])("reopened %s, the return just made is still counted", async (_when, after, also) => {
  const { queryClient } = await openForm();
  await waitFor(() => expect(note()).toMatch(said));
  list = after;
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  await listAgain(queryClient);
  await settle();
  await reopen();
  expect(times("3 pcs on ")).toBe(1);
  expect(times("2 pcs on ")).toBe(1);
  expect(note()).toContain(also);
});

it("once the list has the saved return it is counted once", async () => {
  const { queryClient } = await openForm();
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  list = answer({ data: [{ ...row, id: "r2", items: [{ qty: 3 }] }, row] });
  await listAgain(queryClient);
  await reopen();
  await waitFor(() => expect(times("3 pcs on ")).toBe(1));
  expect(times("2 pcs on ")).toBe(1);
});

const unpaid = {
  ...row,
  id: "r2",
  status: "RECEIVED",
  items: [{ qty: 3 }],
  refundAmount: "30",
  refundMethod: "EXTERNAL_REFUND",
  creditNoteId: null,
};
it.each([
  ["has not the return yet", [row]],
  ["still has it from before the refund", [unpaid, row]],
])("after a cash refund, a late list that %s never says unpaid", async (_what, rows) => {
  const { queryClient } = await openForm();
  list = answer({ data: rows });
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  await userEvent.click(screen.getByRole("button", { name: "paid cash" }));
  await listAgain(queryClient);
  await reopen();
  await waitFor(() => expect(note()).toContain("$30.00 refunded"));
  expect(note()).not.toContain("not recorded");
  expect(times("3 pcs on ")).toBe(1);
});

it("store credit taken after a failed refund is not read back as unrecorded", async () => {
  const { queryClient } = await openForm();
  list = answer({ data: [unpaid, row] });
  await userEvent.click(screen.getByRole("button", { name: "saved" }));
  await userEvent.click(screen.getByRole("button", { name: "credit instead" }));
  await listAgain(queryClient);
  await reopen();
  await waitFor(() => expect(note()).toContain("$30.00 credited"));
  expect(note()).not.toContain("not recorded");
  expect(times("3 pcs on ")).toBe(1);
});
