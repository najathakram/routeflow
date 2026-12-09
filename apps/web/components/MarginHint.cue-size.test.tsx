import * as React from "react";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MarginHint } from "./MarginHint";

jest.mock("@/lib/api/cost-history", () => ({
  useCostHistory: () => ({ data: [], isLoading: false }),
}));

describe("W-1870 r2: the floor cues' size is the caller's choice", () => {
  const props = {
    unitPrice: 1,
    unitCost: 2,
    floor: 3,
    onSetToFloor: jest.fn(),
    onSellAnyway: jest.fn(),
  };

  it("cueSize body sets Set to floor and Sell anyway in text-sm", () => {
    render(<MarginHint {...props} cueSize="body" />);
    expect(screen.getByRole("button", { name: /set to floor/i }).className).toContain("text-sm");
    expect(screen.getByRole("button", { name: /sell anyway/i }).className).toContain("text-sm");
  });

  it("the default stays text-[10px]", () => {
    render(<MarginHint {...props} />);
    expect(screen.getByRole("button", { name: /set to floor/i }).className).toContain(
      "text-[10px]",
    );
    expect(screen.getByRole("button", { name: /sell anyway/i }).className).toContain("text-[10px]");
  });
});

describe("W-1870 polish: the margin figure and the eye", () => {
  const props = {
    unitPrice: 1,
    unitCost: 2,
    floor: 3,
    onSetToFloor: jest.fn(),
    onSellAnyway: jest.fn(),
    productId: "p1",
  };

  it("R2: cueSize body sets the cost/margin figure in text-sm, the default stays text-[10px]", () => {
    const { unmount } = render(<MarginHint {...props} cueSize="body" />);
    expect(screen.getByText(/cost \$2\.00/).className).toContain("text-sm");
    unmount();
    render(<MarginHint {...props} />);
    expect(screen.getByText(/cost \$2\.00/).className).toContain("text-[10px]");
  });

  it("R3: the eye has a name on cueSize body only", () => {
    const { unmount } = render(
      <MarginHint {...props} cueSize="body" concealed onToggleConcealed={jest.fn()} />,
    );
    expect(screen.getByTestId("cost-eye")).toHaveAttribute("aria-label", "Show cost & margin");
    unmount();
    render(<MarginHint {...props} concealed onToggleConcealed={jest.fn()} />);
    expect(screen.getByTestId("cost-eye")).not.toHaveAttribute("aria-label");
  });

  it("R3: the eye's accessible name and title are one string", () => {
    render(<MarginHint {...props} cueSize="body" concealed onToggleConcealed={jest.fn()} />);
    const eye = screen.getByTestId("cost-eye");
    expect(eye.getAttribute("aria-label")).toBe(eye.getAttribute("title"));
  });

  it("R3: focus stays on the eye button after it toggles", async () => {
    const user = userEvent.setup();
    function Host() {
      const [concealed, setConcealed] = React.useState(true);
      return (
        <MarginHint
          {...props}
          cueSize="body"
          concealed={concealed}
          onToggleConcealed={() => setConcealed((v) => !v)}
        />
      );
    }
    render(<Host />);
    await user.click(screen.getByTestId("cost-eye"));
    expect(screen.getByTestId("cost-eye-off")).toHaveFocus();
    await user.click(screen.getByTestId("cost-eye-off"));
    expect(screen.getByTestId("cost-eye")).toHaveFocus();
  });

  it("R3: the hide button has a name on cueSize body", () => {
    render(<MarginHint {...props} cueSize="body" onToggleConcealed={jest.fn()} />);
    expect(screen.getByTestId("cost-eye-off")).toHaveAttribute("aria-label", "Hide cost");
  });
});
