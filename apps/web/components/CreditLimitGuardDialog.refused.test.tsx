import * as React from "react";
import { render, screen } from "@testing-library/react";
jest.mock("next/navigation", () => ({ useRouter: () => ({ push: jest.fn() }) }));

import { codedToastCopy } from "@/lib/generic-toast-copy";
import { useCreditLimitGuard } from "./CreditLimitGuardDialog";

/**
 * W-1963: a credit refusal told to a reader who may not see the figures (409 CREDIT_LIMIT_REFUSED) never opens the
 * figure dialog; it reads as the api's sentence, with no "$0.00". Office roles still get the figure dialog.
 */
const refusal = (data: Record<string, unknown>) => ({ response: { status: 409, data } });
const SENTENCE = "This order can't be changed right now. Please contact your account manager.";

function Probe({ err }: { err: unknown }) {
  const credit = useCreditLimitGuard("cust-1");
  const [opened, setOpened] = React.useState<boolean | null>(null);
  React.useEffect(() => {
    setOpened(credit.caught(err));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once per error
  }, [err]);
  return (
    <div>
      <p data-testid="toast">{opened === false ? codedToastCopy(err) : ""}</p>
      {credit.dialog}
    </div>
  );
}

describe("CREDIT_LIMIT_REFUSED on the web", () => {
  it("renders the server's sentence, opens no figure dialog and shows no $0.00", () => {
    const err = refusal({ code: "CREDIT_LIMIT_REFUSED", message: SENTENCE });
    const { container } = render(<Probe err={err} />);
    expect(screen.getByTestId("toast").textContent).toBe(SENTENCE);
    expect(container.textContent).not.toMatch(/\$0\.00|Would be|limit \$/i);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an unknown message falls back to the placed sentence, never a figure", () => {
    expect(codedToastCopy(refusal({ code: "CREDIT_LIMIT_REFUSED", message: "raw $0.00" }))).toBe(
      "This order can't be placed right now. Please contact your account manager.",
    );
  });

  it("control: CREDIT_LIMIT_EXCEEDED with figures still opens the figure dialog", () => {
    const err = refusal({
      code: "CREDIT_LIMIT_EXCEEDED",
      limit: 100,
      exposure: 140.5,
      message: "x",
    });
    render(<Probe err={err} />);
    expect(screen.getByRole("dialog")).toBeTruthy();
    expect(document.body.textContent).toMatch(/\$100\.00/);
    expect(document.body.textContent).toMatch(/\$140\.50/);
  });
});
