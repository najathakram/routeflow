import { BRAND } from "@routeflow/types/brand";

// The header and footer links of the public site, in one place. They are the same links the
// ready-made pages in public/site carry (header, phone menu, footer); site-frame.test.tsx reads
// those files and fails when the two lists differ, so the React pages that wear the same frame
// (Privacy, Terms, sign-in, sign-up, 404) never say a different thing about where things are.

export const NAV_LINKS = [
  { href: "/product", label: "Product" },
  { href: "/use-cases", label: "Use cases" },
  { href: "/for-stores", label: "Help for stores" },
  { href: "/pricing", label: "Pricing" },
  { href: "/getting-started", label: "Getting started" },
  { href: "/company", label: "Company" },
] as const;

// The three pages the header has no room for sit under Product, where their breadcrumb puts them.
export const MENU_LINKS: readonly { href: string; label: string; sub?: boolean }[] = [
  NAV_LINKS[0],
  { href: "/does-and-doesnt", label: "What it does and doesn’t do", sub: true },
  { href: "/data-in-and-out", label: "Data in and out", sub: true },
  { href: "/security", label: "Security and your data", sub: true },
  ...NAV_LINKS.slice(1),
  { href: "/#faq", label: "Questions" },
  { href: "/buyer/login", label: "Store sign in" },
];

export const FOOTER_COLUMNS = [
  {
    title: "Explore",
    links: [
      ...NAV_LINKS.slice(0, 5),
      { href: "/does-and-doesnt", label: "What it does and doesn’t do" },
      { href: "/data-in-and-out", label: "Data in and out" },
      { href: "/security", label: "Security and your data" },
    ],
  },
  {
    title: "Company",
    links: [
      { href: "/company", label: "About us" },
      { href: "/#faq", label: "Questions" },
      { href: "/contact", label: "Contact" },
    ],
  },
] as const;

export const SITE_EMAIL: string = BRAND.email;
