import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanTitle, describeNonArticle, describeXSource, postMarkdown, postText, titleFromPdfUrl, titleFromText, xArticleMarkdown, type FxPost, type LinkRow } from "../../services/links";

describe("X source replay", () => {
  const url = "https://x.com/i/status/42";
  const link = { url, fetch_error: null } as LinkRow;
  const atomic = (key: number, text = " ") => ({ type: "atomic", text, entityRanges: [{ offset: 0, length: text.length, key }] });
  afterEach(() => vi.unstubAllGlobals());

  it("replays a structured source offline, including repeated text, links, math, code and photos", async () => {
    const word = { type: "unstyled", text: "One thing.", entityRanges: [{ key: 0, offset: 0, length: 3 }] };
    const source: FxPost = { id: "42", author: { name: "Ada" }, article: {
      title: "My work", content: {
        blocks: [word, atomic(1, "a < b"), atomic(2), atomic(3), word],
        entityMap: {
          "0": { type: "LINK", data: { url: "https://example.org" } },
          "1": { type: "LATEX", data: {} },
          "2": { type: "MARKDOWN", data: { markdown: "```go\nfunc main() {}\n```" } },
          "3": { type: "MEDIA", data: { mediaItems: [{ mediaId: "m" }] } },
        },
      },
      media_entities: [{ media_id: "m", media_info: { original_img_url: "https://pbs.twimg.com/media/a.jpg" } }],
    } };
    const fetch = vi.fn(async () => Response.json({ tweet: source }));
    vi.stubGlobal("fetch", fetch);
    const saved = await describeNonArticle(link);
    const copy = describeXSource(JSON.parse(JSON.stringify(saved?.source)), url);
    expect({ ...copy, source }).toEqual(saved);
    expect(copy).toMatchObject({ whole: true, incomplete: false, title: "My work", site: "Ada" });
    expect(copy?.body).toBe(["[One](https://example.org) thing.", "```math\na < b\n```", "```go\nfunc main() {}\n```",
      "![](https://pbs.twimg.com/media/a.jpg)", "[One](https://example.org) thing."].join("\n\n"));
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps a future embed's readable label in context and explicitly reports partial coverage", () => {
    const copy = describeXSource({ article: { content: {
      blocks: [{ type: "unstyled", text: "Before" }, atomic(1), { type: "unstyled", text: "After" }],
      entityMap: { "1": { type: "FUTURE_DIAGRAM", data: { text: "Diagram label", url: "javascript:alert(1)" } } },
    } } }, url);
    expect(copy).toMatchObject({ body: "Before\n\nDiagram label\n\nAfter", whole: false, incomplete: true });
  });

  it("never certifies an open code fence or malformed paragraph", () => {
    const source = { article: { content: {
      blocks: [atomic(1), { type: "unstyled", text: "After" }],
      entityMap: { "1": { type: "MARKDOWN", data: { markdown: "```swift\nfunc run() {" } } },
    } } };
    expect(describeXSource(source, url)).toMatchObject({ whole: false, incomplete: true });
    const missingText = JSON.parse('{"article":{"content":{"blocks":[{"type":"unstyled"},{"type":"unstyled","text":"After"}]}}}');
    expect(describeXSource(missingText, url)).toMatchObject({ body: "After", whole: false, incomplete: true });
  });

  it("retains a future media-only source alongside the readable embed fallback", async () => {
    const source = { id: "42", media: { all: [{ type: "future" }] } };
    vi.stubGlobal("fetch", vi.fn(async (input: string) => input.includes("fxtwitter.com")
      ? Response.json({ tweet: source }) : Response.json({ html: "<p>Media caption</p>" })));
    expect(await describeNonArticle(link)).toMatchObject({ body: "Media caption", source, whole: false, incomplete: true });
    expect(describeXSource(source, url)).toMatchObject({ whole: false, incomplete: true });
  });

  it.each([
    ["missing entity", undefined],
    ["missing equation", { type: "LATEX", data: {} }],
    ["missing code", { type: "MARKDOWN", data: { markdown: " " } }],
    ["unavailable image", { type: "MEDIA", data: { mediaItems: [{ mediaId: "m" }] } }],
    ["empty gallery", { type: "MEDIA", data: {} }],
    ["unknown entity", { type: "CHART", data: {} }],
    ["invalid tweet", { type: "TWEET", data: { tweetId: "invalid" } }],
  ] as const)("flags %s even with a long readable paragraph", (_, entity) => {
    const text = "This part still works. ".repeat(80).trim();
    const copy = describeXSource({ article: { content: {
      blocks: [{ type: "unstyled", text }, atomic(1)],
      entityMap: entity ? { "1": entity } : {},
    } } }, url);
    expect(copy).toMatchObject({ body: text, incomplete: true, whole: false });
  });

  it("keeps an unsupported block's own text and rejects a missing quoted image", () => {
    expect(describeXSource({ article: { content: { blocks: [atomic(5, "Map of the city")] } } }, url))
      .toMatchObject({ incomplete: true, body: "Map of the city" });
    const copy = describeXSource({ text: "Read this.", quote: { text: "Details.", media: { photos: [{ url: "javascript:alert(1)" }] } } }, url);
    expect(copy).toMatchObject({ incomplete: true, body: "Read this.\n\n> Details." });
  });

  it("never certifies a preview when the structured source is unavailable or belongs to another status", async () => {
    vi.stubGlobal("fetch", vi.fn(async (input: string) => input.includes("fxtwitter.com")
      ? Response.json({ tweet: { id: "99", text: "Unrelated." } })
      : Response.json({ html: "<p>Here is the beginning…</p>" })));
    const copy = await describeNonArticle(link);
    expect(copy).toMatchObject({ incomplete: true, whole: false, body: expect.stringContaining("Read the whole post on X") });
    expect(copy?.source).toBeUndefined();
    expect(copy?.body).not.toContain("Unrelated");
  });
});

