import { describe, expect, it, vi } from "vitest";
import type { Env } from "../../types/env";
import { extractArticle, fetchArticle, getLink, saveLink } from "../../services/links";
import { testD1 } from "../helpers/d1";

const url = "https://example.org/essay";
const paragraph = "The first lesson took more than an hour because every new idea depended on something I had missed at school.";
const closing = "<h2>And now?</h2><p>I still have questions. <strong>Better ones.</strong></p>";
const expected = `${paragraph}\n\n## And now?\n\nI still have questions. **Better ones.**`;

describe("preserving the ends of saved articles", () => {
  it("stores the closing section on save and when a device supplies the page", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const html = `<article><p>${paragraph}</p>${closing}</article>`;
    vi.stubGlobal("fetch", vi.fn(async () => new Response(html, { headers: { "content-type": "text/html" } })));
    try {
      const link = await saveLink(env, url);
      expect(link.fetch_error).toBeNull();
      expect((await getLink(env, link.id)).body).toBe(expected);
      await fetchArticle(env, link.id, new Date(), { html: html.replace("Better ones", "Harder ones") });
      expect((await getLink(env, link.id)).body).toBe(expected.replace("Better ones", "Harder ones"));
    } finally {
      vi.unstubAllGlobals();
      db.close();
    }
  });

  it.each(["article", "main", "body"])("keeps short paragraphs on both sides of long text in <%s>", (tag) => {
    const html = `<${tag}><h1>Essay</h1><p>Wait.</p><p>Why?</p><p>${paragraph}</p>${closing}
      <p><a href="/next">Tomorrow.</a></p><p>Subscribe now</p><footer>Site credits</footer></${tag}>`;
    expect(extractArticle("<title>Essay</title>" + html, url).markdown)
      .toBe(`Wait.\n\nWhy?\n\n${expected}\n\n[Tomorrow.](https://example.org/next)`);
  });

  it("keeps prose about subscriptions while removing actual subscription prompts", () => {
    const html = `<article><p>${paragraph}</p><p>I no longer subscribe to that idea.</p>
      <p>Become a paid subscriber</p><p>Subscribe for free</p></article>`;
    expect(extractArticle(html, url).markdown).toBe(`${paragraph}\n\nI no longer subscribe to that idea.`);
  });

  it("distinguishes a menu before the title from an opening quote and short scene", () => {
    const html = `<title>A visit</title><body><p>Books</p><p>About</p><p>Contact</p><h1>A visit</h1>
      <blockquote>Look closer.</blockquote><p>This is Jack.</p><img src="/jack.jpg">
      <p>He smiled.</p><p>${paragraph}</p><p>Fin.</p></body>`;
    expect(extractArticle(html, url).markdown).toBe(
      `> Look closer.\n\nThis is Jack.\n\n![](https://example.org/jack.jpg)\n\nHe smiled.\n\n${paragraph}\n\nFin.`);
  });

  it.each(["<br><br>", "</div><div>"])("keeps the sign-off on pages separated by %s", (separator) => {
    const story = Array.from({ length: 18 }, (_, i) => `Part ${i}. ${paragraph}`);
    const html = `<main><div>${[...story, "Until tomorrow."].join(separator)}</div></main>`;
    expect(extractArticle(html, url).markdown.split("\n\n")).toEqual([...story, "Until tomorrow."]);
  });

  it("keeps the text after an inline illustration in the last paragraph", () => {
    const html = `<article><p>${paragraph}</p><p>Before.<img src="/img.png" alt="Sketch">After.</p></article>`;
    expect(extractArticle(html, url).markdown).toBe(`${paragraph}\n\nBefore.\n\n![Sketch](https://example.org/img.png)\n\nAfter.`);
  });
});

