import { creditBackSources, readCreditBack, rememberSavedCredit } from "./credit-back";

const adv = (id: string, balance: number, sourcePaymentId: string | null, amount = balance) => ({
  id,
  amount,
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
    const after = [adv("a", 0, "p1", 20), adv("b", 10, "p2")];
    expect(ids(creditBackSources(after, ["p1", "p2"], memo))).toEqual(["b"]);
  });

  it("an advance from another invoice's payment, or from none, gives nothing", () => {
    const rows = [adv("a", 30, "other"), adv("b", 30, null)];
    expect(creditBackSources(rows, ["p1"], memo)).toEqual([]);
  });

  it.each([
    ["more", [adv("a", 30, "p1"), adv("b", 0.01, "p1")]],
    ["less", [adv("a", 29.99, "p1")]],
  ])("new credit adding up to %s than this save made gives nothing: never guess", (_n, rows) => {
    expect(creditBackSources(rows, ["p1"], memo)).toEqual([]);
  });

  it("mine already given back and a colleague's later 20.00 gives nothing", () => {
    const rows = [adv("mine", 0, "p1", 30), adv("theirs", 20, "p1")];
    expect(creditBackSources(rows, ["p1"], memo)).toEqual([]);
  });
});

const restated = (creditCreated: number | undefined, invoiceId = "inv-1") => ({
  invoicesRestated: [{ invoiceId, creditCreated }],
});

describe("rememberSavedCredit (W-2603)", () => {
  beforeEach(() => sessionStorage.clear());

  it("keeps the customer, the ids from before and the credit made", () => {
    rememberSavedCredit("inv-1", "c1", ["old"], restated(30));
    expect(readCreditBack("inv-1")).toEqual(memo);
  });

  it("counts this invoice's own credit, never a sibling's", () => {
    rememberSavedCredit("inv-1", "c1", ["old"], {
      invoicesRestated: [
        ...restated(30).invoicesRestated,
        ...restated(5, "inv-2").invoicesRestated,
      ],
    });
    expect(readCreditBack("inv-1")).toEqual(memo);
    rememberSavedCredit("inv-1", "c1", ["old"], restated(5, "inv-2"));
    expect(readCreditBack("inv-1")).toBeNull();
  });

  it.each([
    ["a save with no creditCreated", [] as string[], restated(undefined)],
    ["a save with the older advances unread", null, restated(30)],
  ])("%s forgets the earlier figure and keeps nothing", (_n, before, saved) => {
    rememberSavedCredit("inv-1", "c1", ["old"], restated(30));
    rememberSavedCredit("inv-1", "c1", before, saved);
    expect(readCreditBack("inv-1")).toBeNull();
  });
});
