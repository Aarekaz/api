import { describe, expect, it } from "vitest";
import { extractArticle } from "../../services/links/extract";
import { checkedArticle } from "../../services/links/integrity";

const url = "https://example.org/essay";
const paragraphs = Array.from({ length: 14 }, (_, i) =>
  "Section " + i + " contains a paragraph on a different topic, written at enough length to count as prose on its own.");
const first = paragraphs.slice(0, 7).map(p => "<p>" + p + "</p>").join("");
const last = paragraphs.slice(7).map(p => "<p>" + p + "</p>").join("");
const story = (middle: string) => "<article>" + first + middle + last + "</article>";

describe("checking saved articles against the source", () => {
  it("restores the opening, middle and last lines among already abundant paragraphs, in order", () => {
    const html = "<article><div>First things first.</div>" + first
      + '<section><div>A <b>missing</b> step. Read <a href="/more">this</a>.</div></section>' + last
      + "<div>One last thing.</div></article><div>Outside this essay.</div>";
    const { article, recovered, incomplete } = checkedArticle(html, url);
    expect(article.markdown.split("\n\n")).toEqual([
      "First things first.", ...paragraphs.slice(0, 7), "A **missing** step. Read [this](https://example.org/more).",
      ...paragraphs.slice(7), "One last thing.",
    ]);
    expect(article.words).toBeGreaterThan(extractArticle(html, url).words);
    expect({ recovered, incomplete }).toEqual({ recovered: true, incomplete: false });
  });

  it("keeps standalone MathML, small equation images and a code example in order", () => {
    const html = story('<math display="block"><mrow><mi>x</mi><mo>+</mo><mn>2</mn><mo>=</mo><mn>9</mn></mrow></math>'
      + '<img src="/algebra.svg" height=24 alt="E = mc²"><img src="/pixel" height=1 alt="E = mc²">'
      + '<div><code>if (a &lt; b) return a;</code></div><img src="/face" width=22>');
    const { article, incomplete } = checkedArticle(html, url);
    expect(incomplete).toBe(false);
    expect(article.markdown.split("\n\n")).toEqual([...paragraphs.slice(0, 7),
      "```math\nx+2=9\n```", "![E = mc²](https://example.org/algebra.svg)", "```\nif (a < b) return a;\n```", ...paragraphs.slice(7)]);
  });

  it("prefers the supplied TeX and never guesses the meaning of a fraction", () => {
    const fraction = "<mfrac><mi>a</mi><mi>b</mi></mfrac>";
    const { article, incomplete } = checkedArticle(story('<math display="block">' + fraction + "</math>"), url);
    expect(incomplete).toBe(true);
    expect(article.markdown).toEqual(paragraphs.join("\n\n"));
    const annotated = checkedArticle(story('<math display="block"><semantics>' + fraction
      + '<annotation encoding="application/x-tex">\\frac{a}{b}</annotation></semantics></math>'), url);
    expect(annotated.incomplete).toBe(false);
    expect(annotated.article.markdown.split("\n\n")[7]).toEqual("```math\n\\frac{a}{b}\n```");
  });

  it("keeps a previously extracted TeX block exactly once on a div-based page", () => {
    const html = "<article>" + paragraphs.map(p => "<div>" + p + "</div>").join("")
      + '<div><math><semantics><mi>x</mi><annotation encoding="application/x-tex">x_1</annotation></semantics></math></div></article>';
    const result = checkedArticle(html, url);
    expect(result.article.markdown).toBe([...paragraphs, "$x_1$"].join("\n\n"));
    expect(result.recovered).toBe(false);
  });

  it("anchors a recovered formula after a linked paragraph and keeps a short unpunctuated ending", () => {
    const html = '<article><p><a href="/proof">Proof</a></p><img height="18" src="data:image/svg+xml,..." alt="x = 2">'
      + first + last + "<div>One last thought</div></article>";
    const result = checkedArticle(html, url);
    expect(result.article.markdown).toBe(["[Proof](https://example.org/proof)", "```math\nx = 2\n```",
      ...paragraphs, "One last thought"].join("\n\n"));
  });

  it("preserves a lazy-loaded figure, data table, multiline code and embedded media exactly once", () => {
    const html = story('<img src="data:image/gif;base64,AA==" data-src="/plot.png" alt="Plot">'
      + '<table><tr><th>Year</th><th>Total</th></tr><tr><td>2025</td><td>12</td></tr></table>'
      + '<pre><code>one();\n\ntwo();</code></pre><iframe title="Demo" src="/watch"></iframe>'
      + '<video><source src="/video.mp4"></video><iframe src="javascript:alert(1)"></iframe>');
    const { article, incomplete } = checkedArticle(html, url);
    expect(incomplete).toBe(false);
    expect(article.markdown).toBe([...paragraphs.slice(0, 7),
      "![Plot](https://example.org/plot.png)", "| Year | Total |\n| --- | --- |\n| 2025 | 12 |",
      "```\none();\n\ntwo();\n```", "[Demo](https://example.org/watch)", "[example.org](https://example.org/video.mp4)",
      ...paragraphs.slice(7)].join("\n\n"));
  });

  it("leaves a complete article unchanged and does not append hidden text, cards or controls", () => {
    const html = story('<div style="display:none">Unused paragraph.</div><div class="related-posts">See also.</div>'
      + '<div class="inline-form"><div>Success! Thank you.</div></div><div><a href="/other"><div>Another essay.</div></a></div>'
      + '<iframe src="https://example.substack.com/embed"></iframe><aside>Sponsored.</aside>'
      + '<div>Subscribe for free</div><p>Here is <d-math>x &lt; y</d-math>.</p><d-math block>a &lt; b</d-math>');
    expect(checkedArticle(html, url)).toEqual({ article: extractArticle(html, url), incomplete: false, recovered: false });
  });
});

