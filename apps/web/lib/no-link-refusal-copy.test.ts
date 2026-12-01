import * as pickCopy from "@routeflow/types/plan-pick-copy";
import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "./generic-toast-copy";

// AUTOPAY-1 W2.9 (ruling 11/12): no customer refusal sentence tells a business to ask for, or wait for, a link.
const sentenceFor = (code: string) => codedToastCopy({ response: { status: 403, data: { code } } });

describe("W2.9: no refusal sentence sends the business for a link", () => {
  it("no coded toast and no plan-pick sentence mentions a link", () => {
    const sentences = [
      ...Object.values(API_ERROR_CODES).map((c) => sentenceFor(c as string)),
      ...Object.values(pickCopy),
    ].filter((v): v is string => typeof v === "string");
    // "ask for / send / wait for ... a link": the sign-in link and a bill line's product link are not this rule
    expect(sentences.filter((s) => /\b(ask|send|wait)\b[^.]*\blink\b/i.test(s))).toEqual([]);
  });

  it("the two rewritten sentences read as ruled (owner-revisable)", () => {
    expect(pickCopy.PLAN_PICK_ASK_FOR_LINK_SENTENCE).toBe(
      "Your plan can't be changed here yet. Contact us to change your plan.",
    );
    expect(sentenceFor(API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP)).toBe(
      "Your account is billed by invoice, so plan changes go through us. Contact us to change your plan.",
    );
  });
});

// AUTOPAY-1 W2 item 8 / W2.12 (SA-C 7307573633): an unreadable card-first switch says what failed and that nothing changed.
it("W2.12: CARD_FIRST_UNAVAILABLE is worded by code, never the server's message", () => {
  expect(
    codedToastCopy({
      response: {
        status: 503,
        data: { code: API_ERROR_CODES.CARD_FIRST_UNAVAILABLE, message: "raw" },
      },
    }),
  ).toBe("Couldn't change your plan right now. Nothing was changed. Try again in a moment.");
});
