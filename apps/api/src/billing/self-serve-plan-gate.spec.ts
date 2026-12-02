import * as fs from "fs";
import * as path from "path";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { SUBSCRIBE_YEARLY_PLAN_MESSAGE } from "./subscribe-cycle-guard";
import {
  isNeverActivated,
  PLAN_PICK_ASK_FOR_LINK_MESSAGE,
  PLAN_PICK_OFF_MESSAGE,
  planGateRefusal,
  selfServePlanGate,
  type PlanGateOp,
} from "./self-serve-plan-gate";

type T = Parameters<typeof selfServePlanGate>[0];
type S = Parameters<typeof selfServePlanGate>[1];

const active: T = { status: "ACTIVE", readOnlyReason: null };
const trial: T = { status: "TRIAL", readOnlyReason: null };
const trialLocked: T = { status: "READ_ONLY", readOnlyReason: "trial_expired" };
const cardSub: S = { stripeSubId: "sub_acme", externalPayment: false };
const noCardSub: S = { stripeSubId: null, externalPayment: false };
const manualSub: S = { stripeSubId: null, externalPayment: true };

const refuse = (code: string) => ({ kind: "REFUSE", code });

describe("selfServePlanGate (SA-774 r6: card first, then active)", () => {
  describe("a card payer (ACTIVE, card subscription, not manual, not link-pending)", () => {
    it("keeps the instant prorated upgrade and downgrade", () => {
      expect(selfServePlanGate(active, cardSub, false, "upgrade")).toEqual({ kind: "PROCEED" });
      expect(selfServePlanGate(active, cardSub, false, "downgrade")).toEqual({ kind: "PROCEED" });
    });
    it("is told to use Change plan when it calls subscribe", () => {
      expect(selfServePlanGate(active, cardSub, false, "subscribe")).toEqual(
        refuse(API_ERROR_CODES.USE_PLAN_CHANGE),
      );
    });
  });

  describe("a business with no card subscription (trial or locked trial)", () => {
    it.each<[string, T]>([
      ["a trial", trial],
      ["a locked trial", trialLocked],
    ])("%s is sent to Checkout for subscribe and upgrade", (_n, tenant) => {
      expect(selfServePlanGate(tenant, noCardSub, false, "subscribe")).toEqual({
        kind: "CHECKOUT",
      });
      expect(selfServePlanGate(tenant, noCardSub, false, "upgrade")).toEqual({ kind: "CHECKOUT" });
    });
    it("is never given a scheduled downgrade; it chooses the plan at checkout", () => {
      expect(selfServePlanGate(trial, noCardSub, false, "downgrade")).toEqual(
        refuse(API_ERROR_CODES.CHOOSE_PLAN_AT_CHECKOUT),
      );
    });
    it("a stale Stripe id on a TRIAL tenant (extendTrial) is still card-less", () => {
      expect(
        selfServePlanGate(
          trial,
          { stripeSubId: "sub_old", externalPayment: false },
          false,
          "upgrade",
        ),
      ).toEqual({ kind: "CHECKOUT" });
    });
  });

  describe("R13 / R14 (SA-1547): subscribe never activates a business that has no card", () => {
    it.each<[string, T]>([
      ["a TRIAL with days left", trial],
      ["a READ_ONLY trial_expired business", trialLocked],
      [
        "a READ_ONLY trial_cancelled business",
        { status: "READ_ONLY", readOnlyReason: "trial_cancelled" },
      ],
    ])("%s: subscribe is CHECKOUT, never PROCEED", (_n, tenant) => {
      expect(selfServePlanGate(tenant, noCardSub, false, "subscribe")).toEqual({
        kind: "CHECKOUT",
      });
    });
  });

  describe("an ACTIVE business with no card and no manual pay: ask us for a link", () => {
    it.each<PlanGateOp>(["subscribe", "upgrade", "downgrade"])(
      "%s is a 409 PLAN_PICK_ASK_FOR_LINK",
      (op) => {
        expect(selfServePlanGate(active, noCardSub, false, op)).toEqual(
          refuse(API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK),
        );
      },
    );
    it("the refusal says what to do", () => {
      expect(planGateRefusal(API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK).getResponse()).toEqual({
        code: API_ERROR_CODES.PLAN_PICK_ASK_FOR_LINK,
        message: PLAN_PICK_ASK_FOR_LINK_MESSAGE,
      });
    });
  });

  describe("manual (external) payment", () => {
    it.each<PlanGateOp>(["subscribe", "upgrade"])(
      "%s is a 409 EXTERNAL_PAYMENT_USE_CATCHUP",
      (op) => {
        expect(selfServePlanGate(active, manualSub, false, op)).toEqual(
          refuse(API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP),
        );
      },
    );
    it("an ACTIVE manual-pay downgrade still proceeds", () => {
      expect(selfServePlanGate(active, manualSub, false, "downgrade")).toEqual({
        kind: "PROCEED",
      });
    });
    it("a non-ACTIVE manual-pay downgrade is refused", () => {
      expect(selfServePlanGate(trialLocked, manualSub, false, "downgrade")).toEqual(
        refuse(API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP),
      );
    });
  });

  describe("link-pending (a Stripe subscription linked, payment not yet activated)", () => {
    it.each<PlanGateOp>(["subscribe", "upgrade", "downgrade"])(
      "%s is refused first with CHECKOUT_PAYMENT_PROCESSING, before every other rule",
      (op) => {
        for (const [t, s] of [
          [trial, cardSub],
          [active, cardSub],
          [active, manualSub],
          [trial, noCardSub],
        ] as [T, S][]) {
          expect(selfServePlanGate(t, s, true, op)).toEqual(
            refuse(API_ERROR_CODES.CHECKOUT_PAYMENT_PROCESSING),
          );
        }
      },
    );
  });
});

