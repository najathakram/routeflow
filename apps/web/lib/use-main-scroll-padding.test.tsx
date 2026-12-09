import * as React from "react";
import { render } from "@testing-library/react";
import { useMainScrollPadding } from "./use-main-scroll-padding";

function Probe({ h, padBottom }: { h: number; padBottom?: boolean }) {
  useMainScrollPadding(h, { padBottom });
  return null;
}

let main: HTMLElement;
beforeEach(() => {
  main = document.createElement("div");
  main.id = "main-content";
  document.body.appendChild(main);
});
afterEach(() => main.remove());

describe("useMainScrollPadding", () => {
  it("sets scroll-padding-bottom and restores it on unmount", () => {
    main.style.setProperty("scroll-padding-bottom", "5px");
    const { unmount } = render(<Probe h={96} />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("96px");
    expect(main.style.getPropertyValue("padding-bottom")).toBe("");
    unmount();
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("5px");
  });

  it("with padBottom adds the height to padding-bottom and restores it", () => {
    main.style.setProperty("padding-bottom", "20px");
    const { unmount } = render(<Probe h={80} padBottom />);
    expect(main.style.getPropertyValue("padding-bottom")).toBe("100px");
    unmount();
    expect(main.style.getPropertyValue("padding-bottom")).toBe("20px");
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("");
  });

  it("does nothing at height 0 or without #main-content", () => {
    const { unmount } = render(<Probe h={0} padBottom />);
    expect(main.style.getPropertyValue("scroll-padding-bottom")).toBe("");
    unmount();
    main.remove();
    expect(() => render(<Probe h={50} />)).not.toThrow();
  });
});
