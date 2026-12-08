/**
 * Layout for a KPI tile (CSS only; the shared StatCard is untouched): the label wraps instead of
 * truncating and the value is a size smaller on phones and may break rather than run under the icon.
 */
export const KPI_TILE =
  "min-w-0 [&_p:first-child]:whitespace-normal [&_p:first-child]:overflow-visible [&_p:first-child]:leading-tight [&_p:nth-child(2)]:text-xl sm:[&_p:nth-child(2)]:text-2xl [&_p:nth-child(2)]:break-words";
