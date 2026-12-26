import {
  RETURN_ALREADY_RESOLVED_COPY,
  RETURN_MIXED_UNIT_PRODUCT_COPY,
  UNCONFIRMED_COPY,
} from "./credit-note-error-copy";
import {
  createReturnErrorText,
  isCreateReturnRefusal,
  resolveReturnErrorText,
} from "./return-error-text";

const refusal = (status: number, data: Record<string, unknown>) => ({ response: { status, data } });

describe("createReturnErrorText", () => {
  it("shows the server's cap refusal: the form cannot know what earlier returns took", () => {
    const message = "Return qty exceeds what is left on this line: 100 pcs (10 boxes).";
    expect(createReturnErrorText(refusal(400, { message }))).toBe(message);
  });

  it("shows the server's sentence when the line is already fully back", () => {
    const message =
      "Return qty (2) exceeds remaining returnable qty (0) for Widget. Already returned: 4 of 4.";
    expect(createReturnErrorText(refusal(400, { message }))).toBe(message);
    expect(isCreateReturnRefusal(refusal(400, { message }))).toBe(true); // no general toast over it
  });

  it("shows the server's count-shape sentence", () => {
    const message = "This line is counted in its own unit: send qty.";
    expect(createReturnErrorText(refusal(400, { code: "RETURN_LINE_COUNT_SHAPE", message }))).toBe(
      message,
    );
  });

  it("gives a mixed-unit refusal fixed copy, coded or plain, and never its product id", () => {
    const message = "Product 123e4567 is on order lines with different pack sizes (10, 12).";
    expect(createReturnErrorText(refusal(409, { message }))).toBe(RETURN_MIXED_UNIT_PRODUCT_COPY);
    expect(
      createReturnErrorText(refusal(409, { code: "RETURN_MIXED_UNIT_PRODUCT", message })),
    ).toBe(RETURN_MIXED_UNIT_PRODUCT_COPY);
  });

  it("keeps the fallback for everything else", () => {
    const fallback = "Please try again.";
    expect(createReturnErrorText(new Error("Network Error"))).toBe(fallback);
    expect(createReturnErrorText(refusal(500, { message: "Internal server error" }))).toBe(
      fallback,
    );
    expect(
      createReturnErrorText(refusal(400, { message: "Invalid reason for product p-1." })),
    ).toBe(fallback);
    expect(createReturnErrorText(refusal(400, { message: ["items must be an array"] }))).toBe(
      fallback,
    );
    expect(
      createReturnErrorText(refusal(409, { code: "RETURN_LINE_NOT_ON_ORDER", message: "x" })),
    ).toBe(fallback);
  });
});

describe("resolveReturnErrorText", () => {
  const TRUE_ONLY_WHEN_REFUSED = /Nothing was refunded|stays received/;

  it.each([
    ["the second tab", 400, "Only RECEIVED returns can be refunded"],
    ["two at the same moment", 409, "Only RECEIVED returns can be refunded"],
    ["the return is gone", 404, "Return not found"],
  ])("%s: already settled, never that nothing was refunded", (_name, status, message) => {
    const text = resolveReturnErrorText(
      refusal(status, { code: "RETURN_ALREADY_RESOLVED", message }),
    );
    expect(text).toBe(RETURN_ALREADY_RESOLVED_COPY);
    expect(text).not.toMatch(TRUE_ONLY_WHEN_REFUSED);
  });

  it("a lost answer may have paid: check first", () => {
    const text = resolveReturnErrorText(Object.assign(new Error("Network Error"), { request: {} }));
    expect(text).toBe(UNCONFIRMED_COPY);
    expect(text).not.toMatch(TRUE_ONLY_WHEN_REFUSED);
  });

  it("any other refusal: the server's sentence, one full stop, then what is true of the goods", () => {
    const rest =
      "Nothing was refunded. The return stays received, and goods already back in stock stay there.";
    for (const message of ["No room on INV-7", "No room on INV-7."])
      expect(resolveReturnErrorText(refusal(400, { message }))).toBe(`No room on INV-7. ${rest}`);
  });
});
