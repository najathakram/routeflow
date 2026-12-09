import * as React from "react";
import { render, screen, act } from "@testing-library/react";
import { PageTitleHeading, PageTitleProvider, usePageTitle } from "./page-title-context";

function SetTitle({ title, pageHasH1 }: { title: string; pageHasH1?: boolean }) {
  const { setTitle } = usePageTitle();
  React.useEffect(() => {
    if (pageHasH1 === undefined) setTitle(title);
    else setTitle(title, { pageHasH1 });
  }, [setTitle, title, pageHasH1]);
  return null;
}

function Shell({ children }: { children?: React.ReactNode }) {
  return (
    <PageTitleProvider>
      <PageTitleHeading />
      {children}
    </PageTitleProvider>
  );
}

describe("PageTitleHeading (OB-13)", () => {
  it("renders the page title as the single, visually hidden h1 when the page has no h1 of its own", () => {
    render(
      <Shell>
        <SetTitle title="Customers" />
        <h2>Customers</h2>
      </Shell>,
    );
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).toHaveTextContent("Customers");
    expect(h1s[0]).toHaveClass("sr-only");
  });

  it("renders no heading when the page says it already renders its own h1", () => {
    render(
      <Shell>
        <SetTitle title="Drivers" pageHasH1 />
        <h1>Drivers</h1>
      </Shell>,
    );
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]).not.toHaveClass("sr-only");
  });

  it("renders nothing before a title is set", () => {
    render(<Shell />);
    expect(screen.queryByRole("heading")).toBeNull();
  });

  it("leaves the browser tab title unchanged by the flag", () => {
    render(
      <Shell>
        <SetTitle title="Returns" pageHasH1 />
      </Shell>,
    );
    expect(document.title).toBe("Returns | RouteFlow");
    act(() => {});
  });
});
