/**
 * W-1870 r2: the md+ column template of the New sale / Other charge line rows and their header (one place, so the
 * header and every row agree). Literal classes, so Tailwind sees them. Columns: item, qty, rate, [discount],
 * [avg. cost], [tax], amount, remove. A sale line has no discount or tax slot, so it has no empty slots either.
 */
export function lineRowGrid(isSale: boolean, showAvgCost: boolean): string {
  if (isSale) {
    return showAvgCost
      ? "md:grid-cols-[1fr_70px_160px_72px_100px_32px]"
      : "md:grid-cols-[1fr_70px_160px_100px_32px]";
  }
  return showAvgCost
    ? "md:grid-cols-[1fr_70px_160px_90px_72px_44px_100px_32px]"
    : "md:grid-cols-[1fr_70px_160px_90px_44px_100px_32px]";
}
