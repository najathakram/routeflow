import * as React from "react";
import { renderWithProviders, screen } from "@/test-utils/render";
import { seedSession } from "@/test-utils/session";
import { AdvanceCreditLines } from "./AdvanceCreditLines";

jest.mock("@/lib/tenant-timezone", () => ({ useTenantTimeZone: () => "America/Chicago" }));
jest.mock("@/lib/api/my-permissions", () => ({
  ...jest.requireActual("@/lib/api/my-permissions"),
  useDeniedGroups: () => [],
}));

const refund = {
  id: "r1",
  status: "PAID" as const,
  amount: 10,
  tender: "CASH",
  reference: null,
  at: "2026-12-14T15:00:00.000Z",
};
const use = {
  id: "u1",
  invoiceId: "inv-9",
  invoiceNumber: "INV-9",
  amount: 40,
  status: "LIVE" as const,
  at: "2026-12-03T15:00:00.000Z",
};

describe("W-1473 U1: the advance card's lines", () => {
  beforeEach(() => seedSession("TENANT_ADMIN"));
  afterEach(() => seedSession(null));

  it("uses then refunds; 'And 2 earlier uses' when more is 2; a row with no uses key renders like today", () => {
    const { container } = renderWithProviders(
      <AdvanceCreditLines
        ap={{ id: "a1", uses: [use], usesMore: 2, refunds: [refund] } as never}
      />,
    );
    const lists = container.querySelectorAll("ul");
    expect(lists[0].getAttribute("aria-label")).toBe("Uses");
    expect(lists[1].getAttribute("aria-label")).toBe("Refunds");
    expect(screen.getByText("And 2 earlier uses")).toBeTruthy();
    expect(screen.getByText(/^Refunded \$10\.00/)).toBeTruthy();
  });

  it("a row with no uses key (an older api) throws nothing and shows only its refunds", () => {
    renderWithProviders(<AdvanceCreditLines ap={{ id: "a1", refunds: [refund] } as never} />);
    expect(screen.queryByRole("list", { name: "Uses" })).toBeNull();
    expect(screen.getByRole("list", { name: "Refunds" })).toBeTruthy();
  });
});
