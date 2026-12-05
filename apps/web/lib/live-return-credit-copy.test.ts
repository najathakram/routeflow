import { API_ERROR_CODES } from "@routeflow/types";
import { codedToastCopy } from "./generic-toast-copy";
import { cancelErrorToastProps, cancelToastCopy } from "./order-cancel-copy";
import {
  LIVE_RETURN_CANCEL_COPY,
  LIVE_RETURN_VOID_COPY,
  cancelLiveReturnCopy,
  liveReturnCreditReturnId,
  viewReturnAction,
} from "./live-return-credit-copy";

const refusal = (extra: Record<string, unknown> = {}) => ({
  response: {
    status: 409,
    data: {
      code: API_ERROR_CODES.INVOICE_HAS_LIVE_RETURN_CREDIT,
      message: "RAW SERVER TEXT",
      ...extra,
    },
  },
});

describe("B1664 live-return credit refusal copy", () => {
  it("the invoice void reads the fixed sentence by code, never the server text", () => {
    const out = codedToastCopy(refusal({ returnId: "ret-1" }));
    expect(out).toBe(LIVE_RETURN_VOID_COPY);
    expect(out).not.toContain("RAW SERVER TEXT");
  });

  it("the order cancel reads its own sentence; other codes fall through", () => {
    expect(cancelLiveReturnCopy(refusal())).toBe(LIVE_RETURN_CANCEL_COPY);
    expect(
      cancelLiveReturnCopy({
        response: { status: 409, data: { code: API_ERROR_CODES.ORDER_HAS_CASH_REFUND } },
      }),
    ).toBeNull();
    expect(cancelLiveReturnCopy(new Error("Network Error"))).toBeNull();
  });

  it("links to the return only when the body names one", () => {
    expect(liveReturnCreditReturnId(refusal({ returnId: "ret-1" }))).toBe("ret-1");
    expect(liveReturnCreditReturnId(refusal())).toBeNull();
    expect(liveReturnCreditReturnId(refusal({ returnId: 7 }))).toBeNull();
    const open = jest.fn();
    const action = viewReturnAction(refusal({ returnId: "ret-1" }), open);
    expect(action?.label).toBe("View return");
    action?.onClick();
    expect(open).toHaveBeenCalledWith("/returns/ret-1");
    expect(viewReturnAction(refusal(), open)).toBeUndefined();
  });
});

describe("B1664 order cancel toast", () => {
  it("shows the cancel sentence and a View return action for the refusal", () => {
    const open = jest.fn();
    expect(cancelToastCopy(refusal({ returnId: "ret-9" }))).toBe(LIVE_RETURN_CANCEL_COPY);
    const props = cancelErrorToastProps(refusal({ returnId: "ret-9" }), open);
    expect(props.variant).toBe("error");
    props.action?.onClick();
    expect(open).toHaveBeenCalledWith("/returns/ret-9");
  });

  it("any other refusal keeps the coded copy chain and has no action", () => {
    const other = {
      response: { status: 409, data: { code: API_ERROR_CODES.ORDER_HAS_CASH_REFUND } },
    };
    expect(cancelToastCopy(other)).toBe(codedToastCopy(other));
    expect(cancelErrorToastProps(other, jest.fn()).action).toBeUndefined();
  });
});
