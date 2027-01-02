import type { JsonRecord } from "../types/common";
import { parseStoredJson } from "./json";
import { projectListingSchema } from "../schemas/content";
import type { z } from "zod";

type ProjectListing = z.infer<typeof projectListingSchema>;

export function normalizeProfile(row: JsonRecord): JsonRecord {
  const { handles_json, contact_json, summary_json, ...rest } = row;
  return {
    ...rest,
    handles: parseStoredJson(handles_json),
    contact: parseStoredJson(contact_json),
    summary: parseStoredJson(summary_json),
  };
}

export function normalizeNow(row: JsonRecord): JsonRecord {
  const { learning_json, projects_json, life_json, ...rest } = row;
  return {
    ...rest,
    learning: parseStoredJson(learning_json),
    projects: parseStoredJson(projects_json),
    life: parseStoredJson(life_json),
  };
}

export function normalizeSettings(row: JsonRecord): JsonRecord {
  const { public_fields_json, flags_json, shelf_config_json, ...rest } = row;
  return {
    ...rest,
    public_fields: parseStoredJson(public_fields_json),
    flags: parseStoredJson(flags_json),
    shelf_config: parseStoredJson(shelf_config_json),
  };
}

export function normalizeFinancePlan(row: JsonRecord): JsonRecord {
  const { offer_json, budget_json, equity_json, ...rest } = row;
  return {
    ...rest,
    offer: parseStoredJson(offer_json),
    budget: parseStoredJson(budget_json),
    equity: parseStoredJson(equity_json),
  };
}

function parseProjectListings(value: unknown): ProjectListing[] {
  const parsed = parseStoredJson(value);
  if (!Array.isArray(parsed)) {
    return [];
  }
  return parsed.flatMap((item) => {
    const result = projectListingSchema.safeParse(item);
    return result.success ? [result.data] : [];
  });
}

/**
 * A project as the list (and so the website) has always had it. The media
 * columns are left out here so that body never changes; normalizeProjectDetail
 * adds them.
 */
export function normalizeProject(row: JsonRecord): JsonRecord {
  const { links_json, tags_json, listings_json, featured, highlight, cover_json, gallery_json, video_json, ...rest } = row;
  return {
    ...rest,
    links: parseStoredJson(links_json),
    tags: parseStoredJson(tags_json),
    featured: featured == null ? false : Boolean(featured),
    highlight: typeof highlight === "string" && highlight.length > 0 ? highlight : null,
    listings: parseProjectListings(listings_json),
  };
}

const text = (value: unknown): string | null => (typeof value === "string" && value.length > 0 ? value : null);

type ProjectImage = { url: string; key: string | null; alt: string | null };
type ProjectVideo = { url: string; key: string | null; poster: string | null };

function projectImage(value: unknown): ProjectImage | null {
  if (!value || typeof value !== "object") return null;
  const item = value as JsonRecord;
  const url = text(item.url);
  return url ? { url, key: text(item.key), alt: text(item.alt) } : null;
}

/** A project with its cover, gallery and video (empty when the columns are NULL or not there yet). */
export function normalizeProjectDetail(row: JsonRecord): JsonRecord {
  const gallery = parseStoredJson(row.gallery_json);
  const video = parseStoredJson(row.video_json) as JsonRecord | null;
  const videoUrl = video && typeof video === "object" ? text(video.url) : null;
  return {
    ...normalizeProject(row),
    cover: projectImage(parseStoredJson(row.cover_json)),
    gallery: Array.isArray(gallery) ? gallery.map(projectImage).filter((item): item is ProjectImage => item !== null) : [],
    video: videoUrl && video ? ({ url: videoUrl, key: text(video.key), poster: text(video.poster) } satisfies ProjectVideo) : null,
  };
}

export function normalizeNote(row: JsonRecord): JsonRecord {
  const { tags_json, ...rest } = row;
  return {
    ...rest,
    tags: parseStoredJson(tags_json),
  };
}

export function normalizeEvent(row: JsonRecord): JsonRecord {
  const { payload_json, ...rest } = row;
  return {
    ...rest,
    payload: parseStoredJson(payload_json),
  };
}

export function normalizePost(row: JsonRecord): JsonRecord {
  const { tags_json, pinned, published_at, ...rest } = row;
  return {
    ...rest,
    tags: parseStoredJson(tags_json),
    pinned: Boolean(pinned),
    published_at,
    published: published_at != null,
  };
}

export function normalizeShelfItem(row: JsonRecord): JsonRecord {
  const { tags_json, metadata_json, showcase, published, ...rest } = row;
  return {
    ...rest,
    // Before 0065 the column isn't there; the reply always carries it.
    public_caption: rest.public_caption ?? null,
    ...("reading_format" in rest ? { reading_format: rest.reading_format ?? null } : {}),
    ...("reading_kind" in rest ? { reading_kind: rest.reading_kind ?? "book" } : {}),
    tags: parseStoredJson(tags_json),
    metadata: parseStoredJson(metadata_json),
    showcase: showcase == null ? false : Boolean(showcase),
    published: published == null ? true : Boolean(published),
  };
}

export function normalizeSkill(row: JsonRecord): JsonRecord {
  const { items_json, ...rest } = row;
  return {
    ...rest,
    items: parseStoredJson(items_json),
  };
}

export function normalizePhoto(row: JsonRecord): JsonRecord {
  const { tags_json, ...rest } = row;
  return {
    ...rest,
    tags: parseStoredJson(tags_json),
  };
}

export function normalizeStatusSnapshot(row: JsonRecord): JsonRecord {
  const { activity_json, spotify_json, payload_json, ...rest } = row;
  return {
    ...rest,
    activity: parseStoredJson(activity_json),
    spotify: parseStoredJson(spotify_json),
    payload: parseStoredJson(payload_json),
  };
}

export function normalizeWakaTimeHourly(row: JsonRecord): JsonRecord {
  const { languages_json, ...rest } = row;
  return {
    ...rest,
    languages: parseStoredJson(languages_json) ?? {},
  };
}
