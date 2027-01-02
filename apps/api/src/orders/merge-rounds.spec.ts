import { BadRequestException, ConflictException } from "@nestjs/common";
import { API_ERROR_CODES } from "../common/api-error-codes";
import { mergeRounds, type MergeRound } from "./merge-rounds";

const conflict = (code: string, more = {}) => new ConflictException({ code, ...more });
const stale = () => conflict(API_ERROR_CODES.ORDER_REVISION_STALE);
const credit = (by = "lowered") => conflict(API_ERROR_CODES.ORDER_EDIT_BELOW_CREDIT, { by });

/** What each round was asked, when the saves are refused in this order (then saved), and how it ended. */
async function play(refusals: Error[]) {
  const asked: string[] = [];
  const left = [...refusals];
  const end = await mergeRounds(async ({ prices, check }: MergeRound) => {
    asked.push(check ? prices : `${prices}, unchecked`);
    const refusal = left.shift();
    if (refusal) throw refusal;
    return "saved";
  })().catch((e: unknown) => e);
  return { asked, end };
}

describe("W-3487: the rounds of staff's Merge", () => {
  const [third, unit, other] = [credit(), credit("unit"), new BadRequestException("no")];
  it.each<[string, Error[], string[], unknown]>([
    ["saved at once", [], ["typed"], "saved"],
    ["credit, then a colleague", [credit(), stale()], ["typed", "stay", "stay"], "saved"],
    ["credit every time", [credit(), credit(), third], ["typed", "stay", "asBefore"], third],
    [
      "a colleague before every save",
      [stale(), stale(), stale()],
      ["typed", "typed", "typed", "typed, unchecked"],
      "saved",
    ],
    [
      "a colleague uses up no price, and credit no reading",
      [stale(), credit(), stale(), credit(), stale()],
      ["typed", "typed", "stay", "stay", "asBefore", "asBefore, unchecked"],
      "saved",
    ],
    ["another unit under credit: it may come after the save", [unit], ["typed"], unit],
    ["any other refusal", [other], ["typed"], other],
  ])("%s", async (_case, refusals, asked, end) => {
    expect(await play(refusals)).toEqual({ asked, end });
  });
});
