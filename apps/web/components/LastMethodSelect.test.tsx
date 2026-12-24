import * as React from "react";
import { act, fireEvent, renderWithProviders, screen, waitFor } from "@/test-utils/render";
import type { SelectablePaymentMethod } from "@/lib/payment-methods";
import { LastMethodSelect } from "./LastMethodSelect";
import { PaymentMethodPicker } from "./PaymentMethodPicker";

/**
 * W-2957: a new customer payment starts on the customer's last method, in the shared picker and in the plain select.
 * None yet, a slow or failed answer: what the form starts on today. A person's pick is never overwritten.
 */
const ALL = ["CASH", "CHECK", "ZELLE", "ACH", "CREDIT_CARD", "OTHER"];
let business: { methods: string[]; defaultMethod: string | null };
/** what the api answers per customer; a promise is a slow answer */
let last: Record<string, unknown>;
const mockGet = jest.fn(async (_url: string, cfg?: { params: { customerId: string } }) =>
  cfg
    ? { data: { ...business, lastMethod: await last[cfg.params.customerId] } }
    : { data: business },
);
jest.mock("@/lib/api-client", () => ({
  apiClient: { get: (...a: unknown[]) => (mockGet as jest.Mock)(...a) },
}));

const slow = () => {
  let answer!: (m: string | null) => void;
  return { promise: new Promise((r) => (answer = r)), answer: (m: string | null) => answer(m) };
};
const settle = () => act(async () => void (await new Promise((r) => setTimeout(r, 30))));
const select = () => screen.getByLabelText("Payment method *") as HTMLSelectElement;

function Form({
  kind,
  customerId = "c1",
  start = "CASH",
  reference = "",
}: {
  kind: "picker" | "plain";
  customerId?: string;
  start?: SelectablePaymentMethod;
  reference?: string;
}) {
  const [method, setMethod] = React.useState<SelectablePaymentMethod>(start);
  const [check, setCheck] = React.useState({});
  const same = { method, onMethodChange: setMethod, customerId, settled: !!reference };
  return (
    <>
      <button onClick={() => setMethod(start)}>reset</button>
      {kind === "picker" ? (
        <PaymentMethodPicker {...same} applyDefault check={check} onCheckChange={setCheck} />
      ) : (
        <>
          <label htmlFor="m">Payment method *</label>
          <LastMethodSelect {...same} id="m" />
        </>
      )}
    </>
  );
}

beforeEach(() => {
  mockGet.mockClear();
  business = { methods: ALL, defaultMethod: null };
  last = {};
});

