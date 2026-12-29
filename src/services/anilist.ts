import { z } from "zod";
import type { Env } from "../types/env";

const status = z.enum(["CURRENT", "REPEATING", "COMPLETED", "PAUSED", "DROPPED", "PLANNING"]);
const count = z.number().int().nonnegative();
const id = z.number().int().positive();
const entry = z.object({
  id, title: z.string().min(1), cover: z.string().nullable(), status,
  progress: count, total: id.nullable(), volumes: count, score: count.max(100).nullable(),
  updated_at: z.string().datetime(),
});

export const aniListSnapshot = z.object({
  username: z.string(), synced_at: z.string().datetime(),
  manga: z.array(entry), anime: z.array(entry),
});

const response = z.object({
  errors: z.array(z.unknown()).max(0).optional(),
  data: z.object({
    User: z.object({ id, name: z.string().min(1) }),
    Page: z.object({
      pageInfo: z.object({ hasNextPage: z.boolean() }),
      mediaList: z.array(z.object({
        userId: id, mediaId: id, status, progress: count, progressVolumes: count.nullable(),
        score: count.max(100).nullable(), updatedAt: count,
        media: z.object({
          type: z.enum(["MANGA", "ANIME"]),
          title: z.object({ english: z.string().nullable(), romaji: z.string().nullable() }),
          coverImage: z.object({ large: z.string().nullable() }).nullable(),
          chapters: count.nullable(), episodes: count.nullable(),
        }),
      })),
    }),
  }),
});

async function list(signingKey: CryptoKey, user: number, type: "MANGA" | "ANIME") {
  const items: z.infer<typeof entry>[] = [];
  const seen = new Set<number>();
  for (let page = 1; page <= 100; page++) {
    // AniList returns 403 to Workers. The private OS server runs the fixed
    // read-only query. Authenticate only this page, never send the API token.
    const scope = `v1:anilist:${Date.now()}:${user}:${type}:${page}`;
    const signature = await crypto.subtle.sign("HMAC", signingKey, new TextEncoder().encode(scope));
    const hex = Array.from(new Uint8Array(signature), b => b.toString(16).padStart(2, "0")).join("");
    const reply = await fetch("https://os.anuragd.me/api/integrations/anilist", {
      method: "POST", headers: { Authorization: `AniList ${scope}.${hex}` },
      // This Worker's compatibility date accepts manual and follow. Reject
      // any 3xx below without forwarding the signed page request.
      redirect: "manual", signal: AbortSignal.timeout(20_000),
    });
    if (!reply.ok) throw new Error(`AniList HTTP ${reply.status}`);
    const { User, Page } = response.parse(await reply.json()).data;
    if (User.id !== user || (Page.pageInfo.hasNextPage && !Page.mediaList.length)) throw new Error("Invalid AniList page");
    for (const row of Page.mediaList) {
      const media = row.media;
      if (row.userId !== user || media.type !== type || seen.has(row.mediaId)) throw new Error("Inconsistent AniList page");
      seen.add(row.mediaId);
      const cover = media.coverImage?.large;
      items.push(entry.parse({
        id: row.mediaId, title: media.title.english?.trim() || media.title.romaji?.trim(),
        cover: cover && /^https:\/\/(?:[a-z0-9-]+\.)*anilist\.co\//i.test(cover) ? cover : null,
        status: row.status, progress: row.progress, volumes: row.progressVolumes ?? 0,
        total: (type === "MANGA" ? media.chapters : media.episodes) || null,
        score: row.score || null, updated_at: new Date(row.updatedAt * 1000).toISOString(),
      }));
    }
    if (!Page.pageInfo.hasNextPage) {
      return { name: User.name, items: items.sort((a, b) => b.updated_at.localeCompare(a.updated_at)) };
    }
  }
  throw new Error("AniList page limit reached");
}

function key(user: number) { return `integrations/anilist/${user}/v1.json`; }

export async function readAniList(env: Env) {
  const user = Number(env.ANILIST_USER_ID);
  if (!user || !env.R2_PRIVATE) return null;
  const object = await env.R2_PRIVATE.get(key(user));
  return object ? aniListSnapshot.parse(await object.json()) : null;
}

// One private, replaceable snapshot. A failed page or a delayed older tick must
// never truncate the shelf. No edits, notes or synthetic viewing events in D1.
export async function syncAniList(env: Env, scheduledTime: number) {
  if (!env.ANILIST_USER_ID) return;
  // The Worker runs every five minutes. A missing or failed quarter-hour
  // gets another chance on the next tick, even when the first tick was late.
  const interval = 15 * 60_000;
  const tick = Math.floor(scheduledTime / interval) * interval;
  const user = id.parse(Number(env.ANILIST_USER_ID));
  if (!env.R2_PRIVATE) throw new Error("Missing private storage");
  const previous = await env.R2_PRIVATE.head(key(user));
  if (Number(previous?.customMetadata?.tick) >= tick) return;
  if (!env.API_TOKEN) throw new Error("Missing OS credentials");
  const signingKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(env.API_TOKEN),
    { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const manga = await list(signingKey, user, "MANGA");
  const anime = await list(signingKey, user, "ANIME");
  const snapshot: z.infer<typeof aniListSnapshot> = {
    username: anime.name, synced_at: new Date().toISOString(), manga: manga.items, anime: anime.items,
  };
  const written = await env.R2_PRIVATE.put(key(user), JSON.stringify(snapshot), {
    onlyIf: previous ? { etagMatches: previous.etag } : { etagDoesNotMatch: "*" },
    customMetadata: { tick: String(tick) },
    httpMetadata: { contentType: "application/json" },
  });
  if (!written) {
    const latest = await env.R2_PRIVATE.head(key(user));
    if (!(Number(latest?.customMetadata?.tick) >= tick)) throw new Error("AniList storage conflict");
  }
}

// Keep tracker data and upstream response bodies out of the Worker logs.
export function reportAniListError(error: unknown) {
  const reason = error instanceof z.ZodError ? "invalid response"
    : error instanceof Error && /^AniList (?:HTTP \d{3}|storage conflict|page limit reached)$/.test(error.message)
      ? error.message : error instanceof Error ? error.name : "unknown";
  console.error("AniList refresh failed", reason);
}
