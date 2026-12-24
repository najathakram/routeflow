import { render, screen } from "@testing-library/react";
import { WhatsNextBanner } from "./WhatsNextBanner";

/** W-2861: "payment received" is said only when money came in. */
describe("WhatsNextBanner: paid by credit alone", () => {
  it("PARTIAL", () => {
    render(<WhatsNextBanner state="PARTIAL" lateBy="" partial creditOnly balanceDue={40} />);
    expect(screen.getByText("Credit applied.")).toBeInTheDocument();
    expect(screen.queryByText(/payment received/i)).not.toBeInTheDocument();
  });

  it("OVERDUE with a part paid", () => {
    render(
      <WhatsNextBanner state="OVERDUE" lateBy=" by 3 days" partial creditOnly balanceDue={40} />,
    );
    expect(screen.getByText("Credit applied; overdue by 3 days.")).toBeInTheDocument();
    expect(screen.queryByText(/payment received/i)).not.toBeInTheDocument();
  });

  it("money keeps the old words", () => {
    render(<WhatsNextBanner state="PARTIAL" lateBy="" partial balanceDue={40} />);
    expect(screen.getByText("Partial payment received.")).toBeInTheDocument();
  });
});
