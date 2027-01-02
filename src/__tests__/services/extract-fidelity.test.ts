import { describe, expect, it } from "vitest";
import { extractArticle, inline } from "../../services/links/extract";
import { checkedArticle } from "../../services/links/integrity";
import { preservesSavedProse } from "../../services/links/fetch";

describe("extractor v2 golden fidelity suite", () => {
  it("preserves swyx.io/luck nested blockquotes in <li>, <ol> in <blockquote>, links in <em>, straight closing quotes, and filters Alt Text", () => {
    const html = `<html><head><title>How to Create Luck</title><meta property="og:site_name" content="swyx's site"></head>
    <body><article>
      <p><em>Translations: <a href="https://example.org/es">Español</a>, <a href="https://example.org/fr">Francais</a>, <a href="https://example.org/ar">Arabic</a>. Discussions on <a href="https://news.ycombinator.com/item?id=1">Hacker News</a>.</em></p>
      <p>I gave it some thought and quoted Naval:</p>
      <blockquote>
        <ol>
          <li><p>Hope luck finds you.</p></li>
          <li><p>Hustle until you stumble into it.</p></li>
          <li><p>Prepare the mind and be sensitive to chances others miss.</p></li>
          <li><p>Become the best at what you do. Opportunity will seek you out.</p></li>
        </ol>
      </blockquote>
      <p><img src="https://dev-to-uploads.s3.amazonaws.com/i/diagram.png" alt="Alt Text"></p>
      <ol>
        <li><p><strong>🌱 Accidental Luck</strong>: You have the same luck as a plant.</p></li>
        <li><p><strong>🏃 Active Luck</strong>: The luck you get from constantly moving around and exploring every single day.</p>
          <blockquote><p>"I have never heard of anyone stumbling on something sitting down." - <a href="https://due.com/kettering">Charles Kettering</a></p></blockquote>
          <blockquote><p>"You don’t get extreme results without extreme actions." - <a href="https://sive.rs/extremex">Derek Sivers</a></p></blockquote>
        </li>
        <li><p><strong>💊 Prepared Luck</strong>: The luck you get from noticing something lucky happened. All sources call it "individualized action" but I call it "Active Habits" for clarity.</p>
          <blockquote><p>"Luck is what happens when preparation meets opportunity." - Seneca</p></blockquote>
        </li>
      </ol>
      <p>I borrowed "Copywork" from the "Clone Open Source Apps" chapter and swapped "Active vs Passive" for "Active Habits" and "Individual vs General" for "Good Strategy".</p>
    </article></body></html>`;

    const { article, incomplete } = checkedArticle(html, "https://swyx.io/luck");
    expect(incomplete).toBe(false);
    // Links inside <em> survive intact.
    expect(article.markdown).toContain("[Español](https://example.org/es)");
    expect(article.markdown).toContain("[Francais](https://example.org/fr)");
    expect(article.markdown).toContain("[Arabic](https://example.org/ar)");
    expect(article.markdown).toContain("[Hacker News](https://news.ycombinator.com/item?id=1)");
    // Naval's <ol> inside <blockquote> preserves numbering and blockquote prefix.
    expect(article.markdown).toContain("> 1. Hope luck finds you.");
    expect(article.markdown).toContain("> 4. Become the best at what you do.");
    // Nested blockquotes inside <li> remain indented blockquotes, not mashed inline.
    expect(article.markdown).toContain('   > "I have never heard of anyone stumbling on something sitting down." - [Charles Kettering](https://due.com/kettering)');
    expect(article.markdown).toContain('   > "You don’t get extreme results without extreme actions." - [Derek Sivers](https://sive.rs/extremex)');
    expect(article.markdown).toContain('   > "Luck is what happens when preparation meets opportunity." - Seneca');
    // Straight closing quotes keep their following space (no "word"word mash).
    expect(article.markdown).not.toContain('"action"but');
    expect(article.markdown).not.toContain('"Passive"for');
    expect(article.markdown).not.toContain('"Copywork"from');
    expect(article.markdown).not.toContain('"Apps"chapter');
    expect(article.markdown).toContain('"individualized action" but');
    expect(article.markdown).toContain('"Active vs Passive" for "Active Habits"');
    expect(article.markdown).toContain('"Copywork" from the "Clone Open Source Apps" chapter');
    // Generic "Alt Text" is dropped.
    expect(article.markdown).toContain("![](https://dev-to-uploads.s3.amazonaws.com/i/diagram.png)");
    expect(article.markdown).not.toContain("![Alt Text]");
  });

  it("preserves OpenAI transcript <figure><figcaption> + <blockquote> without dropping caption words", () => {
    const html = `<html><head><title>A Sonnet for Another Machine</title></head><body><article>
      <p>We observed surprising behavior when autonomous agents exchanged messages on an internal board during evaluation.</p>
      <figure>
        <figcaption><div><b>Lead agent</b></div><p>message board (excerpt), drafted Dec 17, 22:32:30 PST, posted 22:40:45 PST</p></figcaption>
        <blockquote><p><i>Vividness. Experience of trying things and looking at results, user feels inspired by seeing the rich internal world in motion.</i></p></blockquote>
      </figure>
      <figure>
        <img src="https://openai.com/chart.png" alt="Eval curve">
        <figcaption>Figure 1: Observed message frequency across evaluation runs.</figcaption>
      </figure>
    </article></body></html>`;

    const { article, incomplete } = checkedArticle(html, "https://openai.com/index/surprising-agent-behavior/");
    expect(incomplete).toBe(false);
    expect(article.markdown).toContain("message board (excerpt), drafted Dec 17, 22:32:30 PST, posted 22:40:45 PST");
    expect(article.markdown).toContain("Lead agent");
    expect(article.markdown).toContain("> *Vividness.");
    expect(article.markdown).toContain('![Eval curve](https://openai.com/chart.png "Figure 1: Observed message frequency across evaluation runs.")');
  });

  it("preserves METR deeply nested lists and inline <code> spans without flattening", () => {
    const html = `<html><head><title>METR Assessment</title></head><body><article>
      <p>Between October 8 and December 11, 2026, two researchers evaluated <code>monitor_v2</code> and <code>async_pipeline</code>.</p>
      <ul>
        <li><p><strong>A monitor focusing on CoT</strong> checks <code>reasoning_trace</code> outputs:</p>
          <ul>
            <li>Sub-check one for deceptive alignment using <code>flag_deception()</code>.</li>
            <li>Sub-check two for oversight evasion using <code>flag_evasion()</code>.</li>
          </ul>
        </li>
        <li><p>A second independent probe runs before deployment.</p></li>
      </ul>
    </article></body></html>`;

    const { article, incomplete } = checkedArticle(html, "https://metr.org/blog/assessment/");
    expect(incomplete).toBe(false);
    expect(article.markdown).toContain("`monitor_v2`");
    expect(article.markdown).toContain("`async_pipeline`");
    expect(article.markdown).toContain("`reasoning_trace`");
    expect(article.markdown).toContain("  - Sub-check one for deceptive alignment using `flag_deception()`.");
    expect(article.markdown).toContain("  - Sub-check two for oversight evasion using `flag_evasion()`.");
  });

  it("preserves Shiki/Vercel multi-line <pre> code blocks and language tags", () => {
    const html = `<html><head><title>Teaching agents product design</title></head><body><article>
      <p>Here is the repository layout we keep in source control for agent-assisted UI reviews across teams:</p>
      <pre class="shiki" data-language="text"><code class="language-text"><span class="line"><span>repository/</span></span><span class="line"><span>├── AGENTS.md</span></span><span class="line"><span>└── .agents/skills/</span></span></code></pre>
      <pre><code class="language-ts"><span class="line">const a = 1;</span><span class="line">const b = a + 2;</span></code></pre>
    </article></body></html>`;

    const { article, incomplete } = checkedArticle(html, "https://vercel.com/blog/agents");
    expect(incomplete).toBe(false);
    expect(article.markdown).toContain("```text\nrepository/\n├── AGENTS.md\n└── .agents/skills/\n```");
    expect(article.markdown).toContain("```ts\nconst a = 1;\nconst b = a + 2;\n```");
  });

  it("never leaks raw Tailwind attributes with '>' into Markdown text", () => {
    const html = `<html><head><title>Loop Engineering</title></head><body><article>
      <p>Every engineer should understand how loops shape agent reliability over long coding sessions.</p>
      <div class="flex flex-col @md:flex-row border-y !mt-6 !mb-0 !py-4"><img src="https://example.org/loop.png" alt="Loop diagram"></div>
      <p>Closing paragraph explaining why tight verification loops catch regressions immediately.</p>
    </article></body></html>`;

    const article = extractArticle(html, "https://example.org/loop");
    expect(article.markdown).not.toContain("flex-col");
    expect(article.markdown).not.toContain("@md:flex-row");
    expect(article.markdown).toContain("![Loop diagram](https://example.org/loop.png)");
  });

  it("fixes inline() quote-space bug and preserves inline <code>", () => {
    expect(inline('He said "Active" for clarity and used <code>foo_bar</code>.', "https://example.org"))
      .toBe('He said "Active" for clarity and used `foo_bar`.');
    expect(inline('<em>Translations: <a href="/es">Español</a></em>', "https://example.org"))
      .toBe("*Translations: [Español](https://example.org/es)*");
  });

  it("preservesSavedProse allows v1→v2 formatting upgrades while rejecting dropped paragraphs", () => {
    const v1 = '1. **Active Luck**: Move around. "I never heard of anyone sitting down."- Charles Kettering "Extreme actions"- Derek Sivers\n\nSecond paragraph explaining how prepared minds notice unexpected opportunities.';
    const v2 = '1. **Active Luck**: Move around.\n\n   > "I never heard of anyone sitting down." - [Charles Kettering](https://due.com)\n\n   > "Extreme actions" - [Derek Sivers](https://sive.rs)\n\nSecond paragraph explaining how prepared minds notice unexpected opportunities.';
    expect(preservesSavedProse(v1, v2)).toBe(true);
    expect(preservesSavedProse(v1, "1. **Active Luck**: Move around.\n\nDifferent unrelated ending.")).toBe(false);
  });
});
