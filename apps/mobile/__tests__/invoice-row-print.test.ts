/**
 * R-787: every invoice-list row shares one `/pdf` mutation. Printing row B while row A's PDF is still
 * loading must still print A and stop A's spinner. Driven through a real TanStack `MutationObserver`
 * (what `useMutation` wraps), so a second call detaching the first call's callbacks shows up here.
 */
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import {
  printInvoiceRow,
  PDF_STILL_GENERATING,
  type InvoicePdfMutation,
} from "../lib/invoice-row-print";
import { INVOICE_LIST_COPY } from "../lib/invoice-list-params";

type Pdf = { url: string } | null;

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** One shared mutation, as `useInvoicePdf()` gives every row; each id's fetch settles when the test says. */
function sharedPdfMutation() {
  const pending = new Map<string, ReturnType<typeof deferred<Pdf>>>();
  const client = new QueryClient();
  const observer = new MutationObserver<Pdf, Error, string>(client, {
    mutationFn: (id) => {
      const d = deferred<Pdf>();
      pending.set(id, d);
      return d.promise;
    },
  });
  const unsubscribe = observer.subscribe(() => {}); // a mounted component's observer is subscribed
  // `useMutation().mutateAsync` is the observer's own `mutate`: one promise per call.
  const pdf: InvoicePdfMutation = { mutateAsync: (id) => observer.mutate(id) };
  return { pdf, pending, unsubscribe };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function harness() {
  const m = sharedPdfMutation();
  const printed: string[] = [];
  const toasts: string[] = [];
  const spinning = new Set<string>();
  const start = (id: string) => {
    spinning.add(id);
    return printInvoiceRow(
      { id, invoiceNumber: `INV-${id}` },
      {
        pdf: m.pdf,
        print: async ({ filename }) => {
          printed.push(filename);
        },
        toast: (msg) => toasts.push(msg),
        done: () => spinning.delete(id),
      },
    );
  };
  return { ...m, printed, toasts, spinning, start };
}

describe("printInvoiceRow on a shared /pdf mutation (R-787)", () => {
  it("prints both rows when the second row is tapped before the first one's PDF arrives", async () => {
    const h = harness();
    const a = h.start("A");
    await flush();
    const b = h.start("B");
    await flush();
    h.pending.get("B")!.resolve({ url: "https://files.example.invalid/B.pdf" });
    await flush();
    h.pending.get("A")!.resolve({ url: "https://files.example.invalid/A.pdf" });
    await Promise.race([Promise.all([a, b]), flush().then(flush)]);
    await flush();
    expect(h.printed.sort()).toEqual(["INV-A.pdf", "INV-B.pdf"]);
    expect([...h.spinning]).toEqual([]);
    h.unsubscribe();
  });

  it("a first row whose fetch fails after a second row started still toasts and stops spinning", async () => {
    const h = harness();
    h.start("A");
    await flush();
    h.start("B");
    await flush();
    h.pending.get("B")!.resolve({ url: "https://files.example.invalid/B.pdf" });
    h.pending.get("A")!.reject(new Error("pdf failed"));
    await flush();
    await flush();
    expect(h.printed).toEqual(["INV-B.pdf"]);
    expect(h.toasts).toEqual([INVOICE_LIST_COPY.printFailed]);
    expect([...h.spinning]).toEqual([]);
    h.unsubscribe();
  });

  it("a PDF that is still generating toasts and stops the spinner without printing", async () => {
    const h = harness();
    h.start("A");
    await flush();
    h.pending.get("A")!.resolve(null);
    await flush();
    await flush();
    expect(h.printed).toEqual([]);
    expect(h.toasts).toEqual([PDF_STILL_GENERATING]);
    expect([...h.spinning]).toEqual([]);
    h.unsubscribe();
  });
});
