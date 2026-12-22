import { readFileSync } from "fs";
import { join } from "path";
import { API_ERROR_CODES } from "@routeflow/types";
import { refusal } from "@/test-utils/global-error-toast";
import { handleMutationError } from "./mutation-error-toast";

/**
 * W-2529: three send refusals keep their instruction in the app-wide toast. The server sentences are read
 * from the API source, so a reworded refusal fails here instead of falling back to the generic line.
 */
const apiSource = (file: string) => readFileSync(join(__dirname, "../../api/src", file), "utf8");
const fromApi = (file: string, pattern: RegExp): string => {
  const found = pattern.exec(apiSource(file));
  if (!found) throw new Error(`${pattern} not found in ${file}`);
  return found[1];
};
const GUARD = "invoices/invoice-send-guard.ts";

describe("send refusals through the app-wide handler", () => {
  it.each([
    [
      "ORDER_REVIEW_REQUIRED",
      409,
      {
        code: API_ERROR_CODES.ORDER_REVIEW_REQUIRED,
        message: fromApi(
          "orders/offline/order-review-gate.ts",
          /ORDER_REVIEW_REQUIRED,\s*message: "([^"]+)"/,
        ),
      },
      "This order has a price change to review. Open the order, review it, then try again.",
    ],
    [
      "voided during the email",
      400,
      { message: fromApi(GUARD, /VOIDED_DURING_EMAIL =\s*"([^"]+)"/) },
      "This invoice was voided while its email was going out. The customer received it, but it wasn't marked sent.",
    ],
    [
      "already voided",
      400,
      { message: fromApi(GUARD, /emailSent \? VOIDED_DURING_EMAIL : "([^"]+)"/) },
      "This invoice is voided, so it can't be sent.",
    ],
  ])("%s", (_name, status, body, title) => {
    const toast = jest.fn();
    handleMutationError(refusal(status, body), undefined, toast, { push: jest.fn() });
    expect(toast.mock.calls).toEqual([[{ title, variant: "error" }]]);
  });
});
