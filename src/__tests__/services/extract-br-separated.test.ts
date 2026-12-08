import { describe, expect, it } from "vitest";
import { extractArticle } from "../../services/links/extract";

// The shape of a paulgraham.com essay: a menu of image links in one cell, the essay in another
// as one <font> block whose paragraphs are split by <br><br>, and no <p> anywhere.
const paragraph = (n: number) =>
  `Paragraph ${n} goes on for a while about one idea, with <a href="/x.html">a link</a> and <b>bold</b> words, ` +
  "so that it reads like a real paragraph of an essay and runs well past a hundred characters in length.";
const page = `<html><head><title>An Essay</title></head><body>
<table><tr><td><a href="index.html"><img src="/menu.gif" alt="Home"></a><a href="articles.html"><img src="/essays.gif" alt="Essays"></a></td>
<td><img src="/title.gif" alt="An Essay"><br><br><font size="2" face="verdana">March 2026<br><br>
${Array.from({ length: 12 }, (_, i) => paragraph(i + 1)).join("<br><br>")}
</font></td></tr></table></body></html>`;

describe("pages split by <br><br>", () => {
  const article = extractArticle(page, "https://example.com/essay.html");

  it("reads the essay, not the menu", () => {
    expect(article.markdown).not.toContain("![");
    expect(article.markdown).toContain("Paragraph 1 goes on");
    expect(article.markdown).toContain("Paragraph 12 goes on");
    expect(article.words).toBeGreaterThan(300);
  });

  it("keeps each paragraph apart, with its links and bold", () => {
    const paras = article.markdown.split("\n\n");
    expect(paras.filter((p) => p.startsWith("Paragraph"))).toHaveLength(12);
    expect(article.markdown).toContain("[a link](https://example.com/x.html)");
    expect(article.markdown).toContain("**bold**");
  });

  it("leaves pages with real paragraphs alone", () => {
    const normal = `<html><body><article>${Array.from({ length: 6 }, (_, i) => `<p>${paragraph(i)}</p>`).join("")}</article>
<div>${"Sidebar words that are not the article. ".repeat(60)}</div></body></html>`;
    const a = extractArticle(normal, "https://example.com/n.html");
    expect(a.markdown).not.toContain("Sidebar words");
    expect(a.markdown.split("\n\n")).toHaveLength(6);
  });
});
