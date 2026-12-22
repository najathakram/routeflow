import { creditBackSources, readCreditBack, rememberSavedCredit } from "./credit-back";

const adv = (id: string, balance: number, sourcePaymentId: string | null) => ({
  id,
  balance,
  sourcePaymentId,
});
const memo = { customerId: "c1", before: ["old"], amount: 30 };
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

describe("creditBackSources (W-2603)", () => {
  it("older 50.00 plus new 30.00 from this invoice's payment gives one source of 30.00", () => {
    const got = creditBackSources([adv("old", 50, "p1"), adv("new", 30, "p1")], ["p1"], memo);
    expect(ids(got)).toEqual(["new"]);
    expect(got[0].balance).toBe(30);
  });

  it("new 20.00 and 10.00 give 20.00, then 10.00", () => {
    const rows = [adv("a", 20, "p1"), adv("b", 10, "p2")];
    expect(ids(creditBackSources(rows, ["p1", "p2"], memo))).toEqual(["a", "b"]);
    const after = [adv("a", 0, "p1"), adv("b", 10, "p2")];
    expect(ids(creditBackSources(after, ["p1", "p2"], memo))).toEqual(["b"]);
  });

  it("an advance from another invoice's payment, or from none, gives nothing", () => {
    const rows = [adv("a", 30, "other"), adv("b", 30, null)];
    expect(creditBackSources(rows, ["p1"], memo)).toEqual([]);
  });

  it("more than this save made gives nothing: never guess", () => {
    expect(creditBackSources([adv("a", 30, "p1"), adv("b", 0.01, "p1")], ["p1"], memo)).toEqual([]);
  });
});

describe("rememberSavedCredit (W-2603)", () => {
  beforeEach(() => sessionStorage.clear());

  it("keeps the customer, the ids from before and the credit made", () => {
    rememberSavedCredit("inv-1", "c1", ["old"], {
      invoicesRestated: [{ creditCreated: 20 }, { creditCreated: 10 }, {}],
    });
    expect(readCreditBack("inv-1")).toEqual(memo);
  });

  it("keeps nothing without new credit, or when the older advances were never read", () => {
    rememberSavedCredit("inv-1", "c1", [], { invoicesRestated: [{}] });
    rememberSavedCredit("inv-1", "c1", null, { invoicesRestated: [{ creditCreated: 30 }] });
    expect(readCreditBack("inv-1")).toBeNull();
  });
});