describe("isNeverActivated", () => {
  it("is true for TRIAL and for a locked trial", () => {
    expect(isNeverActivated(trial, false)).toBe(true);
    expect(isNeverActivated(trialLocked, false)).toBe(true);
  });
  it("is false for ACTIVE, SUSPENDED and a non-trial READ_ONLY lock", () => {
    expect(isNeverActivated(active, false)).toBe(false);
    expect(isNeverActivated({ status: "SUSPENDED", readOnlyReason: null }, false)).toBe(false);
    expect(isNeverActivated({ status: "READ_ONLY", readOnlyReason: "payment_failed" }, false)).toBe(
      false,
    );
  });
  it("is true for a link-pending tenant that is not ACTIVE, false for one that is", () => {
    expect(isNeverActivated({ status: "SUSPENDED", readOnlyReason: null }, true)).toBe(true);
    expect(isNeverActivated(active, true)).toBe(false);
  });
});

describe("the api's ask-for-a-link sentence is byte-equal to the shared web/mobile copy (SA-C)", () => {
  it("packages/types/plan-pick-copy.ts carries the same sentence", () => {
    const shared = fs.readFileSync(
      path.resolve(__dirname, "../../../../packages/types/plan-pick-copy.ts"),
      "utf8",
    );
    const m = /PLAN_PICK_ASK_FOR_LINK_SENTENCE\s*=\s*"([^"]*)"/.exec(shared);
    expect(m?.[1]).toBe(PLAN_PICK_ASK_FOR_LINK_MESSAGE);
    // AUTOPAY-1 W2.7 (ruling 11/12, owner-revisable): no refusal tells a business to ask for a link
    expect(PLAN_PICK_ASK_FOR_LINK_MESSAGE).toBe(
      "Your plan can't be changed here yet. Contact us to change your plan.",
    );
  });

  it("AUTOPAY-1 W2.7: the invoiced-account refusal sends the business to us, not for a link", () => {
    const body = planGateRefusal(API_ERROR_CODES.EXTERNAL_PAYMENT_USE_CATCHUP).getResponse() as {
      message: string;
    };
    expect(body.message).toBe(
      "Your account is billed by invoice, so plan changes go through us. Contact us to change your plan.",
    );
  });

  it("SA-1347 / SA-C: the yearly-row refusal is byte-equal to the shared copy", () => {
    const shared = fs.readFileSync(
      path.resolve(__dirname, "../../../../packages/types/plan-pick-copy.ts"),
      "utf8",
    );
    expect(/YEARLY_PLAN_PICK_REFUSED_SENTENCE\s*=\s*"([^"]*)"/.exec(shared)?.[1]).toBe(
      SUBSCRIBE_YEARLY_PLAN_MESSAGE,
    );
    expect(SUBSCRIBE_YEARLY_PLAN_MESSAGE).toBe(
      "Your plan is billed yearly, so plan changes go through us. Contact us to change your plan.",
    );
  });

  it("SA-1325 Q1: the plan-pick-off sentence and its reason are byte-equal to the shared copy", () => {
    const shared = fs.readFileSync(
      path.resolve(__dirname, "../../../../packages/types/plan-pick-copy.ts"),
      "utf8",
    );
    expect(/PLAN_PICK_OFF_SENTENCE\s*=\s*"([^"]*)"/.exec(shared)?.[1]).toBe(PLAN_PICK_OFF_MESSAGE);
    expect(/PLAN_PICK_OFF_REASON\s*=\s*"([^"]*)"/.exec(shared)?.[1]).toBe("plan_pick_off");
    expect(PLAN_PICK_OFF_MESSAGE).toBe(
      "Choosing a different plan here isn't available yet. Contact us to change your plan.",
    );
  });
});
