/**
 * Layout for a KPI tile: the label wraps instead of truncating and the value is a size smaller on phones.
 * A one-word figure is fitted to its column by the shared StatCard (down to 14px); `break-words` is the
 * fallback for a value of several words.
 */
export const KPI_TILE =
  "min-w-0 [&_p:first-child]:whitespace-normal [&_p:first-child]:overflow-visible [&_p:first-child]:leading-tight [&_p:nth-child(2)]:text-xl sm:[&_p:nth-child(2)]:text-2xl [&_p:nth-child(2)]:break-words";
