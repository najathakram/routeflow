import { ID_CHUNK } from "./id-chunks";
import { returnedCost } from "./returned-cost";

// Postgres takes 32,766 values in one statement, so no read may send the range's memos at once
describe("returned cost, the size of its reads", () => {
  it("sends the memos of the range in batches", async () => {
    const memos = Array.from({ length: ID_CHUNK * 2 + 1 }, (_, i) => ({ id: `m${i}` }));
    const lists: number[] = [];
    const db = {
      creditNote: { findMany: async () => memos },
      return: {
        findMany: async ({ where }: { where: { creditNoteId?: { in?: string[] } } }) => {
          lists.push(where.creditNoteId?.in?.length ?? 0); // the cash refunds' read sends no list
          return [];
        },
      },
    } as unknown as Parameters<typeof returnedCost>[0];

    await returnedCost(db, { from: new Date("2026-03-01"), to: new Date("2026-03-31") });

    expect(Math.max(...lists)).toBe(ID_CHUNK);
    expect(lists.reduce((a, b) => a + b, 0)).toBe(memos.length);
  });
});
