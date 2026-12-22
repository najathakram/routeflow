import { loadPalette, loadSitePalette, paletteCss } from "@routeflow/types/brand";

/** Which palette a page wears: the marketing site's bluer blues, or the app's own colours. */
export type BrandSurface = "site" | "app";

/**
 * The palette as `<style id="brand-tokens">:root{--brand-*}`, the same element the ready-made pages
 * get from lib/static-site-page.ts. "site" is palette.json `site` laid over `color`; "app" is
 * `color` alone, for the sign-in family, which wears the site's frame but not its blues (owner 12-21:
 * marketing site only). A server component: the React pages mount it once (lanes 2.6 and B1); the CSS
 * reads colour only through `var(--brand-*)`. Nothing here can carry markup: the reader allows only
 * hyphenated lower-case keys and hex values.
 */
export function BrandTokens({ surface = "site" }: { surface?: BrandSurface }) {
  const palette = surface === "app" ? loadPalette() : loadSitePalette();
  return <style id="brand-tokens" dangerouslySetInnerHTML={{ __html: paletteCss(palette) }} />;
}