describe("limited and client-rendered pages", () => {
  it.each([
    '<h2 class="paywall-title unlock-treatment-new">Join to read the rest</h2>',
    '<section data-paywall="locked">Read with a membership</section>',
    "<p>This post is for paid subscribers only.</p>",
    "<p>Subscribe to keep reading</p>",
  ])("marks a blocked ending, even after hundreds of words", (gate) => {
    const result = checkedArticle("<article>" + first + last + gate + "</article>", url);
    expect(result.incomplete).toBe(true);
    expect(result.article.markdown).toContain(paragraphs[13]);
  });

  it("ignores ordinary signups, hidden dialogs and script content", () => {
    const html = story('<div hidden><h2 class="paywall-title">Subscribe to keep reading</h2></div>'
      + '<script>const template = "Subscribe to keep reading";</script><p>Subscribe for free</p>');
    const result = checkedArticle(html, url);
    expect(result.incomplete).toBe(false);
    expect(result.article.markdown).toBe(paragraphs.join("\n\n"));
  });

  const text = "There is a café beside the river. 🌉\n\n![View](../pictures/view.jpg)\n\nWe arrived in time.";
  const row = (key: string, value: string) =>
    key + ":T" + new TextEncoder().encode(value).length.toString(16) + "," + value;
  function shell(active: string, truncated = false) {
    const props = {
      initialActiveFile: { id: active, type: "blog" },
      blogPosts: [{ id: "other", title: "Another story", content: "$a" }, { id: "essay", title: "Essay", content: "$b" }],
    };
    const data = row("a", "This is much longer and unrelated.".repeat(100)) + row("b", text)
      + "c:" + JSON.stringify(["$", "$L1", null, props]) + "\n";
    const chunks = [data.slice(0, 1200), data.slice(1200, truncated ? -40 : undefined)];
    return '<title>Essay</title><div id="root"></div>' + chunks.map(chunk =>
      "<script>self.__next_f.push(" + JSON.stringify([1, chunk]) + ")</script>").join("");
  }

  it("uses only the exact active public post, decoding multibyte lengths and resolving image URLs", () => {
    const result = checkedArticle(shell("essay"), "https://example.org/notes/essay");
    expect(result.article.markdown).toBe(text.replace("../pictures", "https://example.org/pictures"));
    expect(result.recovered).toBe(true);
    expect(result.incomplete).toBe(false);
  });

  it("leaves a shell incomplete when the route, active file, title or payload cannot be verified", () => {
    for (const html of [shell("other"), shell("essay", true), shell("essay").replace(">Essay<", ">Different<"),
      '<div id="app"></div><script src="app.js"></script>']) {
      const result = checkedArticle(html, url);
      expect(result.incomplete).toBe(true);
      expect(result.article.markdown).toBe("");
    }
  });
});
