/**
 * An in-memory Prisma `where` for the date-window specs: `OR`, `AND` and the conditions on a row's date (or null date)
 * columns. Every other key matches, so status / method / tenant filters pass through.
 */
export function dateWhereMatches(row: Record<string, unknown>, where: any): boolean {
  return Object.entries(where ?? {}).every(([key, cond]: [string, any]) => {
    if (key === "OR") return cond.some((c: any) => dateWhereMatches(row, c));
    if (key === "AND") return [cond].flat().every((c: any) => dateWhereMatches(row, c));
    const value = row[key];
    if (cond === undefined || !(value === null || value instanceof Date)) return true;
    if (cond === null) return value === null;
    if (value === null) return false;
    const t = value.getTime();
    return (
      (cond.gte === undefined || t >= cond.gte.getTime()) &&
      (cond.gt === undefined || t > cond.gt.getTime()) &&
      (cond.lte === undefined || t <= cond.lte.getTime()) &&
      (cond.lt === undefined || t < cond.lt.getTime()) &&
      (cond.equals === undefined || t === cond.equals.getTime()) &&
      (cond.not === undefined || t !== cond.not.getTime())
    );
  });
}