describe.each(["picker", "plain"] as const)("the first method of a new payment (%s)", (kind) => {
  it("is the customer's last method", async () => {
    last.c1 = "CHECK";
    renderWithProviders(<Form kind={kind} />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
    expect(select().options).toHaveLength(6);
  });

  it("is the form's own when the customer never paid", async () => {
    last.c1 = null;
    renderWithProviders(<Form kind={kind} start="ACH" />);
    await settle();
    expect(select().value).toBe("ACH");
  });

  it("is the form's own when the answer fails, and the form works", async () => {
    last.c1 = Promise.reject(new Error("down"));
    renderWithProviders(<Form kind={kind} />);
    await settle();
    expect(select().value).toBe("CASH");
    fireEvent.change(select(), { target: { value: "ZELLE" } });
    expect(select().value).toBe("ZELLE");
  });

  it("a late answer never changes what the person picked", async () => {
    const answer = slow();
    last.c1 = answer.promise;
    renderWithProviders(<Form kind={kind} />);
    fireEvent.change(select(), { target: { value: "ZELLE" } });
    answer.answer("CHECK");
    await settle();
    expect(select().value).toBe("ZELLE");
  });

  it("a late answer never changes a method the person opened the list on and kept", async () => {
    const answer = slow();
    last.c1 = answer.promise;
    renderWithProviders(<Form kind={kind} />);
    fireEvent.pointerDown(select());
    answer.answer("CHECK");
    await settle();
    expect(select().value).toBe("CASH");
  });

  it("a late answer never changes the method once a reference is typed for it", async () => {
    const answer = slow();
    last.c1 = answer.promise;
    const { rerender } = renderWithProviders(<Form kind={kind} />);
    rerender(<Form kind={kind} reference="R-1" />);
    rerender(<Form kind={kind} />); // cleared to type it again
    answer.answer("CHECK");
    await settle();
    expect(select().value).toBe("CASH");
  });

  it("the form's own reset while open starts over, also after a typed reference", async () => {
    last.c1 = "CHECK";
    const { rerender } = renderWithProviders(<Form kind={kind} />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
    rerender(<Form kind={kind} reference="R-1" />);
    fireEvent.click(screen.getByText("reset")); // the invoice's balance changed: back to the form's start
    rerender(<Form kind={kind} />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
  });

  it("a reference left from the last open does not count as typed", async () => {
    const answer = slow();
    last.c1 = answer.promise;
    const { rerender } = renderWithProviders(<Form kind={kind} reference="OLD" />);
    rerender(<Form kind={kind} />); // the parent's reset on open
    answer.answer("CHECK");
    await waitFor(() => expect(select().value).toBe("CHECK"));
  });

  it("follows the customer: the next one's last method, or the form's own again", async () => {
    last = { c1: "CHECK", c2: "ZELLE", c3: null };
    const { rerender } = renderWithProviders(<Form kind={kind} />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
    rerender(<Form kind={kind} customerId="c2" />);
    await waitFor(() => expect(select().value).toBe("ZELLE"));
    rerender(<Form kind={kind} customerId="c3" />);
    await waitFor(() => expect(select().value).toBe("CASH"));
  });

  it("keeps the person's pick when the customer is changed", async () => {
    last = { c1: "CHECK", c2: "ZELLE" };
    const { rerender } = renderWithProviders(<Form kind={kind} />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
    fireEvent.change(select(), { target: { value: "ACH" } });
    rerender(<Form kind={kind} customerId="c2" />);
    await settle();
    expect(select().value).toBe("ACH");
  });

  it("is never a method the business switched off", async () => {
    business = { methods: ["CASH", "OTHER"], defaultMethod: null };
    last.c1 = "CHECK";
    renderWithProviders(<Form kind={kind} />);
    await settle();
    expect(select().value).toBe("CASH");
  });

  it("asks nothing before a customer is chosen", async () => {
    renderWithProviders(<Form kind={kind} customerId="" />);
    await settle();
    expect(mockGet.mock.calls.filter((c) => c[1])).toHaveLength(0);
  });
});

describe("the shared picker", () => {
  it("puts the customer's last method before the business default, and the default when there is none", async () => {
    business = { methods: ALL, defaultMethod: "ACH" };
    last = { c1: "CHECK", c2: null };
    const { rerender } = renderWithProviders(<Form kind="picker" />);
    await waitFor(() => expect(select().value).toBe("CHECK"));
    rerender(<Form kind="picker" customerId="c2" />);
    await waitFor(() => expect(select().value).toBe("ACH"));
  });

  it("moves off a method picked before the list loads when the business has switched it off", async () => {
    const list = slow();
    mockGet.mockImplementationOnce(async () => {
      await list.promise;
      return { data: { methods: ["CASH", "OTHER"], defaultMethod: null } };
    });
    renderWithProviders(<Form kind="picker" customerId="" />);
    fireEvent.change(select(), { target: { value: "ZELLE" } });
    list.answer(null);
    await waitFor(() => expect(select().value).toBe("CASH"));
  });

  it("keeps Check, and what was typed, once a check number is typed", async () => {
    const answer = slow();
    last.c1 = answer.promise;
    renderWithProviders(<Form kind="picker" start="CHECK" />);
    fireEvent.change(screen.getByLabelText("Check number"), { target: { value: "1042" } });
    answer.answer("CASH");
    await settle();
    expect(select().value).toBe("CHECK");
    expect((screen.getByLabelText("Check number") as HTMLInputElement).value).toBe("1042");
  });
});
