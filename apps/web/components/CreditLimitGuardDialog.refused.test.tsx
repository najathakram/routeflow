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
const PLACE = "This order can't be placed right now. Please contact your account manager.";
const EDIT = "This order can't be changed right now. Please contact your account manager.";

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
  it("a place refusal renders the fixed placed sentence, opens no figure dialog, never the server's text", () => {
    const err = refusal({ code: "CREDIT_LIMIT_REFUSED", action: "order", message: "raw $0.00" });
    const { container } = render(<Probe err={err} />);
    expect(screen.getByTestId("toast").textContent).toBe(PLACE);
    expect(container.textContent).not.toMatch(/\$0\.00|raw|Would be|limit \$/i);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an edit refusal renders the fixed changed sentence, never the server's text", () => {
    const err = refusal({ code: "CREDIT_LIMIT_REFUSED", action: "edit", message: "raw $0.00" });
    const { container } = render(<Probe err={err} />);
    expect(screen.getByTestId("toast").textContent).toBe(EDIT);
    expect(container.textContent).not.toMatch(/\$0\.00|raw/i);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("an unknown or absent action gets the placed sentence", () => {
    expect(
      codedToastCopy(refusal({ code: "CREDIT_LIMIT_REFUSED", action: "nope", message: EDIT })),
    ).toBe(PLACE);
    expect(codedToastCopy(refusal({ code: "CREDIT_LIMIT_REFUSED", message: "raw $0.00" }))).toBe(
      PLACE,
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
