import { toCustomerOrder } from "../common/staff-only-fields";
import { buildStatusUpdateData } from "./order-status-claim";
import {
  changeRequestLine,
  notesWithoutStatusLines,
  reopenedLine,
  revertedLine,
  standingOrderLine,
} from "./order-status-lines";

/** W-3206: a customer never reads the status lines; typed notes stay word for word. */
const line = (reason: string, status = "CONFIRMED") =>
  buildStatusUpdateData(
    {
      deliveredAt: null,
      orderDate: new Date(),
      fulfillPath: "ROUTE",
      shippedAt: null,
      notes: null,
    },
    status as never,
    { isDeliveredDemotion: false, reason },
  ).statusNote as string;
const seen = (notes: string | null) => toCustomerOrder({ id: "o1", notes }).notes;

describe("W-3206 status lines in customer order answers", () => {
  it.each([
    "qa check",
    "see [ticket 4] and ] more",
    "first\nsecond",
    "a]\nb]\n\nc",
    "crlf]\r\nrest",
  ])("cuts the whole line of a new reason %j", (reason) => {
    expect(seen(`Gate 4${line(reason)}\nRing twice`)).toBe("Gate 4\nRing twice");
  });

  it("leaves no notes when only status lines are there", () => {
    expect(seen(`${line("qa check")}${line("dup", "CANCELLED")}`)).toBeNull();
    expect(seen(reopenedLine())).toBeNull();
  });

  it("cuts the reopen and reverted lines, and keeps what was typed after them", () => {
    expect(seen(`Gate 4\n${reopenedLine()}${revertedLine()}\nNo peanuts`)).toBe(
      "Gate 4\nNo peanuts",
    );
    expect(seen(`${revertedLine()}\nNo peanuts`)).toBe("No peanuts");
  });

  // Stored before the fix, in whatever locale the server ran.
  it.each(["12/26/2026", "26/12/2026", "2026-12-26", "26.12.2026", "26. 12. 2026", "٢٦‏/١٢‏/٢٠٢٦"])(
    "cuts an old line dated %s",
    (d) => {
      expect(seen(`A\n[${d} – status changed to CANCELLED: x\ny]\n[Reopened ${d}]\nB]`)).toBe(
        "A\nB]",
      );
    },
  );

  // The one leftover: an old reason with a line ending "]" reads like a typed note after the line.
  it("never cuts past the first ] that ends a line of an old reason", () => {
    expect(seen("\n[1/2/2026 – status changed to PENDING: a]\nb]")).toBe("b]");
  });

  it.each([
    "[status changed to CONFIRMED: by phone]",
    "[12/26/2026 - status changed to CONFIRMED: typed with a hyphen]",
    "[12/26/2026 – status changed to supplier: new one]",
    "Note [12/26/2026 – status changed to CONFIRMED: quoted mid-line]",
    "[Reopened the gate]",
    "[Reopened 2 boxes]",
    "[12/26/2026 – items edited by me]",
    "  keep my spacing \n\n",
    "",
  ])("keeps a typed note %j", (text) => {
    expect(seen(text)).toBe(text);
  });

  // W-3737: RouteFlow's own first line of an order it made, as stored
  it.each([
    "Auto-generated from standing order: Acme weekly",
    "Auto-generated from standing order: Acme weekly (1 regulated line(s) skipped — license not verified)",
    "Auto-generated from standing order: Acme weekly (1 regulated line(s) skipped — license not verified) (2 item(s) skipped — no longer available)",
    "From change request on order #ORD-1 (not on truck)",
  ])("cuts %j, and keeps what was typed around it", (own) => {
    expect(seen(own)).toBeNull();
    expect(seen(`${own}\nGate 4`)).toBe("Gate 4");
    expect(seen(`Gate 4\r\n${own}\r\nNo peanuts`)).toBe("Gate 4\r\nNo peanuts");
    expect(seen(`${own}${line("qa check")}\nGate 4`)).toBe("Gate 4");
  });

  it("cuts what the two writers write today, a template name on two lines included", () => {
    expect(standingOrderLine("Acme\nweekly", " (x)")).toBe(
      "Auto-generated from standing order: Acme weekly (x)",
    );
    expect(changeRequestLine("ORD-1")).toBe("From change request on order #ORD-1 (not on truck)");
  });

  it.each([
    "See: Auto-generated from standing order: Acme",
    "From change request on order #ORD-1 (not on truck), call first",
    "From change request on order 7",
  ])("keeps a typed line that only resembles one: %j", (text) => {
    expect(seen(text)).toBe(text);
  });

  it("changes no other value and never the input", () => {
    const order = { id: "o1", notes: line("qa") };
    toCustomerOrder(order);
    expect(order.notes).toContain("qa");
    expect(notesWithoutStatusLines(null)).toBeNull();
  });
});
