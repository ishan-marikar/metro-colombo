export const SITE_ORIGIN = "https://metro.manasa.ai";
export const SITE_NAME = "Metro Colombo";
const SHARE_IMAGE = `${SITE_ORIGIN}/og.jpg`;
const SHARE_IMAGE_ALT =
  "A map of Colombo with Lanka Metro buses moving along their routes";

export interface SeoPage {
  path: string;
  title: string;
  description: string;
}

export const HOME_PAGE: SeoPage = {
  path: "/",
  title: "Lanka Metro buses in Colombo: live map, times and fares",
  description:
    "See every Lanka Metro (LMT) bus live on the map, plan a trip around Colombo and check times and fares. Free, no account, no NIC. Unofficial.",
};

export const DOCS_PAGE: SeoPage = {
  path: "/docs",
  title: "Lanka Metro bus API: routes, timetables and live positions",
  description:
    "A free, unofficial JSON API for Lanka Metro Transit in Colombo: routes, stops, journey plans, fares and live bus positions. No key, open CORS.",
};

export const DATA_PAGE: SeoPage = {
  path: "/data",
  title: "Lanka Metro bus data: every GPS position, for DuckDB",
  description:
    "Every Lanka Metro bus position recorded in Colombo since October 2026, published as Parquet with a DuckDB catalog, GTFS and GTFS-Realtime. Free to query.",
};

/** Pages that get their own HTML file, named after the path so `/docs` serves `docs.html`. */
export const EXTRA_PAGES = [DOCS_PAGE, DATA_PAGE];

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");

const structuredData = (page: SeoPage) => ({
  "@context": "https://schema.org",
  "@type": "WebApplication",
  name: SITE_NAME,
  alternateName: ["Lanka Metro", "Lanka Metro bus tracker"],
  url: `${SITE_ORIGIN}/`,
  description: page.description,
  applicationCategory: "TravelApplication",
  operatingSystem: "Any",
  browserRequirements: "Requires JavaScript",
  isAccessibleForFree: true,
  inLanguage: ["en", "si", "ta"],
  areaServed: { "@type": "City", name: "Colombo" },
  offers: { "@type": "Offer", price: "0", priceCurrency: "LKR" },
});

export function headTags(page: SeoPage): string {
  const url = `${SITE_ORIGIN}${page.path}`;
  const title = escapeHtml(page.title);
  const description = escapeHtml(page.description);
  const tags = [
    `<title>${title}</title>`,
    `<meta name="description" content="${description}" />`,
    `<link rel="canonical" href="${url}" />`,
    `<meta property="og:type" content="website" />`,
    `<meta property="og:site_name" content="${SITE_NAME}" />`,
    `<meta property="og:url" content="${url}" />`,
    `<meta property="og:title" content="${title}" />`,
    `<meta property="og:description" content="${description}" />`,
    `<meta property="og:image" content="${SHARE_IMAGE}" />`,
    `<meta property="og:image:width" content="1200" />`,
    `<meta property="og:image:height" content="630" />`,
    `<meta property="og:image:alt" content="${SHARE_IMAGE_ALT}" />`,
    `<meta name="twitter:card" content="summary_large_image" />`,
  ];
  if (page.path === "/")
    tags.push(
      `<script type="application/ld+json">${JSON.stringify(structuredData(page)).replaceAll("<", "\\u003c")}</script>`,
    );
  return tags.join("\n    ");
}

const BLOCK = /<!--seo-->[\s\S]*?<!--\/seo-->/;

/** Swaps the tags between the `<!--seo-->` markers of an HTML document for a page's own. */
export function withHeadTags(html: string, page: SeoPage): string {
  if (!BLOCK.test(html)) throw new Error("index.html has no <!--seo--> block");
  return html.replace(BLOCK, () => `<!--seo-->${headTags(page)}<!--/seo-->`);
}

export const pageFileName = (page: SeoPage) => `${page.path.slice(1)}.html`;
