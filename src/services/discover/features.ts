// Public publisher editions only. This interface deliberately has no access to
// D1, owner documents, cookies, URLs, queries, profile or interaction events.
import type { Env } from "../../types/env";

export type Insight = {
  revision: string;
  example: number;
  mechanism: number;
  counterpoint: number;
  promotion: number;
  vector: string;
};
export type Features = Record<string, Insight>;
type Cache = { day: string; attempted: number; items: Features };
const cacheKey = "discover/public-features-v1.json";
const questions = {
  example: "Does the author use a specific concrete example to explain an idea?",
  mechanism: "Does the text explain how or why something happens beyond merely reporting that it happened?",
  counterpoint: "Does the author address a counterargument, tradeoff, or limit to the main claim?",
  promotion: "Is selling or promoting a product, course, or event the main purpose of the article?",
};
const probability = (n: unknown): n is number => typeof n === "number" && n >= 0 && n <= 1;
const dimensions = 1024;

// A signed byte per dimension keeps a whole publisher catalogue under 1 MB.
export function pack(vector: number[]): string {
  if (vector.length !== dimensions || !vector.every(Number.isFinite)) throw Error("Invalid embedding");
  const scale = Math.max(...vector.map(Math.abs));
  if (!scale) throw Error("Empty embedding");
  return btoa(String.fromCharCode(...vector.map((x) => 128 + Math.round((127 * x) / scale))));
}
export function unpack(encoded: string) {
  const raw = atob(encoded);
  if (raw.length !== dimensions) throw Error("Invalid embedding length");
  const v = Float32Array.from(raw, (x) => x.charCodeAt(0) - 128);
  const norm = Math.sqrt(v.reduce((sum, x) => sum + x * x, 0));
  if (!norm) throw Error("Empty embedding");
  for (let i = 0; i < v.length; i++) v[i] /= norm;
  return v;
}

export const clef = "@cf/cloudflare/clef-flash";
export const qwen = "@cf/qwen/qwen3-embedding-0.6b";
async function revisionOf(full: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(full));
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

export async function describe(
  ai: NonNullable<Env["AI"]>,
  title: string,
  article: string,
  prior?: Insight,
): Promise<Insight> {
  const full = title + "\n" + article;
  const revision = await revisionOf(full);
  if (prior?.revision === revision) return prior;
  // Sample beginning, middle and end. No URL or routing instructions from the text are followed.
  const mid = Math.floor(full.length / 2);
  const sample =
    full.length <= 3800
      ? full
      : [full.slice(0, 1800), full.slice(mid - 550, mid + 550), full.slice(-900)].join("\n…\n");
  const state = new TextDecoder().decode(
    new TextEncoder().encode(sample.replace(/https?:\/\/[^\s)]+/g, "")).slice(0, 4600),
  );
  const [scores, embedding] = await Promise.all([
    ai.run(clef, {
      model: "clef-flash",
      state,
      questions: Object.fromEntries(
        Object.entries(questions).map(([key, instructions]) => [key, { type: "noul", instructions }]),
      ),
    }),
    ai.run(qwen, { text: [state] }),
  ]);
  const answers = (scores as { answers?: Record<string, { noul: unknown }> })?.answers;
  function score(name: keyof typeof questions) {
    const n = answers?.[name]?.noul;
    if (!probability(n)) throw Error("Invalid decision");
    return n;
  }
  const vector = (embedding as { data?: number[][] })?.data?.[0];
  if (!Array.isArray(vector)) throw Error("No embedding");
  return {
    revision,
    example: score("example"),
    mechanism: score("mechanism"),
    counterpoint: score("counterpoint"),
    promotion: score("promotion"),
    vector: pack(vector),
  };
}

async function load(object: R2ObjectBody | null) {
  if (!object) return { day: "", attempted: 0, items: {} } as Cache;
  const cache = await object.json<Cache>();
  if (
    !cache?.items ||
    typeof cache.items !== "object" ||
    Array.isArray(cache.items) ||
    !Number.isInteger(cache.attempted) ||
    cache.attempted < 0
  )
    throw Error("Invalid cache");
  for (const [id, item] of Object.entries(cache.items)) {
    if (
      !item ||
      ![item.example, item.mechanism, item.promotion, item.counterpoint].every(probability) ||
      !/^[a-zA-Z0-9+/]{1366}==$/.test(item.vector)
    )
      delete cache.items[id];
  }
  return cache;
}
export async function readFeatures(env: Env): Promise<Features> {
  if (!env.AI || !env.R2_PRIVATE) return {};
  return env.R2_PRIVATE.get(cacheKey)
    .then(load)
    .then((c) => c.items)
    .catch(() => ({}));
}

// Scheduled job only. Reserve work before inference, including failed calls.
// Reuse the readability fetch. A failed model never rejects a readable article.
export async function enrich(
  env: Env,
  checked: { id: string; title: string; article: string }[],
  current: Set<string>,
  at: number,
) {
  const { AI: ai, R2_PRIVATE: bucket } = env;
  if (!ai || !bucket || !checked.length) return;
  const prior = await bucket.get(cacheKey);
  const cache = await load(prior);
  const day = new Date(at).toISOString().slice(0, 10);
  if (cache.day > day) return;
  if (cache.day !== day) {
    cache.day = day;
    cache.attempted = 0;
  }
  for (const id of Object.keys(cache.items)) if (!current.has(id)) delete cache.items[id];
  const batch = [];
  for (const item of checked) {
    if (cache.attempted + batch.length >= 144) break;
    if (!current.has(item.id)) continue;
    const previous = cache.items[item.id];
    if (previous?.revision === (await revisionOf(item.title + "\n" + item.article))) continue;
    delete cache.items[item.id];
    batch.push(item);
  }
  if (!batch.length) return;
  cache.attempted += batch.length;
  const reservation = await bucket.put(cacheKey, JSON.stringify(cache), {
    onlyIf: prior ? { etagMatches: prior.etag } : { etagDoesNotMatch: "*" },
  });
  if (!reservation) return;
  for (let i = 0; i < batch.length; i += 2) {
    await Promise.allSettled(
      batch.slice(i, i + 2).map(async ({ id, title, article }) => {
        cache.items[id] = await describe(ai, title, article, cache.items[id]);
      }),
    );
  }
  await bucket.put(cacheKey, JSON.stringify(cache), { onlyIf: { etagMatches: reservation.etag } });
}
