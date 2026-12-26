import * as React from "react";
import { render, screen, fireEvent, act } from "@testing-library/react";
import { ToastProvider, useToast, type ToastData } from "@routeflow/ui/web";

/** W-2970: a toast with no set time stays long enough to read: the longer of 4 s and words / 4 + 1 s. */
function Harness({ data }: { data: Omit<ToastData, "id"> }) {
  const { toast } = useToast();
  return <button onClick={() => toast(data)}>show</button>;
}

/** Shows the toast and checks it is still up just before `ms` and gone at `ms`. */
function expectShownFor(data: Omit<ToastData, "id">, ms: number) {
  render(
    <ToastProvider>
      <Harness data={data} />
    </ToastProvider>,
  );
  fireEvent.click(screen.getByText("show"));
  act(() => jest.advanceTimersByTime(ms - 1));
  expect(screen.queryByLabelText("Dismiss")).not.toBeNull();
  act(() => jest.advanceTimersByTime(1));
  expect(screen.queryByLabelText("Dismiss")).toBeNull();
}

const words = (n: number) => Array(n).fill("word").join(" ");

describe("toast on-screen time", () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  it("a short message stays 4 s", () => {
    expectShownFor({ title: "Saved" }, 4000);
  });

  it("24 words, title and text together, stay 7 s", () => {
    expectShownFor({ title: words(4), description: words(20) }, 7000);
  });

  it("counts the words inside a node", () => {
    const node = (
      <span>
        {words(12)} <b>{words(12)}</b>
      </span>
    ) as unknown as string;
    expectShownFor({ title: node }, 7000);
  });

  it("keeps a set time, shorter or longer than the reading time", () => {
    expectShownFor({ title: words(24), duration: 2500 }, 2500);
  });
});
