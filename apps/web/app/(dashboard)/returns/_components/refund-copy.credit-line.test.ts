import { returnCreditLine } from "./refund-copy";

it("says the split from the save's own answer", () => {
  expect(returnCreditLine("$20.00", { used: 12, left: 8, on: ["INV-1", "another invoice"] })).toBe(
    "$12.00 came off INV-1, another invoice. $8.00 given as store credit.",
  );
  expect(returnCreditLine("$20.00", { used: 12, left: 8, on: [] })).toBe(
    "$12.00 came off invoices. $8.00 given as store credit.",
  );
  expect(returnCreditLine("$20.00", { used: 20, left: 0, on: ["INV-1"] })).toBe(
    "$20.00 came off INV-1.",
  );
  expect(returnCreditLine("$20.00", { used: 0, left: 20, on: [] })).toBe(
    "$20.00 given as store credit.",
  );
});

it("never says store credit by guess", () => {
  expect(returnCreditLine("$20.00")).toBe("$20.00 credited.");
});
