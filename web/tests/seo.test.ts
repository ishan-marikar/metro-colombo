import { expect, test } from "vitest";
import {
  DOCS_PAGE,
  EXTRA_PAGES,
  HOME_PAGE,
  headTags,
  pageFileName,
  withHeadTags,
} from "../src/lib/seo";

const shell = "<head><!--seo--><!--/seo--></head>";

test("each page gets its own title, description and canonical link", () => {
  const html = withHeadTags(shell, DOCS_PAGE);
  expect(html).toContain(`<title>${DOCS_PAGE.title}</title>`);
  expect(html).toContain(
    '<link rel="canonical" href="https://metro.manasa.ai/docs" />',
  );
  expect(html).toContain(
    '<meta property="og:url" content="https://metro.manasa.ai/docs" />',
  );
  expect(html).not.toContain(HOME_PAGE.title);
});

test("a page's tags replace the ones already in the document", () => {
  const html = withHeadTags(withHeadTags(shell, HOME_PAGE), DOCS_PAGE);
  expect(html.match(/<title>/g)).toHaveLength(1);
  expect(html).not.toContain("application/ld+json");
});

test("only the home page describes the app as structured data", () => {
  const json = /<script type="application\/ld\+json">(.*)<\/script>/.exec(
    headTags(HOME_PAGE),
  )?.[1];
  expect(JSON.parse(json!)).toMatchObject({
    "@type": "WebApplication",
    url: "https://metro.manasa.ai/",
  });
});

test("text is escaped for HTML", () => {
  const tags = headTags({
    path: "/x",
    title: 'A "B" <C> & D',
    description: "",
  });
  expect(tags).toContain("<title>A &quot;B&quot; &lt;C&gt; &amp; D</title>");
});

test("a document without the markers is refused", () => {
  expect(() => withHeadTags("<head></head>", HOME_PAGE)).toThrow();
});

test("titles and descriptions fit a search result", () => {
  for (const page of [HOME_PAGE, ...EXTRA_PAGES]) {
    expect(page.title.length).toBeLessThanOrEqual(60);
    expect(page.description.length).toBeLessThanOrEqual(160);
  }
});

test("a page's file is named so its path serves it", () => {
  expect(pageFileName(DOCS_PAGE)).toBe("docs.html");
});
