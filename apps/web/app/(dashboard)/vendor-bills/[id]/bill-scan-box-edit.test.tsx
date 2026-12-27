import * as bill from "@/test-utils/bill-scan";
import { installScanClock } from "@/test-utils/scan-clock";
import VendorBillDetailPage from "./page";

/** W-3266: the scan box on a saved draft in Edit: 2 cases of A at 40.00, 3 D, freight. The steps: test-utils/bill-scan. */

jest.mock("next/navigation", () => ({
  useParams: () => ({ id: "bill-1" }),
  useRouter: () => ({ push: jest.fn(), back: jest.fn(), replace: jest.fn() }),
}));
jest.mock("@/lib/api-client", () => {
  const api = () =>
    jest.requireActual<typeof import("@/test-utils/bill-scan")>("@/test-utils/bill-scan").billApi;
  type Api = ReturnType<typeof api>;
  const send = (...a: Parameters<Api["send"]>) => api().send(...a);
  return {
    apiClient: {
      get: (...a: Parameters<Api["get"]>) => api().get(...a),
      post: send,
      patch: send,
      put: send,
    },
  };
});

installScanClock();
beforeEach(() => bill.openBill(VendorBillDetailPage, "saved"));

const REST = "D 3 at 11 = 33 + Freight 1 at 9 = 9";
const A2 = "A 2x5 at 40 = 80";

describe("a saved draft: what is on the bill is what was scanned", () => {
  it.each([
    ["one scan: no old line total goes along", "box A, answer A", `A 3x5 at 40 + ${REST}`],
    [
      "three scans, answered at the same moment",
      "box A, box A, box A, answer A A A",
      `A 5x5 at 40 + ${REST}`,
    ],
    ["scan, then 5 typed", "box A, answer A, qty 0 5", `A 5x5 at 40 + ${REST}`],
    ["5 typed, scan, 4 typed", "qty 0 5, box A, answer A, qty 0 4", `A 4x5 at 40 + ${REST}`],
    ["scan, cost 50 typed", "box A, answer A, cost 0 50", `A 3x5 at 50 + ${REST}`],
    ["scan, 2 typed back", "box A, answer A, qty 0 2", `A 2x5 at 40 + ${REST}`],
    ["2 typed during the scan", "box A, qty 0 2, answer A", `${A2} + ${REST}`],
    ["a new product, twice", "box B, box B, answer B B", `${A2} + ${REST} + B 2 at 2.5`],
    ["a piece code is a line of its own", "box AP, answer AP", `${A2} + ${REST} + A 1 at 8.25`],
    [
      "Add item, then a scan: the empty line is not sent",
      "add, box B, answer B",
      `${A2} + ${REST} + B 1 at 2.5`,
    ],
    [
      "B in A's own field, A in the box",
      "own 0 B, box A, answer A, answer B",
      `B 2x5 at 40 = 80 + ${REST} + A 1x5 at 41.25`,
    ],
    [
      "B in a line's own field, that line removed",
      "box B, answer B, own 0 B, remove 0, box D, answer D, answer B",
      "D 4 at 11 + Freight 1 at 9 = 9 + B 1 at 2.5",
    ],
    ["no scan: the saved bill as it was", "qty 1 4", `${A2} + D 4 at 11 = 33 + Freight 1 at 9 = 9`],
  ])("%s", async (_name, steps, lines) => {
    await bill.run(`${steps}, save`);
    expect(bill.sent()).toBe(lines);
    expect(bill.pressed()).toBe("sent");
  });
});

describe("a saved draft: which line a scan counts on", () => {
  it.each([
    [
      "a purchase order's lot line is left alone",
      { unitLabel: "5 Pieces" },
      "A",
      `${A2} + ${REST} + A 1x5 at 41.25`,
    ],
    [
      "a split child is left alone",
      { familyGroupId: "g1" },
      "A",
      `${A2} + ${REST} + A 1x5 at 41.25`,
    ],
    [
      "another case size is left alone",
      { packSize: 6 },
      "A",
      `A 2x6 at 40 = 80 + ${REST} + A 1x5 at 41.25`,
    ],
    ["a piece code counts on a line by the piece", { packSize: 1 }, "AP", `A 3 at 40 + ${REST}`],
  ])("%s", async (_name, lineOne, code, lines) => {
    await bill.openBill(VendorBillDetailPage, "saved", lineOne);
    await bill.run(`box ${code}, answer ${code}, save`);
    expect(bill.sent()).toBe(lines);
  });
});

describe("a saved draft: Save while a scanned code is looked up", () => {
  it("is busy, sends nothing by itself, and the next press sends what is on the screen", async () => {
    await bill.run("box B, save, answer B");
    expect(bill.timesSent()).toBe(0);
    await bill.run("save");
    expect(bill.sent()).toBe(`${A2} + ${REST} + B 1 at 2.5`);
    expect(bill.pressed()).toBe("busy sent");
  });

  it("an unknown code frees it and is named", async () => {
    await bill.run("box Z, save, answer Z, save");
    expect(bill.pressed()).toBe("busy sent");
    expect(bill.sent()).toBe(`${A2} + ${REST}`);
  });

  it("scan, Cancel, Edit, then the answer: nothing lands, nothing is busy", async () => {
    await bill.run("box A, cancel, edit, answer A, save");
    expect(bill.sent()).toBe(`${A2} + ${REST}`);
    expect(bill.pressed()).toBe("sent");
  });
});