describe("non-articles", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("keeps both fenced MARKDOWN entities and the divider in their original order", () => {
    const first = "```js\nconst re = /\\s+/g;\n\nif (x < y) return '*';\n```";
    const second = "```\n**plain** &amp; <sample>\n```";
    const atomic = (key: number) => ({ type: "atomic", text: " ", entityRanges: [{ offset: 0, length: 1, key }] });
    const body = xArticleMarkdown({
      content: {
        blocks: [{ type: "unstyled", text: "Start" }, atomic(7), atomic(4), atomic(2), { type: "unstyled", text: "Finish" }],
        entityMap: [
          { key: "2", value: { type: "MARKDOWN", data: { markdown: second } } },
          { key: "4", value: { type: "DIVIDER", data: {} } },
          { key: "7", value: { type: "MARKDOWN", data: { markdown: first } } },
        ],
      },
    });
    expect(body).toBe(["Start", first, "---", second, "Finish"].join("\n\n"));
  });

  it("keeps an image-only post and all fifteen of its photos", async () => {
    const photos = Array.from({ length: 15 }, (_, i) => ({ url: `https://pbs.twimg.com/media/${i}.png` }));
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tweet: { text: "", media: { photos } } })));
    const result = await describeNonArticle({ url: "https://x.com/i/status/37", fetch_error: null } as LinkRow);
    expect(result).toMatchObject({ whole: true, body: photos.map(({ url }) => `![](${url})`).join("\n\n") });
  });

  it("keeps repeated paragraphs, a closing line and a quoted post with only media", () => {
    const paragraph = "A real paragraph the author intentionally included twice.";
    const text = [paragraph, paragraph, "Thanks for reading!"].join("\n\n");
    const photo = "https://pbs.twimg.com/media/keep.jpg";
    const thumb = "https://pbs.twimg.com/media/poster.jpg";
    const quote = { url: "https://x.com/i/status/24", author: { name: "Sky" },
      media: { photos: [{ url: photo }], videos: [{ thumbnail_url: thumb }] } };
    expect(postMarkdown({ text, quote }, "https://x.com/i/status/37")).toBe([
      text, "> **Sky**", `![](${photo})`, `![](${thumb})`, `[Watch the video on X](${quote.url})`,
    ].join("\n\n"));
  });

  it("keeps short structured articles and avoids turning invalid destinations into links", async () => {
    const content = {
      blocks: [
        { type: "unstyled", text: "Start", entityRanges: [{ key: 0, offset: 0, length: 5 }] },
        { type: "atomic", text: " ", entityRanges: [{ key: 1, offset: 0, length: 1 }] },
        { type: "unstyled", text: "End" },
      ],
      entityMap: {
        "0": { type: "LINK", data: { url: "javascript:alert(1)" } },
        "1": { type: "MARKDOWN", data: { markdown: "```js\nconst x = 1;\n```" } },
      },
    };
    vi.stubGlobal("fetch", vi.fn(async () => Response.json({ tweet: { article: { title: "A note", content } } })));
    const result = await describeNonArticle({ url: "https://twitter.com/i/status/59", fetch_error: null } as LinkRow);
    expect(result).toMatchObject({ whole: true, body: "Start\n\n```js\nconst x = 1;\n```\n\nEnd" });
  });

  it("keeps X's atomic equation in place and never emphasizes punctuation on its own", () => {
    const equation = String.raw`Y = K^{\alpha} L^{1-\alpha}`;
    const body = xArticleMarkdown({
      content: {
        blocks: [
          { type: "unstyled", text: "A formula:" },
          { type: "atomic", text: equation, entityRanges: [{ offset: 0, length: equation.length, key: 0 }] },
          { type: "unstyled", text: "Inputs (K) go in. Labor (L) matters.", inlineStyleRanges: [
            { offset: 7, length: 4, style: "Italic" }, { offset: 16, length: 1, style: "Italic" },
            { offset: 24, length: 3, style: "Italic" },
          ] },
        ],
        entityMap: [{ key: "0", value: { type: "LATEX", data: {} } }],
      },
    });
    expect(body).toBe(["A formula:", "```math\n" + equation + "\n```", "Inputs *(K)* go in. Labor *(L)* matters."].join("\n\n"));
  });

  it("keeps a GIF's poster and playable rendition at its place in an X article", () => {
    const poster = "https://pbs.twimg.com/tweet_video_thumb/example.jpg";
    const movie = "https://video.twimg.com/tweet_video/example.mp4";
    const body = xArticleMarkdown({
      content: {
        blocks: [
          { type: "atomic", text: " ", entityRanges: [{ offset: 0, length: 1, key: 4 }] },
          { type: "unstyled", text: "After the animation." },
        ],
        entityMap: { "4": { type: "MEDIA", data: { mediaItems: [{ mediaId: "42" }] } } },
      },
      media_entities: [{ media_id: "42", media_info: { preview_image: { original_img_url: poster }, variants: [
        { content_type: "video/mp4", url: "javascript:alert(1)" }, { content_type: "video/mp4", url: movie },
      ] } }],
    });
    expect(body).toBe(`![](${poster})\n\n[Watch the video on X](${movie})\n\nAfter the animation.`);
  });

  it("cleans X's share titles to the quoted words", () => {
    expect(cleanTitle('Dhravya Shah on X: "Jev changes a lot in memory & context engineering. Here\'s exactly how." / X'))
      .toBe("Jev changes a lot in memory & context engineering. Here's exactly how.");
    expect(cleanTitle("Growth Without Goals")).toBe("Growth Without Goals");
  });

  it("reads a post's words from X's embed, without media links", () => {
    const html = '<blockquote class="twitter-tweet"><p lang="en" dir="ltr">How the highest performers sustain a massive workload: <a href="https://t.co/x">pic.twitter.com/KHwSopfjCw</a></p>&mdash; Justin Skycak</blockquote>';
    expect(postText(html)).toBe("How the highest performers sustain a massive workload:");
    expect(postText('<p>One<br><br>Two &amp; three</p>')).toBe("One\n\nTwo & three");
  });

  it("titles a post by its first line, cut at a word", () => {
    expect(titleFromText("How the highest performers sustain a massive workload:")).toBe("How the highest performers sustain a massive workload");
    const long = "An influencer is incentivized by attention, so their content must be optimized to be consumed and forgotten (cheap dopamine).";
    expect(titleFromText(long).endsWith("…")).toBe(true);
    expect(titleFromText(long).length).toBeLessThanOrEqual(91);
  });

  it("names a PDF by its file", () => {
    expect(titleFromPdfUrl("https://example.com/papers/Attention-Is-All_You_Need.pdf")).toBe("Attention Is All You Need");
    expect(titleFromPdfUrl("https://arxiv.org/pdf/2401.12345v2")).toBeNull();
  });
});
