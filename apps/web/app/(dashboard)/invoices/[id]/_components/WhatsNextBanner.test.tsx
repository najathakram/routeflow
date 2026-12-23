import { render, screen } from "@testing-library/react";
import { WhatsNextBanner } from "./WhatsNextBanner";

/** W-1870 r2: the banner no longer repeats "sent" (the ribbon, send line and timeline already say it). */
describe("WhatsNextBanner SENT / VIEWED", () => {
  it.each(["SENT", "VIEWED"])(
    "%s: no lead sentence, the record-payment sentence stays",
    (state) => {
      render(<WhatsNextBanner state={state} lateBy="" partial={false} balanceDue={40} />);
      expect(screen.queryByText(/Invoice has been sent/)).not.toBeInTheDocument();
      expect(screen.getByText(/Record payment as soon as you receive it\./)).toBeInTheDocument();
    },
  );

  it.each(["SENT", "VIEWED"])("%s with nothing owed (overpaid): no banner (W-2890)", (state) => {
    const { container } = render(
      <WhatsNextBanner state={state} lateBy="" partial={false} balanceDue={0} />,
    );
    expect(container).toBeEmptyDOMElement();
  });
});
