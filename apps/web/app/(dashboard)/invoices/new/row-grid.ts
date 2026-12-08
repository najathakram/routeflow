/**
 * W-1870 r2: the md+ column template of the New sale / Other charge line rows and their header (one place, so the
 * header and every row agree). Literal classes, so Tailwind sees them. Columns: item, qty, rate, [discount],
 * [avg. cost], [tax], amount, remove. A sale line has no discount or tax slot, so it has no empty slots either.
 *
 * Other charge has up to 8 columns in a card about 626 px wide at 1440 and 657 px at 768 (the widths the review
 * measured), so its fixed columns are slim and its gap is 4 px: the description keeps at least 200 px at 1440 and
 * 120 px at 768, Avg. cost on or off (the arithmetic is pinned in page.row-layout.test.tsx). A sale row has room
 * for the wide Rate column.
 */
export function lineRowGrid(isSale: boolean, showAvgCost: boolean): string {
  if (isSale) {
    return showAvgCost
      ? "md:grid-cols-[1fr_70px_160px_72px_100px_32px]"
      : "md:grid-cols-[1fr_70px_160px_100px_32px]";
  }
  return showAvgCost
    ? "md:grid-cols-[minmax(120px,1fr)_56px_96px_64px_48px_32px_72px_28px] md:gap-x-1"
    : "md:grid-cols-[minmax(120px,1fr)_56px_96px_64px_32px_72px_28px] md:gap-x-1";
}
