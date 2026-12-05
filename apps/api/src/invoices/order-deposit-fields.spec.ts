import { orderDepositFields } from "./default-terms";

describe("orderDepositFields (the deposit keys an order-built invoice carries)", () => {
  const issue = new Date("2026-12-01T00:00:00.000Z");

  it("an explicit percent wins, due on its own date when one is sent", () => {
    expect(
      orderDepositFields({ depositPercent: 40, depositDueDate: "2026-12-10" }, 10, issue),
    ).toEqual({ depositPercent: 40, depositDueDate: new Date("2026-12-10T00:00:00.000Z") });
  });

  it("an explicit percent with no due date is due on the issue date", () => {
    expect(orderDepositFields({ depositPercent: 40 }, 10, issue)).toEqual({
      depositPercent: 40,
      depositDueDate: issue,
    });
  });

  it("no explicit percent takes the effective default, due on the issue date", () => {
    expect(orderDepositFields(undefined, 25, issue)).toEqual({
      depositPercent: 25,
      depositDueDate: issue,
    });
  });

  it("no explicit percent and no effective default leaves the keys out entirely", () => {
    expect(orderDepositFields({}, null, issue)).toEqual({});
  });
});
