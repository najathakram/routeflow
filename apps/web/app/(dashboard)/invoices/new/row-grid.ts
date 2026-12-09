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
  // W-1887: the product track has a real floor (a bare 1fr collapsed to 0 beside 360+ px of fixed tracks), and the
  // Avg. cost column exists only from 2xl; below it the template is the one without it (the figure shows in the aids row).
  if (isSale) {
    // W-1870 PR-10: the product floor is 200 (names no longer ellipsize at 1280 with the sidebar open); Qty, Rate and
    // Amount give back 6 + 44 + 16 px for it (Rate's chip is w-max from md, so it never needed the column).
    const base = "md:grid-cols-[minmax(200px,1fr)_64px_100px_84px_32px]";
    return showAvgCost
      ? `${base} 2xl:grid-cols-[minmax(200px,1fr)_64px_100px_72px_84px_32px]`
      : base;
  }
  const base = "md:grid-cols-[minmax(140px,1fr)_56px_96px_64px_32px_72px_28px] md:gap-x-1";
  return showAvgCost
    ? `${base} 2xl:grid-cols-[minmax(140px,1fr)_48px_80px_64px_44px_24px_64px_24px]`
    : base;
}

/**
 * W-1887: the md+ column template of the invoice EDIT line rows and their header (one place, like lineRowGrid).
 * The description track has a real floor, so it never collapses to the 22 px / 0 px the old bare 1fr gave.
 */
export const EDIT_LINE_GRID =
  "md:grid-cols-[minmax(140px,1fr)_68px_140px_70px_60px_80px_28px] md:gap-1.5";
