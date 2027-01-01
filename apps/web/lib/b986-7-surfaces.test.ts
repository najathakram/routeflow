import * as fs from "fs";
import * as path from "path";
import * as React from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { ToastProvider } from "@routeflow/ui/web";
import ALLOWLIST from "./raw-message-allowlist.json";

/**
 * B986-7 (orders + customers): the surfaces below render fixed copy chosen by code/status and say what to try for an
 * uncoded refusal; none reads the server message (rf/no-raw-server-message holds a file with no allowlist entry at zero reads, and
 * the first test keeps these files out of the allowlist). The mutation surfaces that toast or banner themselves opt out of the
 * global toast so a failure shows once.
 */
const read = (rel: string) => fs.readFileSync(path.resolve(__dirname, "..", rel), "utf8");
const D = "app/(dashboard)";
/** The order detail page plus its extracted send-invoice modal (move-only split, 0320e6fd1), read as one source. */
const orderDetail = () =>
  read(`${D}/orders/[id]/page.tsx`) + read(`${D}/orders/[id]/_components/SendInvoiceModal.tsx`);

describe("no raw server message on the orders + customers surfaces", () => {
  it.each([
    `${D}/orders/page.tsx`,
    `${D}/orders/_components/CreditNotePicker.tsx`,
    `${D}/orders/_components/LicenseGuardModal.tsx`,
    `${D}/orders/_components/SplitInvoiceModal.tsx`,
    `${D}/customers/[id]/StandingOrderModal.tsx`,
    "lib/api/credit-limit.ts",
    "lib/api/selling-restricted.ts",
  ])("%s stays at zero raw reads: it may never get an allowlist entry", (f) => {
    expect(fs.existsSync(path.resolve(__dirname, "..", f))).toBe(true);
    expect(Object.keys(ALLOWLIST)).not.toContain(f);
  });

  it("each surface passes its OWN actionable sentence for an uncoded refusal", () => {
    const want: Record<string, RegExp[]> = {
      "lib/order-error-text.ts": [/invoice couldn't be issued/, /email couldn't be sent/],
      [`${D}/orders/page.tsx`]: [/orders export couldn't be created/],
      [`${D}/orders/_components/CreditNotePicker.tsx`]: [/credit memo couldn't be created/],
      [`${D}/orders/_components/LicenseGuardModal.tsx`]: [
        /license couldn't be saved/,
        /override couldn't be recorded/,
      ],
      [`${D}/orders/_components/SplitInvoiceModal.tsx`]: [/invoice couldn't be created/],
      [`${D}/customers/[id]/StandingOrderModal.tsx`]: [/standing order couldn't be saved/],
    };
    for (const [f, res] of Object.entries(want)) for (const re of res) expect(read(f)).toMatch(re);
  });

  it("order detail mark-sent and send-email use the extracted sentence helpers (the page stays under its size ratchet)", () => {
    const page = orderDetail();
    expect(page).toContain("markSentErrorText(e)");
    expect(page).toContain("sendEmailErrorText(e)");
    expect(page).not.toMatch(/couldn't be issued|email couldn't be sent/);
  });

  it("the surfaces that render their own error opt out of the global toast (a failure shows once)", () => {
    const opt = "{ localErrorToast: true }";
    const page = orderDetail();
    for (const h of ["useSendInvoice", "useSendInvoiceEmail"])
      expect(page).toContain(`${h}(${opt})`);
    expect(read(`${D}/orders/_components/OrderFulfilmentRow.tsx`)).toContain(
      `usePatchOrderFulfillPath(${opt})`,
    );
    expect(read(`${D}/orders/_components/CreateOrderModal.tsx`)).toContain(
      `useCreateOrder(${opt})`,
    );
    expect(read(`${D}/orders/_components/CreditNotePicker.tsx`)).toContain(
      `useCreateCreditNote(${opt})`,
    );
    expect(read(`${D}/orders/_components/SplitInvoiceModal.tsx`)).toContain(
      `useCreatePartialInvoiceFromOrder(${opt})`,
    );
    const so = read(`${D}/customers/[id]/StandingOrderModal.tsx`);
    expect(so).toContain(`useCreateOrderTemplate(${opt})`);
    expect(so).toContain(`useUpdateOrderTemplate(${opt})`);
  });
});

describe("the hooks carry meta.localErrorToast only when asked", () => {
  jest.mock("@/lib/api-client", () => {
    const fail = () => jest.fn().mockRejectedValue(new Error("x"));
    return {
      __esModule: true,
      default: { post: fail(), patch: fail() },
      apiClient: { post: fail(), patch: fail() },
    };
  });
  const metaOf = async (make: () => { mutate: (v: any, o?: any) => void }) => {
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: React.ReactNode }) =>
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(ToastProvider, null, children),
      );
    const { result } = renderHook(make, { wrapper });
    await act(async () => {
      result.current.mutate({ id: "1", fulfillPath: "ROUTE" }, { onError: () => undefined });
    });
    return qc.getMutationCache().getAll()[0]?.meta;
  };
  it("all eight", async () => {
    const inv = await import("./api/invoices");
    const ord = await import("./api/orders");
    const tpl = await import("./api/order-templates");
    const cn = await import("./api/credit-notes");
    const on = { localErrorToast: true };
    const o = { localErrorToast: true } as const;
    expect(await metaOf(() => inv.useSendInvoice(o))).toEqual(on);
    expect(await metaOf(() => inv.useSendInvoiceEmail(o))).toEqual(on);
    expect(await metaOf(() => inv.useCreatePartialInvoiceFromOrder(o))).toEqual(on);
    expect(await metaOf(() => ord.useCreateOrder(o))).toEqual(on);
    expect(await metaOf(() => ord.usePatchOrderFulfillPath(o))).toEqual(on);
    expect(await metaOf(() => tpl.useCreateOrderTemplate(o))).toEqual(on);
    expect(await metaOf(() => tpl.useUpdateOrderTemplate(o))).toEqual(on);
    expect(await metaOf(() => cn.useCreateCreditNote(o))).toEqual(on);
    expect(await metaOf(() => ord.useCreateOrder())).toBeUndefined();
  });
});

describe("B986-7 Opus: uncoded refusals keep TODAY's server sentence (never a vaguer fallback); coded ones are mapped", () => {
  const D2 = "app/(dashboard)";
  it("CreateOrderModal banner, order delete (all four sites), cancel and fulfillment use codedToastCopy(err) ?? today's text", () => {
    const banner = read(`${D2}/orders/_components/CreateOrderModal.tsx`);
    expect(banner).toContain("codedToastCopy(err)");
    expect(banner).toMatch(/err\.response\?\.data\?\.message \|\|\s*err\.message/);
    expect(banner).not.toContain("The order couldn't be created. Check the customer and lines");
    const page = read(`${D2}/orders/[id]/page.tsx`);
    // two delete sites live in the page; the other two are DeleteOrderTier, rendered twice and handed orderErrorText
    const tier = read(`${D2}/orders/[id]/_components/DeleteOrderTier.tsx`);
    expect((page.match(/orderErrorText\(e\)/g) ?? []).length).toBe(2);
    expect((page.match(/<DeleteOrderTier/g) ?? []).length).toBe(2);
    expect(page).toContain("errorText={orderErrorText}");
    expect(tier).toContain("errorText(e)");
    expect(page).not.toMatch(/codedToastCopy\(e\)\s*\?\?\s*e\.message/);
    // B1664: the cancel reads cancelToastCopy(err), which is the cancel-wording for the live-return-credit refusal and
    // otherwise exactly codedToastCopy(err) (lib/order-cancel-copy.ts, pinned below), so the chain is unchanged.
    expect(page).toMatch(
      /cancelToastCopy\(err\)\s*\?\?\s*err\?\.response\?\.data\?\.message\s*\?\?\s*"Please try again, or refresh and check its invoices\."/,
    );
    const cancelCopy = read("lib/order-cancel-copy.ts");
    expect(cancelCopy).toMatch(/cancelLiveReturnCopy\(err\)\s*\?\?\s*codedToastCopy\(err\)/);
    // the fulfillment refusal lives in OrderFulfilmentRow (extracted from the page)
    const row = read(`${D2}/orders/_components/OrderFulfilmentRow.tsx`);
    expect(row).toMatch(/codedToastCopy\(err\) \?\? err\?\.response\?\.data\?\.message/);
    expect(row).not.toContain("fulfillment path couldn't be changed");
    for (const vague of [
      "can't be cancelled right now",
      "can't be deleted in its current state",
      "fulfillment path couldn't be changed",
    ])
      expect(page).not.toContain(vague);
  });

  it("order delete and cancel own their error (all call sites show it), so those hooks opt out", () => {
    const page = read(`${D2}/orders/[id]/page.tsx`);
    expect(page).toContain("useDeleteOrder({ localErrorToast: true })");
    expect(page).toContain("const cancelOrder = useUpdateOrderStatus({ localErrorToast: true })");
    // every deleteOrder.mutate has an onError that toasts (the first one used to rely on the global toast)
    const tier = read(`${D2}/orders/[id]/_components/DeleteOrderTier.tsx`);
    // two direct sites in the page, plus the extracted DeleteOrderTier (one mutate, rendered at two call sites)
    const sites = [
      ...page.split("deleteOrder.mutate(").slice(1),
      ...tier.split("deleteOrder.mutate(").slice(1),
    ];
    expect(sites).toHaveLength(3);
    for (const site of sites) expect(site.slice(0, 700)).toContain("onError");
  });

  it("the global handler honours a PREDICATE localErrorToast (an exported predicate must not silently drop every toast)", () => {
    const src = read("lib/mutation-error-toast.ts");
    expect(src).toMatch(/typeof local === "function" \? local\(error\) : local/);
  });
});
