import type { RouteRun } from "@/lib/api/routes";
import { runStopCounts } from "./run-stop-counts";

const stop = (status: string, skipReason: string | null = null) => ({ status, skipReason });
const counts = (stops: object[], listed = stops.length) =>
  runStopCounts({ stops, _count: { stops: listed } } as unknown as RouteRun);
const EMPTIED = stop("SKIPPED", "Order moved to another customer");

describe("runStopCounts (W-3620)", () => {
  it("only a stop emptied by a move leaves the count; a skipped one is done, as before", () => {
    const others = [
      stop("COMPLETED"),
      stop("SKIPPED"),
      stop("SKIPPED", "Completed at counter"),
      stop("IN_PROGRESS"),
      stop("PENDING"),
    ];
    const asBefore = { total: 5, completed: 1, done: 3 };
    expect(counts(others)).toEqual(asBefore);
    expect(counts([...others, EMPTIED])).toEqual(asBefore);
  });

  it("a stop emptied and opened again counts again; a run with only an emptied stop has none", () => {
    expect(counts([stop("PENDING", EMPTIED.skipReason)])).toEqual({
      total: 1,
      completed: 0,
      done: 0,
    });
    expect(counts([EMPTIED])).toEqual({ total: 0, completed: 0, done: 0 });
    expect(runStopCounts({ _count: { stops: 4 } })).toEqual({ total: 4, completed: 0, done: 0 });
  });
});
