"use client";

import * as React from "react";

interface PageTitleContextValue {
  title: string;
  /** True when the current page renders its own visible <h1> (OB-13). */
  pageHasH1: boolean;
  setTitle: (title: string, opts?: { pageHasH1?: boolean }) => void;
}

const PageTitleContext = React.createContext<PageTitleContextValue>({
  title: "",
  pageHasH1: false,
  setTitle: () => {},
});

const APP_NAME = "RouteFlow";

export function PageTitleProvider({ children }: { children: React.ReactNode }) {
  const [title, setTitleState] = React.useState("");
  const [pageHasH1, setPageHasH1] = React.useState(false);

  const setTitle = React.useCallback((newTitle: string, opts?: { pageHasH1?: boolean }) => {
    setTitleState(newTitle);
    setPageHasH1(opts?.pageHasH1 === true);
    // Also update the browser tab title
    document.title = newTitle ? `${newTitle} | ${APP_NAME}` : APP_NAME;
  }, []);

  return (
    <PageTitleContext.Provider value={{ title, pageHasH1, setTitle }}>
      {children}
    </PageTitleContext.Provider>
  );
}

export function usePageTitle() {
  return React.useContext(PageTitleContext);
}

/**
 * The top bar's page heading (OB-13). The visible title is the page's own heading
 * (PageHeader's h2, or a page's own h1), so this one is visually hidden for screen
 * readers. When the page says it already renders its own h1, no heading is rendered
 * here, so there is still exactly one h1.
 */
export function PageTitleHeading() {
  const { title, pageHasH1 } = usePageTitle();
  if (!title || pageHasH1) return null;
  return <h1 className="sr-only">{title}</h1>;
}
