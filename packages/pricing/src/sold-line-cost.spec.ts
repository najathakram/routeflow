import { soldLineCost } from "./sold-line-cost";

const d = (day: number) => new Date(Date.UTC(2026, 2, day));
const box = (day: number) => ({ at: d(day), pack: 12 });

it.each([
  ["a cost from before a per-box answer was for a box", 24, 12, 1, false, [box(10)], 24],
  ["a cost written after it is for a piece", 24, 1, 11, false, [box(10)], 24],
  ["a cost that was per piece stays one", 120, 2, 1, false, [{ at: d(10), pack: 1 }], 240],
  ["two answers since", 288, 12 * 12, 1, false, [box(10), box(15)], 288],
  ["the answer's own row, stamped before it", 24, 1, 9, true, [box(10)], 24],
  ["the first answer's own row, before a second", 288, 1, 9, true, [box(10), box(15)], 24],
  ["no answer", 120, 2, 1, false, [], 240],
  ["an own row whose answer is gone", 24, 1, 9, true, [], 24],
])("W-1999: %s", (_case, pieces, cost, written, byAnswer, answers, total) => {
  expect(soldLineCost(pieces, { cost, writtenAt: d(written), byAnswer }, answers)).toBe(total);
});
