import * as React from "react";
import { fireEvent, render, screen } from "@testing-library/react";
import { UnsavedBar } from "./UnsavedBar";

describe("UnsavedBar (W-1954 A2b)", () => {
  it("with nothing staged no bar or review is in the tab order", () => {
    const { container } = render(<UnsavedBar count={0} needAnswer={0} onDiscard={jest.fn()} />);
    expect(container).toBeEmptyDOMElement();
    expect(document.querySelectorAll("button, a, input, [tabindex]")).toHaveLength(0);
  });

  it("says how many are unsaved and how many need an answer", () => {
    render(<UnsavedBar count={2} needAnswer={1} onDiscard={jest.fn()} />);
    expect(screen.getByText("2 changes not saved · 1 change needs an answer")).toBeInTheDocument();
    render(<UnsavedBar count={1} needAnswer={0} onDiscard={jest.fn()} />);
    expect(screen.getByText("1 change not saved")).toBeInTheDocument();
    render(<UnsavedBar count={3} needAnswer={2} onDiscard={jest.fn()} />);
    expect(screen.getByText("3 changes not saved · 2 changes need an answer")).toBeInTheDocument();
  });

  it("Discard asks the parent; Review and Save is only there when review exists", () => {
    const onDiscard = jest.fn();
    const { rerender } = render(<UnsavedBar count={1} needAnswer={0} onDiscard={onDiscard} />);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onDiscard).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Review and Save" })).toBeNull();
    const onReview = jest.fn();
    rerender(<UnsavedBar count={1} needAnswer={0} onDiscard={onDiscard} onReview={onReview} />);
    fireEvent.click(screen.getByRole("button", { name: "Review and Save" }));
    expect(onReview).toHaveBeenCalled();
  });
});

describe("UnsavedBar names the change and the answer (W-1954 A2c)", () => {
  it("says which change needs what, not only how many", () => {
    render(
      <UnsavedBar count={1} needAnswer={1} asks={["Recurring routes"]} onDiscard={jest.fn()} />,
    );
    expect(
      screen.getByText("1 change not saved · Recurring routes: choose how long it's free"),
    ).toBeInTheDocument();
    render(<UnsavedBar count={2} needAnswer={2} asks={["A", "B"]} onDiscard={jest.fn()} />);
    expect(
      screen.getByText("2 changes not saved · A, B: choose how long each is free"),
    ).toBeInTheDocument();
  });
});
