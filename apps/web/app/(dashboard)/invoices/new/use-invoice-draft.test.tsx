import { act, renderHook } from "@testing-library/react";
import {
  clearAllInvoiceDrafts,
  invoiceDraftKey,
  resumeInvoiceDraftWrites,
} from "@/lib/invoice-draft-storage";
import { clearImpersonation, setImpersonation } from "@/lib/impersonation";
import { useInvoiceDraft } from "./use-invoice-draft";

const KEY = invoiceDraftKey("acme", "u1");
const FORM = {
  basis: "standalone",
  customer: { id: "c-1", businessName: "Acme Co" },
  lines: [
    { productId: "p-1", description: "Widget", qty: 1, unitPrice: 5, discount: 0, taxable: false },
  ],
};

describe("useInvoiceDraft after sign-out starts (ROW 447)", () => {
  beforeEach(() => window.localStorage.clear());
  afterEach(() => resumeInvoiceDraftWrites());

  it("the pagehide flush that a sign-out redirect fires does not bring the draft back", () => {
    renderHook(() => useInvoiceDraft(KEY, FORM));
    clearAllInvoiceDrafts();
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(window.localStorage.length).toBe(0);
  });

  it("a plain pagehide (refresh) still flushes", () => {
    renderHook(() => useInvoiceDraft(KEY, FORM));
    act(() => {
      window.dispatchEvent(new Event("pagehide"));
    });
    expect(window.localStorage.getItem(KEY!)).not.toBeNull();
  });

  it("the debounced write does not run after sign-out started either", () => {
    jest.useFakeTimers();
    try {
      renderHook(() => useInvoiceDraft(KEY, FORM));
      clearAllInvoiceDrafts();
      act(() => {
        jest.advanceTimersByTime(1000);
      });
      expect(window.localStorage.length).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });
});

const stored = () => JSON.parse(window.localStorage.getItem(KEY!) ?? "null")?.data;
const seedDraft = (submitKey: string) =>
  window.localStorage.setItem(
    KEY!,
    JSON.stringify({
      v: 1,
      savedAt: Date.now(),
      data: { ...FORM, submitKey },
    }),
  );
const mount = (form: unknown = FORM) =>
  renderHook((f: unknown) => useInvoiceDraft(KEY, f), { initialProps: form });
const mintKey = (h: ReturnType<typeof mount>) => {
  let k = "";
  act(() => {
    k = h.result.current.submitKey.current();
  });
  return k;
};

describe("W-2762: the draft holds the create key", () => {
  beforeEach(() => {
    window.localStorage.clear();
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    resumeInvoiceDraftWrites();
    clearImpersonation();
  });

  it("is written the moment it is minted, and later writes keep it", () => {
    const h = mount();
    const k = mintKey(h);
    expect(k).toEqual(expect.any(String));
    expect(stored()?.submitKey).toBe(k);
    h.rerender({ ...FORM, reference: "PO-1" });
    act(() => void jest.advanceTimersByTime(1000));
    expect(stored()).toMatchObject({ reference: "PO-1", submitKey: k });
    act(() => void window.dispatchEvent(new Event("pagehide")));
    expect(stored()?.submitKey).toBe(k);
    expect(mintKey(h)).toBe(k);
  });

  it("writes nothing while an offer is open; Restore adopts the stored key", () => {
    seedDraft("old-key");
    const h = mount();
    mintKey(h);
    expect(stored()?.submitKey).toBe("old-key");
    act(() => h.result.current.resolveOffer());
    expect(mintKey(h)).toBe("old-key");
  });

  it("Discard does not adopt the stored key", () => {
    seedDraft("old-key");
    const h = mount();
    act(() => h.result.current.discard());
    expect(mintKey(h)).not.toBe("old-key");
  });

  it("renew drops only the key that was sent", () => {
    const h = mount();
    const first = mintKey(h);
    act(() => h.result.current.submitKey.renew(first));
    const second = mintKey(h);
    expect(second).not.toBe(first);
    act(() => h.result.current.submitKey.renew(first)); // a late old answer
    expect(mintKey(h)).toBe(second);
  });

  it("clear drops the held key and writes nothing after", () => {
    const h = mount();
    const k = mintKey(h);
    act(() => h.result.current.clear());
    expect(mintKey(h)).not.toBe(k);
    expect(window.localStorage.length).toBe(0);
  });

  it("an emptied draft is removed and the key stays in memory", () => {
    const h = mount();
    const k = mintKey(h);
    h.rerender({ basis: "standalone", customer: null, lines: [] });
    act(() => void jest.advanceTimersByTime(1000));
    expect(window.localStorage.length).toBe(0);
    expect(mintKey(h)).toBe(k);
  });

  it("support session: same key within the page, nothing stored", () => {
    setImpersonation("token", "acme");
    const h = mount();
    expect(mintKey(h)).toBe(mintKey(h));
    expect(window.localStorage.getItem(KEY!)).toBeNull(); // the impersonation itself is stored
  });

  it("after sign-out starts, minting writes nothing", () => {
    const h = mount();
    clearAllInvoiceDrafts();
    mintKey(h);
    expect(window.localStorage.length).toBe(0);
  });

  it("two tabs: the later write wins", () => {
    const a = mount();
    const b = mount();
    mintKey(a);
    const last = mintKey(b);
    expect(stored()?.submitKey).toBe(last);
  });
});
