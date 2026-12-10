import { describe, expect, it } from "vitest";
import { extractArticle } from "../../services/links/extract";

// Pages built in the browser, as a device sends them after rendering: no <p> anywhere,
// every line of text its own <div> (Notion's shape), with headings, list items and maths.
const line = (n: number) =>
  `<div class="notion-text-block"><div contenteditable="false">Line ${n} explains one idea in a sentence that ` +
  `runs on for a while, with <b>bold words</b> and <a href="/page-${n}">a link</a>, the way notes read.</div></div>`;

const notionLike = `<html><head><title>Book of notes</title></head><body><div id="notion-app">
<div class="sidebar"><div>Search</div><div>Settings</div></div>
<main><div class="page">
<h2>Neural net basics</h2>
${Array.from({ length: 8 }, (_, i) => line(i + 1)).join("\n")}
<h3>Gradients</h3>
<ul><li>first point about gradients and how they flow back through each layer of the network</li></ul>
<div><math><semantics><mi>x</mi><annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math></div>
${Array.from({ length: 6 }, (_, i) => line(i + 9)).join("\n")}
</div></main></div></body></html>`;

describe("extractArticle on pages built of divs", () => {
  it("reads every line as its own paragraph, in order, with headings, lists and maths", () => {
    const a = extractArticle(notionLike, "https://example.notion.site/book");
    const lines = a.markdown.split("\n\n");
    expect(a.words).toBeGreaterThan(250);
    expect(lines).toContain("## Neural net basics");
    expect(lines).toContain("### Gradients");
    expect(lines.some((l) => l.startsWith("- first point about gradients"))).toBe(true);
    expect(lines).toContain("$\\frac{a}{b}$");
    expect(lines.findIndex((l) => l.startsWith("Line 1 "))).toBeLessThan(lines.findIndex((l) => l.startsWith("Line 14 ")));
    expect(a.markdown).toContain("**bold words**");
    expect(a.markdown).toContain("[a link](https://example.notion.site/page-1)");
  });

  it("leaves a page with real paragraphs exactly as the paragraph pass reads it", () => {
    const para = (n: number) => `<p>Paragraph ${n} is a full paragraph of an ordinary article, long enough to count as prose for the reader.</p>`;
    const html = `<html><body><article>${Array.from({ length: 12 }, (_, i) => para(i + 1)).join("")}</article>
      <div><div>Related</div><div>Subscribe to the newsletter for more posts like this one every week</div></div></body></html>`;
    const a = extractArticle(html, "https://example.com/post");
    expect(a.markdown.split("\n\n")).toHaveLength(12);
    expect(a.markdown).not.toContain("Subscribe");
  });

  it("doesn't turn a short page of buttons and labels into an article", () => {
    const html = `<html><body><div><div>Home</div><div>Sign in</div><div>Loading…</div></div></body></html>`;
    expect(extractArticle(html, "https://example.com/app").words).toBeLessThan(10);
  });
});
