import { renderToStaticMarkup } from "react-dom/server";
import { loadPalette, loadSitePalette, paletteCss } from "@routeflow/types/brand";
import { BrandTokens } from "./BrandTokens";
import { brandTokensTag } from "@/lib/static-site-page";

describe("BrandTokens", () => {
  it("renders the one brand-tokens style with the site's palette, as the static pages get it", () => {
    const html = renderToStaticMarkup(<BrandTokens />);
    expect(html).toBe(brandTokensTag(loadSitePalette()));
    expect(html).toContain(paletteCss(loadSitePalette()));
    expect(html).not.toContain(paletteCss(loadPalette()));
    expect(html.match(/<style id="brand-tokens">/g)).toHaveLength(1);
  });

  it("gives the app surface the app's own colours, without the site's blues", () => {
    const html = renderToStaticMarkup(<BrandTokens surface="app" />);
    expect(html).toContain(paletteCss(loadPalette()));
    expect(html).not.toContain(paletteCss(loadSitePalette()));
  });
});