describe("article replacement", () => {
  it("retains comparisons, labelled grid formulas and display equations in a long paper", () => {
    const html = `<article><p>${paragraph}</p>
      <p>Since <d-math>d_{head} < d_{model}</d-math>, the matrix is low-rank.</p>
      <div class="math-grid"><d-math>f(x)</d-math> <d-math>= a</d-math>
        <div class="figcaption">First term</div><d-math>+ b</d-math></div>
      <p>Hence<d-math block sub>y = a + b</d-math>as claimed.</p>
      <d-math block>a &gt; 0</d-math></article>`;
    expect(extractArticle(html, url).markdown.split("\n\n")).toEqual([
      paragraph, "Since `d_{head} < d_{model}`, the matrix is low-rank.",
      "`f(x)` `= a` First term", "`+ b`", "Hence", "```math\ny = a + b\n```", "as claimed.", "```math\na > 0\n```",
    ]);
  });

  it("preserves a code sample, sign-off and final gallery without collecting menu thumbnails", () => {
    const html = `<article><a class="nav_menu-item" href="/"><img src="/nav.png"></a>
      <p>${paragraph}</p><pre>first\n\n  subscribe\n\n  last</pre><p>Thanks for reading!</p>
      <img src="/1"><img src="/2"><img src="/3"></article>`;
    expect(extractArticle(html, url).markdown).toBe([
      paragraph, "```\nfirst\n\n  subscribe\n\n  last\n```", "Thanks for reading!",
      "![](https://example.org/1)", "![](https://example.org/2)", "![](https://example.org/3)",
    ].join("\n\n"));
  });

  it("keeps all X photos and author text through a partial response and an embed outage", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const photos = Array.from({ length: 15 }, (_, i) => ({ url: `https://pbs.twimg.com/media/${i}.jpg` }));
    const shared = { text: "A story.\n\nThanks for reading!", media: { photos } };
    const load = vi.fn(async () => Response.json({ tweet: shared }));
    vi.stubGlobal("fetch", load);
    try {
      const link = await saveLink(env, "https://mobile.twitter.com/writer/status/128");
      expect(link.body).toBe([shared.text, ...photos.map(({ url }) => `![](${url})`)].join("\n\n"));
      load.mockResolvedValueOnce(Response.json({ tweet: { text: shared.text } }));
      expect(await fetchArticle(env, link.id)).toMatchObject({ body: link.body, version: link.version, fetch_error: "Saved copy kept" });
      load.mockResolvedValue(new Response(null, { status: 503 }));
      expect(await fetchArticle(env, link.id)).toMatchObject({ body: link.body, version: link.version });
      load.mockImplementation(async () => Response.json({ tweet: { ...shared, text: "Intro.\n\n" + shared.text } }));
      expect((await fetchArticle(env, link.id)).body).toBe("Intro.\n\n" + link.body);
      expect(db.prepare("SELECT body FROM document_versions WHERE document_id = ?").get(link.id)).toMatchObject({ body: link.body });
    } finally { vi.unstubAllGlobals(); db.close(); }
  });

  const story = (n: number) => Array.from({ length: n }, (_, i) => `<p>Section ${i} — ${paragraph}</p>`).join("");
  const page = (n: number) => `<article>${story(n)}</article>`;
  const response = (html: string) => new Response(html, { headers: { "Content-Type": "text/html" } });

  it("protects short articles and a highlight spanning numbered list entries", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const article = (second: string) => `<article><p>${paragraph}</p><ol><li>One.</li><li>${second}</li></ol></article>`;
    vi.stubGlobal("fetch", async () => response(article("Two.")));
    try {
      const link = await saveLink(env, url);
      const refresh = (html: string) => fetchArticle(env, link.id, new Date(), { html });
      expect((await refresh("<article><p>Sign in to keep reading.</p></article>")).body).toBe(link.body);
      db.prepare("INSERT INTO highlights (id,document_id,text,created_at,updated_at) VALUES ('m',?,?,?,?)")
        .run(link.id, "One. Two.", "2026-01-01", "2026-01-01");
      expect(await refresh(article("Another entry."))).toMatchObject({ body: link.body, fetch_error: "Saved copy kept" });
    } finally { vi.unstubAllGlobals(); db.close(); }
  });

  it("rejects a partial response even when its text looks longer than the saved article", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const load = vi.fn(async () => response(page(3)));
    vi.stubGlobal("fetch", load);
    try {
      const link = await saveLink(env, url);
      load.mockResolvedValueOnce(new Response(page(5), { status: 206, headers: { "Content-Type": "text/html" } }));
      expect(await fetchArticle(env, link.id)).toMatchObject({ body: link.body, fetch_error: "The site returned a partial page" });
    } finally { vi.unstubAllGlobals(); db.close(); }
  });

  it("keeps short endings, protects marked passages, versions a real update and rejects stale completions", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const load = vi.fn(async () => response(page(10)));
    vi.stubGlobal("fetch", load);
    try {
      const link = await saveLink(env, url);
      const refresh = (html: string) => fetchArticle(env, link.id, new Date(), { html });
      expect((await refresh(page(6))).body).toBe(link.body);
      db.prepare("INSERT INTO highlights (id,document_id,text,created_at,updated_at) VALUES ('h',?,?,?,?)")
        .run(link.id, "Section 3", "2026-01-01", "2026-01-01");
      expect((await refresh(page(12).replace("Section 3", "Different"))).body).toBe(link.body);
      let release!: (response: Response) => void, start!: () => void;
      const delayed = new Promise<Response>((resolve) => { release = resolve; });
      const started = new Promise<void>((resolve) => { start = resolve; });
      load.mockImplementationOnce(async () => { start(); return delayed; });
      const slow = fetchArticle(env, link.id);
      await started;
      const fresh = await refresh(page(11));
      release(response(page(12)));
      expect((await slow).body).toBe(fresh.body);
      expect(fresh.body).toContain("Section 10");
      expect(db.prepare("SELECT body FROM document_versions WHERE document_id = ?").get(link.id)).toMatchObject({ body: link.body });
    } finally { vi.unstubAllGlobals(); db.close(); }
  });

  it("reads past the old HTML boundary and keeps the stored article when the full page exceeds the budget", async () => {
    const { DB, db } = testD1({ migrations: "all" });
    const env = { DB } as Env;
    const html = "<!--" + "a".repeat(3_000_000) + "-->" + page(10);
    vi.stubGlobal("fetch", async () => response(html));
    try {
      const link = await saveLink(env, url);
      expect(link.body).toContain("Section 9");
      const failed = await fetchArticle(env, link.id, new Date(), { html: "a".repeat(10_485_761) });
      expect(failed.fetch_error).toBeTruthy();
      expect(failed.body).toBe(link.body);
    } finally { vi.unstubAllGlobals(); db.close(); }
  });
});
