/** W-3064: a payment table's date is the business's day (the server's `collectedDayOf`), not the browser's. */
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { useIsoDate } from "./day-label";

function formatter(settings?: { timezone: string | null }) {
  const client = new QueryClient();
  if (settings) client.setQueryData(["settings"], settings);
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return renderHook(() => useIsoDate(), { wrapper }).result.current;
}

describe("useIsoDate", () => {
  it("a real moment takes the business's day, a typed day keeps its own", () => {
    const day = formatter({ timezone: "Australia/Sydney" });
    expect(day("2026-12-24T20:00:00.000Z")).toBe("Dec 25, 2026");
    expect(day("2026-12-24T00:00:00.000Z")).toBe("Dec 24, 2026");
    expect(formatter({ timezone: "America/Chicago" })("2026-12-25T02:00:00.000Z")).toBe(
      "Dec 24, 2026",
    );
  });

  it("a business with no zone reads the UTC day; no value is a dash", () => {
    const day = formatter({ timezone: null });
    expect(day("2026-12-25T02:00:00.000Z")).toBe("Dec 25, 2026");
    expect(day(undefined)).toBe("\u2014");
  });
});
