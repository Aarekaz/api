import { z } from "zod";
import type { Env } from "../types/env";
import { deleteDocument, DocumentError, getDocument, insertDocument, saveDocument } from "./documents";
import { ulid } from "./documents-core";
import { getHighlight, HIGHLIGHT_STANCES, updateHighlight } from "./highlights";
import { ideaThreads } from "./idea-threads";
import { intelligence } from "./intelligence";
import { getLink, markRead, saveLink, setLinkNote, updateLink } from "./links";
import { addSaved, chapters, deleteSaved, listSaved, updateSaved, visitDay } from "./places";
import { readPractice, recordPractice, setPracticeGoals } from "./practice";
import { askSources } from "./ask-sources";
import { cleanExercises } from "../routes/training";
import { dayInZone, isDay } from "../utils/date";
import { MOOD_VALENCE } from "../routes/journal";

// Unified typed OS Action Layer:
// - 12 read tools execute immediately inside the agent loop (respecting scope).
// - 16 reversible write tools NEVER mutate user tables during planning; they only
//   validate arguments and target rows, producing a persisted preview plan.
// - 1 client navigation tool returns an open_target chip (read-only).
// - Publishing to anuragd.me (`published = true` / `setPublished`) is NEVER exposed.

export interface AgentScope {
  sources: Set<string>;
  journal: boolean;
  money: boolean;
  tz: string;
}

export interface AgentOpenTarget {
  space: string;
  item_id?: string;
  date?: string;
  label: string;
}

export interface AgentToolTrace {
  name: string;
  kind: "read" | "write" | "navigate";
  summary: string;
}

export type AgentPlanStatus = "proposed" | "executed" | "partial" | "undone" | "cancelled";
export type AgentStepStatus = "proposed" | "done" | "failed" | "skipped" | "undone";

export interface AgentActionStep {
  id: string;
  tool: string;
  space: string;
  title: string;
  detail: string;
  scope_label: string;
  reversible: boolean;
  args: Record<string, unknown>;
  status: AgentStepStatus;
  result_id?: string;
  error?: string;
  open_target?: AgentOpenTarget;
  undo_payload?: Record<string, unknown>;
}

export interface AgentActionPlan {
  id: string;
  prompt: string;
  model: string;
  status: AgentPlanStatus;
  steps: AgentActionStep[];
  created_at: string;
  executed_at: string | null;
  undone_at: string | null;
}

export interface AgentEvidenceBucket {
  citations: { index: number; kind: string; id: string; title: string; document_id?: string }[];
  links: { id: string; title: string; site: string | null; excerpt: string }[];
  photos: { id: number; title: string | null; location: string | null; description: string | null; shot_at: string | null; thumb_url: string | null }[];
  days: { date: string; label: string }[];
  open_targets: AgentOpenTarget[];
}

export interface OpenAiToolSpec {
  type: "function";
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

interface ToolDef {
  name: string;
  kind: "read" | "write" | "navigate";
  space: string;
  description: string;
  parameters: Record<string, unknown>;
  allowed: (scope: AgentScope) => boolean;
}

const ALL_TOOLS: ToolDef[] = [
  // ---- 12 Read Tools ----
  {
    name: "search_memory",
    kind: "read",
    space: "memory",
    description:
      "Search across notes, writing, saved articles, highlights, bookmarks, books, photos, places, Connected Days, and recurring Idea Threads (lexical + Qwen3 semantic).",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keywords or natural language question" },
      },
      required: ["query"],
      additionalProperties: false,
    },
    allowed: () => true,
  },
  {
    name: "list_documents",
    kind: "read",
    space: "writing",
    description: "List private notes and writing drafts (never locked docs).",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["note", "writing", "all"] },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes"),
  },
  {
    name: "read_document",
    kind: "read",
    space: "writing",
    description: "Read the full text and current version of one note, writing draft, or (if enabled) journal entry.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
      },
      required: ["id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes") || s.journal,
  },
  {
    name: "list_links",
    kind: "read",
    space: "inbox",
    description: "List saved Inbox articles/links with state, tags, progress, and notes.",
    parameters: {
      type: "object",
      properties: {
        unread_only: { type: "boolean" },
        starred_only: { type: "boolean" },
        tag: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles"),
  },
  {
    name: "list_highlights",
    kind: "read",
    space: "highlights",
    description: "List saved highlights, bookmarks, and annotations from articles and books.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        stance: { type: "string", enum: ["agree", "disagree", "question", "evidence"] },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles") || s.sources.has("library"),
  },
  {
    name: "list_idea_threads",
    kind: "read",
    space: "highlights",
    description: "List recurring cross-source Idea Threads clustered from embeddings, including unwritten threads and stance tensions.",
    parameters: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["all", "unwritten", "in_draft", "written"] },
        tension_only: { type: "boolean" },
        limit: { type: "integer", minimum: 1, maximum: 20 },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles") || s.sources.has("notes") || s.sources.has("library"),
  },
  {
    name: "get_health_and_practice",
    kind: "read",
    space: "health",
    description: "Read latest WHOOP recovery, sleep, and strain plus Practice goals, weekly progress, and writing voice stats.",
    parameters: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("health") || s.sources.has("notes"),
  },
  {
    name: "get_training",
    kind: "read",
    space: "training",
    description: "Read workout routines, today's picked workout, sets for a day, and recent 30-day training history.",
    parameters: {
      type: "object",
      properties: {
        day: { type: "string", description: "Optional YYYY-MM-DD local date" },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("training"),
  },
  {
    name: "list_library",
    kind: "read",
    space: "library",
    description: "List books, movies, shows, and anime from the personal shelf and uploaded book files.",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["book", "movie", "show", "anime", "all"] },
        status: { type: "string" },
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 40 },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("library"),
  },
  {
    name: "list_places",
    kind: "read",
    space: "places",
    description: "Read saved places, life chapters, visits on a specific YYYY-MM-DD day, or top visited places.",
    parameters: {
      type: "object",
      properties: {
        date: { type: "string", description: "Optional YYYY-MM-DD date" },
        mode: { type: "string", enum: ["summary", "saved", "chapters", "day", "unnamed"] },
      },
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("places"),
  },
  {
    name: "list_recipes",
    kind: "read",
    space: "cookbook",
    description: "List saved recipes from the Cookbook and recent cooking logs.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string" },
        limit: { type: "integer", minimum: 1, maximum: 30 },
      },
      additionalProperties: false,
    },
    allowed: () => true,
  },
  {
    name: "get_personal_context",
    kind: "read",
    space: "context",
    description: "Read recent context by topic: music (recent Spotify plays), now (Now page), journal (opt-in only), or money (opt-in only).",
    parameters: {
      type: "object",
      properties: {
        topic: { type: "string", enum: ["music", "now", "journal", "money"] },
        days: { type: "integer", minimum: 1, maximum: 365 },
      },
      required: ["topic"],
      additionalProperties: false,
    },
    allowed: () => true,
  },

  // ---- 16 Reversible Write Tools (propose-only during agent run) ----
  {
    name: "create_note",
    kind: "write",
    space: "writing",
    description: "Propose creating a new private note. Requires user confirmation before saving.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 300 },
        body: { type: "string", maxLength: 200000 },
        folder: { type: "string", maxLength: 200 },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes"),
  },
  {
    name: "create_draft",
    kind: "write",
    space: "writing",
    description: "Propose creating a new private writing draft (never published). Optionally attaches quotes from permitted highlight IDs.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", minLength: 1, maxLength: 300 },
        body: { type: "string", maxLength: 200000 },
        source_highlight_ids: { type: "array", items: { type: "string" }, maxItems: 12 },
      },
      required: ["title", "body"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes"),
  },
  {
    name: "append_to_document",
    kind: "write",
    space: "writing",
    description: "Propose appending text (with optional heading) to an existing private note or writing draft.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        text: { type: "string", minLength: 1, maxLength: 50000 },
        heading: { type: "string", maxLength: 200 },
      },
      required: ["id", "text"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes"),
  },
  {
    name: "update_document",
    kind: "write",
    space: "writing",
    description: "Propose renaming, moving, or updating the body of a private note or writing draft (never publishes).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        title: { type: "string", maxLength: 300 },
        folder: { type: "string", maxLength: 200 },
        body: { type: "string", maxLength: 200000 },
      },
      required: ["id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("notes"),
  },
  {
    name: "save_link",
    kind: "write",
    space: "inbox",
    description: "Propose saving a URL into the private Inbox with optional tags and note.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string" },
        tags: { type: "array", items: { type: "string" }, maxItems: 20 },
        note: { type: "string", maxLength: 5000 },
      },
      required: ["url"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles"),
  },
  {
    name: "update_link",
    kind: "write",
    space: "inbox",
    description: "Propose updating an Inbox article: mark read/archived or unread, star/unstar, retitle, set tags, or update note.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        read: { type: "boolean" },
        starred: { type: "boolean" },
        title: { type: "string", maxLength: 300 },
        tags: { type: "array", items: { type: "string" }, maxItems: 30 },
        note: { type: ["string", "null"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles"),
  },
  {
    name: "update_highlight",
    kind: "write",
    space: "highlights",
    description: "Propose setting a private reading stance (agree/disagree/question/evidence/null) or note on a highlight (never publishes).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string" },
        stance: { type: ["string", "null"], enum: ["agree", "disagree", "question", "evidence", null] },
        note: { type: ["string", "null"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("articles") || s.sources.has("library"),
  },
  {
    name: "create_journal_entry",
    kind: "write",
    space: "journal",
    description: "Propose creating a private journal entry. Available ONLY when the user enabled Journal for this session.",
    parameters: {
      type: "object",
      properties: {
        body: { type: "string", minLength: 1, maxLength: 100000 },
        mood: { type: "string", enum: ["great", "good", "okay", "low", "rough"] },
        happened_at: { type: "string" },
        place_name: { type: "string", maxLength: 200 },
        prompt: { type: "string", maxLength: 500 },
      },
      required: ["body"],
      additionalProperties: false,
    },
    allowed: (s) => s.journal,
  },
  {
    name: "add_routine_exercise",
    kind: "write",
    space: "training",
    description: "Propose adding an exercise to a workout routine (resolve by routine_id or routine_name).",
    parameters: {
      type: "object",
      properties: {
        routine_id: { type: "string" },
        routine_name: { type: "string" },
        exercise: { type: "string", minLength: 1, maxLength: 120 },
        sets: { type: "integer", minimum: 1, maximum: 20 },
        reps: { type: "integer", minimum: 1, maximum: 200 },
        reps_max: { type: "integer", minimum: 1, maximum: 200 },
        weight: { type: "number" },
        unit: { type: "string", enum: ["lb", "kg"] },
        rest: { type: "integer", minimum: 0, maximum: 900 },
      },
      required: ["exercise", "sets", "reps"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("training"),
  },
  {
    name: "pick_today_workout",
    kind: "write",
    space: "training",
    description: "Propose overriding which workout routine is picked for a given YYYY-MM-DD day (or null to reset to rotation).",
    parameters: {
      type: "object",
      properties: {
        day: { type: "string" },
        routine_id: { type: ["string", "null"] },
      },
      required: ["day", "routine_id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("training"),
  },
  {
    name: "log_workout_set",
    kind: "write",
    space: "training",
    description: "Propose logging or updating one workout set for a given YYYY-MM-DD day.",
    parameters: {
      type: "object",
      properties: {
        day: { type: "string" },
        exercise: { type: "string", minLength: 1, maxLength: 120 },
        set_number: { type: "integer", minimum: 1, maximum: 30 },
        reps: { type: "integer", minimum: 0, maximum: 500 },
        weight: { type: "number" },
        unit: { type: "string", enum: ["lb", "kg"] },
        rpe: { type: "number", minimum: 1, maximum: 10 },
        routine_id: { type: "string" },
      },
      required: ["day", "exercise", "set_number", "reps"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("training"),
  },
  {
    name: "add_library_item",
    kind: "write",
    space: "library",
    description: "Propose adding a private book, movie, show, or anime to the personal shelf (always private, never published).",
    parameters: {
      type: "object",
      properties: {
        type: { type: "string", enum: ["book", "movie", "show", "anime"] },
        title: { type: "string", minLength: 1, maxLength: 300 },
        author: { type: "string", maxLength: 200 },
        status: { type: "string", enum: ["want_to_read", "reading", "watching", "plan_to_watch", "completed", "on_hold", "dropped"] },
        rating: { type: "number", minimum: 0, maximum: 10 },
        note: { type: "string", maxLength: 5000 },
      },
      required: ["type", "title"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("library"),
  },
  {
    name: "update_library_item",
    kind: "write",
    space: "library",
    description: "Propose updating status, progress, rating, or private note on an existing shelf item (never publishes).",
    parameters: {
      type: "object",
      properties: {
        id: { type: "integer" },
        status: { type: "string" },
        progress_current: { type: "number" },
        progress_total: { type: "number" },
        progress_unit: { type: "string" },
        rating: { type: ["number", "null"] },
        note: { type: ["string", "null"] },
      },
      required: ["id"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("library"),
  },
  {
    name: "save_or_rename_place",
    kind: "write",
    space: "places",
    description: "Propose renaming/updating an existing saved place (via saved_place_id) or creating a new saved place (requires latitude & longitude).",
    parameters: {
      type: "object",
      properties: {
        saved_place_id: { type: "integer" },
        name: { type: "string", minLength: 1, maxLength: 200 },
        kind: { type: "string", enum: ["home", "work", "school", "gym", "cafe", "restaurant", "park", "other", "hidden"] },
        privacy: { type: "string", enum: ["normal", "sensitive", "hidden"] },
        latitude: { type: "number", minimum: -90, maximum: 90 },
        longitude: { type: "number", minimum: -180, maximum: 180 },
        radius_m: { type: "number", minimum: 10, maximum: 5000 },
        note: { type: ["string", "null"] },
      },
      required: ["name"],
      additionalProperties: false,
    },
    allowed: (s) => s.sources.has("places"),
  },
  {
    name: "log_cooked_recipe",
    kind: "write",
    space: "cookbook",
    description: "Propose logging that a saved recipe was cooked on a day.",
    parameters: {
      type: "object",
      properties: {
        recipe_id: { type: "string" },
        cooked_on: { type: "string" },
        rating: { type: "integer", minimum: 1, maximum: 5 },
        note: { type: "string", maxLength: 2000 },
        servings: { type: "number", minimum: 0.25, maximum: 100 },
      },
      required: ["recipe_id"],
      additionalProperties: false,
    },
    allowed: () => true,
  },
  {
    name: "record_practice",
    kind: "write",
    space: "practice",
    description: "Propose marking a completed practice day (spoken/written/reflected) or updating Practice goals.",
    parameters: {
      type: "object",
      properties: {
        day: { type: "string" },
        mark: { type: "string", enum: ["spoken", "written", "reflected"] },
        goals: {
          type: "object",
          properties: {
            minutes: { type: "integer", minimum: 1, maximum: 120 },
            reading: { type: "integer", minimum: 0, maximum: 7 },
            writing: { type: "integer", minimum: 0, maximum: 7 },
            speaking: { type: "integer", minimum: 0, maximum: 7 },
            reflection: { type: "integer", minimum: 0, maximum: 7 },
          },
          additionalProperties: false,
        },
      },
      additionalProperties: false,
    },
    allowed: () => true,
  },

  // ---- 1 Navigation Tool ----
  {
    name: "navigate_app",
    kind: "navigate",
    space: "app",
    description: "Offer a clickable button to open a specific OS space, item, or date in the client app.",
    parameters: {
      type: "object",
      properties: {
        space: {
          type: "string",
          enum: ["today", "inbox", "discover", "books", "highlights", "writing", "practice", "journal", "places", "photography", "body", "training", "cookbook", "watching", "library", "money", "wrapped"],
        },
        item_id: { type: "string" },
        date: { type: "string" },
        label: { type: "string", minLength: 1, maxLength: 80 },
      },
      required: ["space", "label"],
      additionalProperties: false,
    },
    allowed: () => true,
  },
];

export function toolSpecsForScope(scope: AgentScope): OpenAiToolSpec[] {
  return ALL_TOOLS.filter((tool) => tool.allowed(scope)).map((tool) => ({
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

export function findToolDef(name: string): ToolDef | undefined {
  return ALL_TOOLS.find((t) => t.name === name);
}

// ---- Zod schemas for validating tool arguments ----

const WriteSchemas = {
  create_note: z.object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(200_000),
    folder: z.string().trim().max(200).optional(),
  }),
  create_draft: z.object({
    title: z.string().trim().min(1).max(300),
    body: z.string().max(200_000),
    source_highlight_ids: z.array(z.string().trim().min(1).max(128)).max(12).optional(),
  }),
  append_to_document: z.object({
    id: z.string().trim().min(1).max(128),
    text: z.string().trim().min(1).max(50_000),
    heading: z.string().trim().max(200).optional(),
  }),
  update_document: z.object({
    id: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(300).optional(),
    folder: z.string().trim().max(200).optional(),
    body: z.string().max(200_000).optional(),
  }),
  save_link: z.object({
    url: z.string().trim().url().max(2000),
    tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
    note: z.string().max(5000).optional(),
  }),
  update_link: z.object({
    id: z.string().trim().min(1).max(128),
    read: z.boolean().optional(),
    starred: z.boolean().optional(),
    title: z.string().trim().min(1).max(300).optional(),
    tags: z.array(z.string().trim().min(1).max(40)).max(30).optional(),
    note: z.string().max(5000).nullable().optional(),
  }),
  update_highlight: z.object({
    id: z.string().trim().min(1).max(128),
    stance: z.enum(HIGHLIGHT_STANCES).nullable().optional(),
    note: z.string().max(5000).nullable().optional(),
  }),
  create_journal_entry: z.object({
    body: z.string().trim().min(1).max(100_000),
    mood: z.enum(["great", "good", "okay", "low", "rough"]).optional(),
    happened_at: z.string().optional(),
    place_name: z.string().trim().min(1).max(200).optional(),
    prompt: z.string().trim().max(500).optional(),
  }),
  add_routine_exercise: z.object({
    routine_id: z.string().trim().max(64).optional(),
    routine_name: z.string().trim().max(120).optional(),
    exercise: z.string().trim().min(1).max(120),
    sets: z.number().int().min(1).max(20),
    reps: z.number().int().min(1).max(200),
    reps_max: z.number().int().min(1).max(200).optional(),
    weight: z.number().finite().optional(),
    unit: z.enum(["lb", "kg"]).optional(),
    rest: z.number().int().min(0).max(900).optional(),
  }),
  pick_today_workout: z.object({
    day: z.string().refine(isDay, "Expected YYYY-MM-DD"),
    routine_id: z.string().trim().max(64).nullable(),
  }),
  log_workout_set: z.object({
    day: z.string().refine(isDay, "Expected YYYY-MM-DD"),
    exercise: z.string().trim().min(1).max(120),
    set_number: z.number().int().min(1).max(30),
    reps: z.number().int().min(0).max(500),
    weight: z.number().finite().optional(),
    unit: z.enum(["lb", "kg"]).optional(),
    rpe: z.number().min(1).max(10).optional(),
    routine_id: z.string().trim().max(64).optional(),
  }),
  add_library_item: z.object({
    type: z.enum(["book", "movie", "show", "anime"]),
    title: z.string().trim().min(1).max(300),
    author: z.string().trim().max(200).optional(),
    status: z.enum(["want_to_read", "reading", "watching", "plan_to_watch", "completed", "on_hold", "dropped"]).optional(),
    rating: z.number().min(0).max(10).optional(),
    note: z.string().max(5000).optional(),
  }),
  update_library_item: z.object({
    id: z.number().int().positive(),
    status: z.string().trim().max(40).optional(),
    progress_current: z.number().finite().min(0).optional(),
    progress_total: z.number().finite().min(0).optional(),
    progress_unit: z.string().trim().max(24).optional(),
    rating: z.number().min(0).max(10).nullable().optional(),
    note: z.string().max(5000).nullable().optional(),
  }),
  save_or_rename_place: z.object({
    saved_place_id: z.number().int().positive().optional(),
    name: z.string().trim().min(1).max(200),
    kind: z.enum(["home", "work", "school", "gym", "cafe", "restaurant", "park", "other", "hidden"]).optional(),
    privacy: z.enum(["normal", "sensitive", "hidden"]).optional(),
    latitude: z.number().min(-90).max(90).optional(),
    longitude: z.number().min(-180).max(180).optional(),
    radius_m: z.number().min(10).max(5000).optional(),
    note: z.string().max(2000).nullable().optional(),
  }),
  log_cooked_recipe: z.object({
    recipe_id: z.string().trim().min(1).max(128),
    cooked_on: z.string().refine(isDay, "Expected YYYY-MM-DD").optional(),
    rating: z.number().int().min(1).max(5).optional(),
    note: z.string().max(2000).optional(),
    servings: z.number().min(0.25).max(100).optional(),
  }),
  record_practice: z.object({
    day: z.string().refine(isDay, "Expected YYYY-MM-DD").optional(),
    mark: z.enum(["spoken", "written", "reflected"]).optional(),
    goals: z.object({
      minutes: z.number().int().min(1).max(120).optional(),
      reading: z.number().int().min(0).max(7).optional(),
      writing: z.number().int().min(0).max(7).optional(),
      speaking: z.number().int().min(0).max(7).optional(),
      reflection: z.number().int().min(0).max(7).optional(),
    }).optional(),
  }),
};

function clip(value: unknown, limit = 6000): string {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function safeParseJSON(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function likeEscape(s: string): string {
  return `%${s.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
}

function matchRoutine<T extends { id: string; name: string }>(routines: T[], id?: string, name?: string): T | undefined {
  if (id) {
    const exact = routines.find((r) => r.id === id);
    if (exact) return exact;
  }
  if (!name) return undefined;
  const wanted = name.toLowerCase().trim();
  return (
    routines.find((r) => r.name.toLowerCase() === wanted) ??
    routines.find((r) => {
      const parts = r.name.toLowerCase().split("·").map((p) => p.trim());
      return parts.includes(wanted) || parts.some((p) => wanted.includes(p)) || r.name.toLowerCase().includes(wanted);
    })
  );
}

// ---- Tool Execution During Agent Loop ----

export async function invokeAgentTool(
  env: Env,
  name: string,
  rawArgs: string,
  scope: AgentScope,
  bucket: AgentEvidenceBucket,
  proposedSteps: AgentActionStep[],
): Promise<{ output: string; trace: AgentToolTrace | null }> {
  const def = findToolDef(name);
  if (!def) {
    return { output: JSON.stringify({ error: `Unknown tool: ${name}` }), trace: null };
  }
  if (!def.allowed(scope)) {
    return {
      output: JSON.stringify({ error: `Permission denied: ${name} is turned off for this session.` }),
      trace: null,
    };
  }
  const args = safeParseJSON(rawArgs);

  try {
    if (def.kind === "read") {
      const result = await runReadTool(env, name, args, scope, bucket);
      return {
        output: clip(result.data, 7000),
        trace: { name, kind: "read", summary: result.summary },
      };
    }
    if (def.kind === "navigate") {
      const target = z.object({
        space: z.string().min(1).max(40),
        item_id: z.string().max(128).optional(),
        date: z.string().max(20).optional(),
        label: z.string().trim().min(1).max(80),
      }).parse(args);
      bucket.open_targets.push(target);
      return {
        output: JSON.stringify({ ok: true, added_button: target.label }),
        trace: { name, kind: "navigate", summary: `Link: ${target.label}` },
      };
    }
    const step = await proposeWriteStep(env, name, args, scope);
    proposedSteps.push(step);
    return {
      output: JSON.stringify({
        proposed: true,
        step_id: step.id,
        title: step.title,
        detail: step.detail,
        note: "Not executed yet — waiting for user confirmation in the review card.",
      }),
      trace: { name, kind: "write", summary: `Proposed: ${step.title}` },
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Tool call failed";
    return { output: JSON.stringify({ error: message }), trace: null };
  }
}

async function runReadTool(
  env: Env,
  name: string,
  args: Record<string, unknown>,
  scope: AgentScope,
  bucket: AgentEvidenceBucket,
): Promise<{ data: unknown; summary: string }> {
  switch (name) {
    case "search_memory": {
      const query = z.string().trim().min(1).max(512).parse(args.query);
      const found = await askSources(env, query, scope.journal, scope.tz);
      let idx = bucket.citations.length;
      for (const doc of found.results.slice(0, 6)) {
        if (!bucket.citations.some((c) => c.id === doc.id)) {
          idx += 1;
          bucket.citations.push({ index: idx, kind: doc.kind, id: doc.id, title: doc.title || doc.kind, document_id: doc.id });
        }
      }
      for (const hl of found.highlights.slice(0, 6)) {
        if (!bucket.citations.some((c) => c.id === hl.id)) {
          idx += 1;
          bucket.citations.push({ index: idx, kind: hl.highlight_kind, id: hl.id, title: hl.title || "Highlight", document_id: hl.document_id });
        }
      }
      for (const link of found.links.slice(0, 6)) {
        if (!bucket.links.some((l) => l.id === link.id)) bucket.links.push(link);
      }
      for (const photo of (found.photos ?? []).slice(0, 6)) {
        if (!bucket.photos.some((p) => p.id === photo.id)) bucket.photos.push(photo);
      }
      for (const day of (found.days ?? []).slice(0, 4)) {
        if (!bucket.days.some((d) => d.date === day.date)) bucket.days.push({ date: day.date, label: day.label });
      }
      return { data: found, summary: `Searched memory: “${query.slice(0, 40)}”` };
    }
    case "list_documents": {
      const kind = typeof args.kind === "string" ? args.kind : "all";
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
      const query = typeof args.query === "string" ? args.query.trim() : "";
      const where = ["deleted_at IS NULL", "visibility != 'locked'", "(source IS NULL OR source NOT GLOB 'trail:*')"];
      const params: unknown[] = [];
      if (kind === "note" || kind === "writing") {
        where.push("kind = ?");
        params.push(kind);
      } else {
        where.push("kind IN ('note','writing')");
      }
      if (query) {
        where.push("(title LIKE ? ESCAPE '\\' OR body LIKE ? ESCAPE '\\')");
        const like = likeEscape(query);
        params.push(like, like);
      }
      const { results } = await env.DB.prepare(
        `SELECT id, kind, title, folder, status, version, updated_at, substr(body, 1, 220) AS preview
         FROM documents WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`,
      ).bind(...params, limit).all();
      return { data: { items: results ?? [] }, summary: `Listed ${(results ?? []).length} documents` };
    }
    case "read_document": {
      const id = z.string().trim().min(1).max(128).parse(args.id);
      const row = await getDocument(env, id);
      if (row.kind === "journal" && !scope.journal) {
        throw new Error("Journal access is off for this session.");
      }
      if (row.kind !== "journal" && row.visibility === "locked") {
        throw new Error("Locked documents cannot be read by Ask.");
      }
      return {
        data: {
          id: row.id,
          kind: row.kind,
          title: row.title,
          folder: row.folder,
          status: row.status,
          version: row.version,
          updated_at: row.updated_at,
          body: row.body.slice(0, 5000),
        },
        summary: `Read “${row.title}”`,
      };
    }
    case "list_links": {
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
      const where = ["d.kind = 'link'", "d.deleted_at IS NULL", "d.visibility != 'locked'", "(d.source IS NULL OR d.source NOT GLOB 'trail:*' OR l.read_at IS NOT NULL)"];
      const params: unknown[] = [];
      if (args.unread_only === true) where.push("l.read_at IS NULL");
      if (args.starred_only === true) where.push("json_extract(d.frontmatter_json, '$.starred_at') IS NOT NULL");
      if (typeof args.tag === "string" && args.tag.trim()) {
        where.push("EXISTS (SELECT 1 FROM json_each(coalesce(json_extract(d.frontmatter_json, '$.tags'), '[]')) WHERE lower(value) = lower(?))");
        params.push(args.tag.trim());
      }
      if (typeof args.query === "string" && args.query.trim()) {
        const like = likeEscape(args.query.trim());
        where.push("(d.title LIKE ? ESCAPE '\\' OR coalesce(l.site,'') LIKE ? ESCAPE '\\' OR coalesce(l.excerpt,'') LIKE ? ESCAPE '\\')");
        params.push(like, like, like);
      }
      const { results } = await env.DB.prepare(
        `SELECT d.id, d.title, l.url, l.site, l.reading_minutes, l.read_at, d.created_at,
           json_extract(d.frontmatter_json, '$.starred_at') AS starred_at,
           json_extract(d.frontmatter_json, '$.tags') AS tags,
           r.progress, r.note, substr(coalesce(l.excerpt,''), 1, 200) AS excerpt
         FROM links l
         JOIN documents d ON d.id = l.document_id
         LEFT JOIN link_reading r ON r.document_id = l.document_id
         WHERE ${where.join(" AND ")}
         ORDER BY d.created_at DESC LIMIT ?`,
      ).bind(...params, limit).all();
      return { data: { items: results ?? [] }, summary: `Listed ${(results ?? []).length} Inbox links` };
    }
    case "list_highlights": {
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
      const where = ["h.deleted_at IS NULL", "((d.id IS NOT NULL AND d.deleted_at IS NULL AND d.visibility != 'locked') OR (b.id IS NOT NULL AND b.deleted_at IS NULL))"];
      const params: unknown[] = [];
      if (typeof args.stance === "string" && (HIGHLIGHT_STANCES as readonly string[]).includes(args.stance)) {
        where.push("h.stance = ?");
        params.push(args.stance);
      }
      if (typeof args.query === "string" && args.query.trim()) {
        const like = likeEscape(args.query.trim());
        where.push("(h.text LIKE ? ESCAPE '\\' OR coalesce(h.note,'') LIKE ? ESCAPE '\\' OR coalesce(d.title, b.title, '') LIKE ? ESCAPE '\\')");
        params.push(like, like, like);
      }
      const { results } = await env.DB.prepare(
        `SELECT h.id, h.document_id, h.kind AS highlight_kind, h.stance,
           substr(h.text, 1, 320) AS text, substr(coalesce(h.note,''), 1, 240) AS note,
           coalesce(d.title, b.title) AS title, h.created_at
         FROM highlights h
         LEFT JOIN documents d ON d.id = h.document_id
         LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6)
         WHERE ${where.join(" AND ")}
         ORDER BY h.created_at DESC LIMIT ?`,
      ).bind(...params, limit).all();
      return { data: { items: results ?? [] }, summary: `Listed ${(results ?? []).length} highlights` };
    }
    case "list_idea_threads": {
      const status = z.enum(["all", "unwritten", "in_draft", "written"]).catch("all").parse(args.status);
      const limit = Math.min(Math.max(Number(args.limit) || 8, 1), 20);
      const found = await ideaThreads(env, {
        status,
        tension: args.tension_only === true ? true : undefined,
        limit,
        label: false,
      });
      return { data: found, summary: `Read ${found.threads.length} idea threads` };
    }
    case "get_health_and_practice": {
      const local = dayInZone(scope.tz);
      const today = local(Date.now());
      const [recovery, sleep, cycle, practice, intel] = await Promise.all([
        env.DB.prepare("SELECT recovery_score, resting_heart_rate, hrv_rmssd_milliseconds, spo2_percentage, upstream_updated_at FROM whoop_recoveries WHERE deleted_at IS NULL ORDER BY upstream_updated_at DESC LIMIT 1").first().catch(() => null),
        env.DB.prepare("SELECT start_at, end_at, sleep_performance_percentage, sleep_efficiency_percentage, stage_light_milliseconds, stage_slow_wave_milliseconds, stage_rem_milliseconds FROM whoop_sleeps WHERE deleted_at IS NULL AND coalesce(nap, 0) = 0 ORDER BY end_at DESC LIMIT 1").first().catch(() => null),
        env.DB.prepare("SELECT start_at, end_at, strain, kilojoules, average_heart_rate FROM whoop_cycles WHERE deleted_at IS NULL ORDER BY start_at DESC LIMIT 1").first().catch(() => null),
        readPractice(env, Number(today.slice(0, 4)), local).catch(() => null),
        intelligence(env, scope.tz).catch(() => null),
      ]);
      return {
        data: { today, whoop: { recovery, sleep, cycle }, practice_goals: practice?.goals ?? null, recent_practice_days: practice?.days.slice(-10) ?? [], intelligence: intel },
        summary: "Read health, practice, and writing stats",
      };
    }
    case "get_training": {
      const local = dayInZone(scope.tz);
      const today = typeof args.day === "string" && isDay(args.day) ? args.day : local(Date.now());
      const since = new Date(Date.now() - 30 * 86_400_000).toISOString().slice(0, 10);
      const [routines, pick, daySets, history] = await env.DB.batch([
        env.DB.prepare("SELECT id, name, weekdays, exercises_json, position FROM training_routines WHERE archived = 0 ORDER BY position, created_at"),
        env.DB.prepare("SELECT day, routine_id FROM training_picks WHERE day = ?").bind(today),
        env.DB.prepare("SELECT exercise, set_number, reps, weight, unit, rpe, done_at, routine_id FROM training_sets WHERE day = ? ORDER BY exercise, set_number").bind(today),
        env.DB.prepare("SELECT day, routine_id, count(*) AS sets FROM training_sets WHERE day >= ? GROUP BY day, routine_id ORDER BY day DESC LIMIT 30").bind(since),
      ]);
      return {
        data: {
          day: today,
          routines: (routines.results ?? []).map((r) => {
            const row = r as Record<string, unknown>;
            return { ...row, exercises: JSON.parse(String(row.exercises_json ?? "[]")) };
          }),
          picked: pick.results?.[0] ?? null,
          sets_on_day: daySets.results ?? [],
          recent_history: history.results ?? [],
        },
        summary: `Read training plan & ${today}`,
      };
    }
    case "list_library": {
      const limit = Math.min(Math.max(Number(args.limit) || 20, 1), 40);
      const where: string[] = ["1=1"];
      const params: unknown[] = [];
      if (typeof args.type === "string" && args.type !== "all") {
        where.push("type = ?");
        params.push(args.type);
      }
      if (typeof args.status === "string" && args.status.trim()) {
        where.push("status = ?");
        params.push(args.status.trim());
      }
      if (typeof args.query === "string" && args.query.trim()) {
        const like = likeEscape(args.query.trim());
        where.push("(title LIKE ? ESCAPE '\\' OR coalesce(author,'') LIKE ? ESCAPE '\\')");
        params.push(like, like);
      }
      const shelf = await env.DB.prepare(
        `SELECT id, type, title, author, status, rating, progress_current, progress_total, progress_unit, published, updated_at
         FROM shelf_items WHERE ${where.join(" AND ")} ORDER BY updated_at DESC, id DESC LIMIT ?`,
      ).bind(...params, limit).all();
      return { data: { items: shelf.results ?? [] }, summary: `Listed ${(shelf.results ?? []).length} library items` };
    }
    case "list_places": {
      const mode = typeof args.mode === "string" ? args.mode : "summary";
      if (mode === "day" && typeof args.date === "string" && isDay(args.date)) {
        const day = await visitDay(env, args.date, 0);
        return { data: day, summary: `Read places on ${args.date}` };
      }
      if (mode === "saved") {
        const saved = await listSaved(env);
        return { data: { saved_places: saved }, summary: `Listed ${saved.length} saved places` };
      }
      if (mode === "chapters") {
        const list = await chapters(env);
        return { data: { chapters: list.slice(-12) }, summary: `Read ${list.length} life chapters` };
      }
      if (mode === "unnamed") {
        const { results } = await env.DB.prepare(
          `SELECT round(latitude, 3) AS lat, round(longitude, 3) AS lng, city, count(*) AS visits
           FROM visits WHERE place IS NULL OR trim(place) = ''
           GROUP BY lat, lng, city ORDER BY visits DESC LIMIT 20`,
        ).all();
        return { data: { unnamed_clusters: results ?? [] }, summary: `Listed ${(results ?? []).length} unnamed clusters` };
      }
      const [saved, chap] = await Promise.all([listSaved(env), chapters(env)]);
      return { data: { saved_places: saved.slice(0, 30), recent_chapters: chap.slice(-6) }, summary: "Read places summary" };
    }
    case "list_recipes": {
      const limit = Math.min(Math.max(Number(args.limit) || 15, 1), 30);
      const where = ["deleted_at IS NULL"];
      const params: unknown[] = [];
      if (typeof args.query === "string" && args.query.trim()) {
        const like = likeEscape(args.query.trim());
        where.push("(title LIKE ? ESCAPE '\\' OR coalesce(summary,'') LIKE ? ESCAPE '\\' OR coalesce(tags_json,'') LIKE ? ESCAPE '\\')");
        params.push(like, like, like);
      }
      const [recipes, logs] = await env.DB.batch([
        env.DB.prepare(`SELECT id, title, summary, total_minutes, servings, tags_json, favorite FROM recipes WHERE ${where.join(" AND ")} ORDER BY updated_at DESC LIMIT ?`).bind(...params, limit),
        env.DB.prepare("SELECT id, recipe_id, cooked_on, rating, note FROM recipe_log ORDER BY cooked_on DESC, id DESC LIMIT 15"),
      ]);
      return { data: { recipes: recipes.results ?? [], recent_log: logs.results ?? [] }, summary: `Listed ${(recipes.results ?? []).length} recipes` };
    }
    case "get_personal_context": {
      const topic = z.enum(["music", "now", "journal", "money"]).parse(args.topic);
      if (topic === "music") {
        const { results } = await env.DB.prepare(
          "SELECT played_at, track, artists, album FROM music_plays ORDER BY played_at DESC LIMIT 20",
        ).all();
        return { data: { recent_plays: results ?? [] }, summary: "Read recent music" };
      }
      if (topic === "now") {
        const row = await env.DB.prepare("SELECT * FROM now_state WHERE id = 1").first();
        return { data: { now: row ?? null }, summary: "Read Now page" };
      }
      if (topic === "journal") {
        if (!scope.journal) throw new Error("Journal access is turned off for this session.");
        const days = Math.min(Math.max(Number(args.days) || 30, 1), 365);
        const since = new Date(Date.now() - days * 86_400_000).toISOString();
        const { results } = await env.DB.prepare(
          `SELECT id, title, created_at, frontmatter_json, substr(body, 1, 350) AS body
           FROM documents WHERE kind = 'journal' AND deleted_at IS NULL AND created_at >= ?
           ORDER BY created_at DESC LIMIT 20`,
        ).bind(since).all();
        return { data: { entries: results ?? [] }, summary: `Read ${(results ?? []).length} journal entries` };
      }
      if (!scope.money) throw new Error("Money access is turned off for this session.");
      const plan = await env.DB.prepare("SELECT * FROM finance_plan WHERE id = 1").first();
      return { data: { finance_plan: plan ?? null }, summary: "Read money plan" };
    }
    default:
      throw new Error(`Unsupported read tool: ${name}`);
  }
}

// ---- Write Proposal (read-only validation; ZERO mutation) ----

async function proposeWriteStep(
  env: Env,
  name: string,
  raw: Record<string, unknown>,
  scope: AgentScope,
): Promise<AgentActionStep> {
  const id = ulid();
  const base = { id, tool: name, scope_label: "Private · Reversible", reversible: true, status: "proposed" as const };

  switch (name) {
    case "create_note": {
      const args = WriteSchemas.create_note.parse(raw);
      return {
        ...base,
        space: "writing",
        title: `Create note: “${args.title}”`,
        detail: `${args.folder ? `${args.folder} · ` : ""}${args.body.slice(0, 140)}`,
        args,
        open_target: { space: "writing", label: `Open “${args.title}”` },
      };
    }
    case "create_draft": {
      const args = WriteSchemas.create_draft.parse(raw);
      const count = args.source_highlight_ids?.length ?? 0;
      return {
        ...base,
        space: "writing",
        title: `Create draft: “${args.title}”`,
        detail: count > 0 ? `Private draft attaching ${count} highlight${count === 1 ? "" : "s"}` : args.body.slice(0, 140),
        args,
        open_target: { space: "writing", label: `Open draft “${args.title}”` },
      };
    }
    case "append_to_document": {
      const args = WriteSchemas.append_to_document.parse(raw);
      const doc = await getDocument(env, args.id);
      if (doc.kind === "journal" || doc.visibility === "locked") {
        throw new Error("Cannot edit locked or journal documents with append_to_document.");
      }
      return {
        ...base,
        space: "writing",
        title: `Append to “${doc.title}”`,
        detail: `${args.heading ? `## ${args.heading} · ` : ""}${args.text.slice(0, 140)}`,
        args,
        open_target: { space: "writing", item_id: doc.id, label: `Open “${doc.title}”` },
      };
    }
    case "update_document": {
      const args = WriteSchemas.update_document.parse(raw);
      const doc = await getDocument(env, args.id);
      if (doc.kind === "journal" || doc.visibility === "locked") {
        throw new Error("Cannot edit locked or journal documents.");
      }
      const changes = [args.title ? `title → “${args.title}”` : "", args.folder !== undefined ? `folder → ${args.folder}` : "", args.body !== undefined ? "update body" : ""].filter(Boolean);
      if (!changes.length) throw new Error("Provide title, folder, or body to update.");
      return {
        ...base,
        space: "writing",
        title: `Update “${doc.title}”`,
        detail: changes.join(" · "),
        args,
        open_target: { space: "writing", item_id: doc.id, label: `Open “${args.title ?? doc.title}”` },
      };
    }
    case "save_link": {
      const args = WriteSchemas.save_link.parse(raw);
      return {
        ...base,
        space: "inbox",
        title: `Save link to Inbox`,
        detail: [args.url, args.tags?.length ? `tags: ${args.tags.join(", ")}` : ""].filter(Boolean).join(" · "),
        args,
        open_target: { space: "inbox", label: "Open Inbox" },
      };
    }
    case "update_link": {
      const args = WriteSchemas.update_link.parse(raw);
      const link = await getLink(env, args.id);
      const changes = [
        args.read === true ? "mark read & archive" : args.read === false ? "move back to Inbox" : "",
        args.starred === true ? "star" : args.starred === false ? "unstar" : "",
        args.title ? `rename → “${args.title}”` : "",
        args.tags ? `tags: ${args.tags.join(", ") || "none"}` : "",
        args.note !== undefined ? (args.note ? "update note" : "clear note") : "",
      ].filter(Boolean);
      if (!changes.length) throw new Error("Provide at least one link change.");
      return {
        ...base,
        space: "inbox",
        title: `Update “${link.title}”`,
        detail: changes.join(" · "),
        args,
        open_target: { space: "inbox", item_id: link.id, label: `Open “${link.title.slice(0, 40)}”` },
      };
    }
    case "update_highlight": {
      const args = WriteSchemas.update_highlight.parse(raw);
      const hl = await getHighlight(env, args.id);
      const changes = [
        args.stance !== undefined ? `stance → ${args.stance ?? "none"}` : "",
        args.note !== undefined ? (args.note ? "update note" : "clear note") : "",
      ].filter(Boolean);
      if (!changes.length) throw new Error("Provide stance or note to update.");
      return {
        ...base,
        space: "highlights",
        title: `Tag highlight in “${hl.title ?? "reading"}”`,
        detail: changes.join(" · "),
        args,
        open_target: { space: "highlights", item_id: hl.id, label: "Open Highlights" },
      };
    }
    case "create_journal_entry": {
      if (!scope.journal) throw new Error("Journal access is turned off for this session.");
      const args = WriteSchemas.create_journal_entry.parse(raw);
      return {
        ...base,
        space: "journal",
        title: "Create journal entry",
        detail: [args.mood ? `mood: ${args.mood}` : "", args.place_name ?? "", args.body.slice(0, 120)].filter(Boolean).join(" · "),
        args,
        open_target: { space: "journal", label: "Open Journal" },
      };
    }
    case "add_routine_exercise": {
      const args = WriteSchemas.add_routine_exercise.parse(raw);
      const { results } = await env.DB.prepare("SELECT id, name FROM training_routines WHERE archived = 0 ORDER BY position").all<{ id: string; name: string }>();
      const routine = matchRoutine(results ?? [], args.routine_id, args.routine_name);
      if (!routine) throw new Error(`Routine not found. Available: ${(results ?? []).map((r) => r.name).join(", ")}`);
      return {
        ...base,
        space: "training",
        title: `Add ${args.exercise} to ${routine.name}`,
        detail: `${args.sets} × ${args.reps}${args.reps_max ? `–${args.reps_max}` : ""}${args.weight ? ` @ ${args.weight} ${args.unit ?? "lb"}` : ""}`,
        args: { ...args, routine_id: routine.id, routine_name: routine.name },
        open_target: { space: "training", label: "Open Training" },
      };
    }
    case "pick_today_workout": {
      const args = WriteSchemas.pick_today_workout.parse(raw);
      let label = "Reset to rotation";
      if (args.routine_id) {
        const r = await env.DB.prepare("SELECT name FROM training_routines WHERE id = ? AND archived = 0").bind(args.routine_id).first<{ name: string }>();
        if (!r) throw new Error(`Routine ${args.routine_id} not found.`);
        label = r.name;
      }
      return {
        ...base,
        space: "training",
        title: `Set workout for ${args.day}: ${label}`,
        detail: args.routine_id ? `Override rotation with ${label}` : "Return to normal rotation",
        args,
        open_target: { space: "training", date: args.day, label: "Open Training" },
      };
    }
    case "log_workout_set": {
      const args = WriteSchemas.log_workout_set.parse(raw);
      return {
        ...base,
        space: "training",
        title: `Log ${args.exercise} (Set ${args.set_number})`,
        detail: `${args.day} · ${args.reps} reps${args.weight !== undefined ? ` @ ${args.weight} ${args.unit ?? "lb"}` : ""}${args.rpe !== undefined ? ` · RPE ${args.rpe}` : ""}`,
        args,
        open_target: { space: "training", date: args.day, label: "Open Training" },
      };
    }
    case "add_library_item": {
      const args = WriteSchemas.add_library_item.parse(raw);
      return {
        ...base,
        space: "library",
        title: `Add ${args.type}: “${args.title}”`,
        detail: [args.author ?? "", args.status ?? "private shelf"].filter(Boolean).join(" · "),
        args,
        open_target: { space: args.type === "book" ? "books" : "watching", label: args.type === "book" ? "Open Books" : "Open Watching" },
      };
    }
    case "update_library_item": {
      const args = WriteSchemas.update_library_item.parse(raw);
      const item = await env.DB.prepare("SELECT id, type, title FROM shelf_items WHERE id = ?").bind(args.id).first<{ id: number; type: string; title: string | null }>();
      if (!item) throw new Error(`Shelf item #${args.id} not found.`);
      const changes = [
        args.status ? `status → ${args.status}` : "",
        args.progress_current !== undefined ? `progress → ${args.progress_current}${args.progress_total ? `/${args.progress_total}` : ""} ${args.progress_unit ?? ""}`.trim() : "",
        args.rating !== undefined ? `rating → ${args.rating ?? "cleared"}` : "",
        args.note !== undefined ? "update note" : "",
      ].filter(Boolean);
      if (!changes.length) throw new Error("Provide status, progress, rating, or note.");
      return {
        ...base,
        space: "library",
        title: `Update “${item.title ?? `#${item.id}`}”`,
        detail: changes.join(" · "),
        args,
        open_target: { space: item.type === "book" ? "books" : "watching", item_id: String(item.id), label: `Open “${(item.title ?? "item").slice(0, 40)}”` },
      };
    }
    case "save_or_rename_place": {
      const args = WriteSchemas.save_or_rename_place.parse(raw);
      if (args.saved_place_id) {
        const existing = await env.DB.prepare("SELECT id, name FROM saved_places WHERE id = ?").bind(args.saved_place_id).first<{ id: number; name: string }>();
        if (!existing) throw new Error(`Saved place #${args.saved_place_id} not found.`);
        return {
          ...base,
          space: "places",
          title: `Update place “${existing.name}” → “${args.name}”`,
          detail: [args.kind ? `kind: ${args.kind}` : "", args.privacy ? `privacy: ${args.privacy}` : ""].filter(Boolean).join(" · ") || "Rename saved place",
          args,
          open_target: { space: "places", item_id: String(existing.id), label: "Open Places" },
        };
      }
      if (args.latitude === undefined || args.longitude === undefined) {
        throw new Error("Creating a new saved place requires latitude and longitude.");
      }
      return {
        ...base,
        space: "places",
        title: `Save place “${args.name}”`,
        detail: `${args.kind ?? "other"} · ${args.privacy ?? "normal"}`,
        args,
        open_target: { space: "places", label: "Open Places" },
      };
    }
    case "log_cooked_recipe": {
      const args = WriteSchemas.log_cooked_recipe.parse(raw);
      const recipe = await env.DB.prepare("SELECT id, title FROM recipes WHERE id = ? AND deleted_at IS NULL").bind(args.recipe_id).first<{ id: string; title: string }>();
      if (!recipe) throw new Error(`Recipe ${args.recipe_id} not found.`);
      return {
        ...base,
        space: "cookbook",
        title: `Log cooked: “${recipe.title}”`,
        detail: [args.cooked_on ?? "today", args.rating ? `${args.rating}/5` : ""].filter(Boolean).join(" · "),
        args,
        open_target: { space: "cookbook", item_id: recipe.id, label: `Open “${recipe.title.slice(0, 40)}”` },
      };
    }
    case "record_practice": {
      const args = WriteSchemas.record_practice.parse(raw);
      if (!args.mark && !args.goals) throw new Error("Provide a practice mark or goals update.");
      const desc = [
        args.mark ? `mark ${args.mark} on ${args.day ?? dayInZone(scope.tz)(Date.now())}` : "",
        args.goals ? "update Practice goals" : "",
      ].filter(Boolean).join(" · ");
      return {
        ...base,
        space: "practice",
        title: `Record Practice`,
        detail: desc,
        args,
        open_target: { space: "practice", label: "Open Practice" },
      };
    }
    default:
      throw new Error(`Unsupported write tool: ${name}`);
  }
}

// ---- Plan Persistence, Execute, Undo, Cancel ----

function presentPlanRow(row: Record<string, unknown>): AgentActionPlan {
  const steps = JSON.parse(String(row.steps_json ?? "[]")) as AgentActionStep[];
  return {
    id: String(row.id),
    prompt: String(row.prompt),
    model: String(row.model),
    status: String(row.status) as AgentPlanStatus,
    steps,
    created_at: String(row.created_at),
    executed_at: row.executed_at ? String(row.executed_at) : null,
    undone_at: row.undone_at ? String(row.undone_at) : null,
  };
}

function publicPlan(plan: AgentActionPlan): AgentActionPlan {
  return {
    ...plan,
    steps: plan.steps.map(({ undo_payload: _hidden, ...rest }) => rest),
  };
}

export async function saveActionPlan(
  env: Env,
  input: { prompt: string; model: string; steps: AgentActionStep[] },
  now = new Date(),
): Promise<AgentActionPlan> {
  const id = ulid(now.getTime());
  const created_at = now.toISOString();
  await env.DB.prepare(
    `INSERT INTO agent_action_plans (id, prompt, model, status, steps_json, created_at)
     VALUES (?, ?, ?, 'proposed', ?, ?)`,
  ).bind(id, input.prompt.slice(0, 1000), input.model, JSON.stringify(input.steps), created_at).run();
  return publicPlan({
    id,
    prompt: input.prompt.slice(0, 1000),
    model: input.model,
    status: "proposed",
    steps: input.steps,
    created_at,
    executed_at: null,
    undone_at: null,
  });
}

export async function listActionPlans(env: Env, limit = 20): Promise<AgentActionPlan[]> {
  const { results } = await env.DB.prepare(
    "SELECT * FROM agent_action_plans ORDER BY created_at DESC LIMIT ?",
  ).bind(Math.min(Math.max(limit, 1), 50)).all<Record<string, unknown>>();
  return (results ?? []).map((row) => publicPlan(presentPlanRow(row)));
}

export async function getActionPlan(env: Env, id: string): Promise<AgentActionPlan | null> {
  const row = await env.DB.prepare("SELECT * FROM agent_action_plans WHERE id = ?").bind(id).first<Record<string, unknown>>();
  return row ? publicPlan(presentPlanRow(row)) : null;
}

async function loadPlanRow(env: Env, id: string): Promise<AgentActionPlan> {
  const row = await env.DB.prepare("SELECT * FROM agent_action_plans WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!row) throw new DocumentError("Action plan not found", 404);
  return presentPlanRow(row);
}

export async function executeActionPlan(
  env: Env,
  planId: string,
  stepIds?: string[],
  now = new Date(),
): Promise<{ plan: AgentActionPlan; affected_spaces: string[]; can_undo: boolean; open_target: AgentOpenTarget | null }> {
  const plan = await loadPlanRow(env, planId);
  if (plan.status !== "proposed") {
    throw new DocumentError(`Action plan is already ${plan.status}`, 409);
  }
  const selected = stepIds && stepIds.length > 0 ? new Set(stepIds) : null;
  const affected = new Set<string>();
  let doneCount = 0;
  let failedCount = 0;
  let firstTarget: AgentOpenTarget | null = null;

  for (const step of plan.steps) {
    if (selected && !selected.has(step.id)) {
      step.status = "skipped";
      continue;
    }
    try {
      const outcome = await executeOneStep(env, step, now);
      step.status = "done";
      step.result_id = outcome.result_id;
      step.undo_payload = outcome.undo_payload;
      if (outcome.open_target) {
        step.open_target = outcome.open_target;
        if (!firstTarget) firstTarget = outcome.open_target;
      }
      affected.add(step.space);
      doneCount += 1;
    } catch (err) {
      step.status = "failed";
      step.error = err instanceof Error ? err.message : "Failed to execute action";
      failedCount += 1;
    }
  }

  const nextStatus: AgentPlanStatus =
    doneCount > 0 && failedCount === 0 && !plan.steps.some((s) => s.status === "skipped")
      ? "executed"
      : doneCount > 0
        ? "partial"
        : failedCount > 0
          ? "partial"
          : "cancelled";
  const executed_at = now.toISOString();
  await env.DB.prepare(
    "UPDATE agent_action_plans SET status = ?, steps_json = ?, executed_at = ? WHERE id = ?",
  ).bind(nextStatus, JSON.stringify(plan.steps), executed_at, plan.id).run();

  plan.status = nextStatus;
  plan.executed_at = executed_at;
  return {
    plan: publicPlan(plan),
    affected_spaces: [...affected],
    can_undo: plan.steps.some((s) => s.status === "done" && s.undo_payload),
    open_target: firstTarget,
  };
}

export async function undoActionPlan(
  env: Env,
  planId: string,
  now = new Date(),
): Promise<{ plan: AgentActionPlan; affected_spaces: string[] }> {
  const plan = await loadPlanRow(env, planId);
  if (plan.status !== "executed" && plan.status !== "partial") {
    throw new DocumentError(`Cannot undo plan in status ${plan.status}`, 409);
  }
  const affected = new Set<string>();
  for (const step of [...plan.steps].reverse()) {
    if (step.status !== "done" || !step.undo_payload) continue;
    await undoOneStep(env, step, now);
    step.status = "undone";
    affected.add(step.space);
  }
  const undone_at = now.toISOString();
  await env.DB.prepare(
    "UPDATE agent_action_plans SET status = 'undone', steps_json = ?, undone_at = ? WHERE id = ?",
  ).bind(JSON.stringify(plan.steps), undone_at, plan.id).run();
  plan.status = "undone";
  plan.undone_at = undone_at;
  return { plan: publicPlan(plan), affected_spaces: [...affected] };
}

export async function cancelActionPlan(env: Env, planId: string): Promise<{ plan: AgentActionPlan }> {
  const plan = await loadPlanRow(env, planId);
  if (plan.status !== "proposed") {
    throw new DocumentError(`Cannot cancel plan in status ${plan.status}`, 409);
  }
  for (const step of plan.steps) step.status = "skipped";
  await env.DB.prepare(
    "UPDATE agent_action_plans SET status = 'cancelled', steps_json = ? WHERE id = ?",
  ).bind(JSON.stringify(plan.steps), plan.id).run();
  plan.status = "cancelled";
  return { plan: publicPlan(plan) };
}

async function executeOneStep(
  env: Env,
  step: AgentActionStep,
  now: Date,
): Promise<{ result_id?: string; undo_payload: Record<string, unknown>; open_target?: AgentOpenTarget }> {
  const raw = step.args;
  switch (step.tool) {
    case "create_note": {
      const args = WriteSchemas.create_note.parse(raw);
      const { row } = await insertDocument(
        env,
        { kind: "note", title: args.title, body: args.body, folder: args.folder ?? "", visibility: "private" },
        now,
        null,
      );
      return {
        result_id: row.id,
        undo_payload: { kind: "delete_document", id: row.id },
        open_target: { space: "writing", item_id: row.id, label: `Open “${row.title}”` },
      };
    }
    case "create_draft": {
      const args = WriteSchemas.create_draft.parse(raw);
      let body = args.body;
      const readingSources: { link: string; passage: string }[] = [];
      if (args.source_highlight_ids?.length) {
        const quotes: string[] = [];
        for (const hid of args.source_highlight_ids) {
          const hl = await getHighlight(env, hid).catch(() => null);
          if (!hl) continue;
          quotes.push(`> ${hl.text}\n> — *${hl.title ?? "Saved reading"}*`);
          readingSources.push({ link: hl.document_id, passage: hl.id });
        }
        if (quotes.length) body = `${body.trim()}\n\n## Sources\n\n${quotes.join("\n\n")}\n`;
      }
      const { row } = await insertDocument(
        env,
        {
          kind: "writing",
          title: args.title,
          body,
          folder: "Writing/Drafts",
          visibility: "private",
          frontmatter: readingSources.length ? { readingSources } : undefined,
        },
        now,
        null,
      );
      return {
        result_id: row.id,
        undo_payload: { kind: "delete_document", id: row.id },
        open_target: { space: "writing", item_id: row.id, label: `Open “${row.title}”` },
      };
    }
    case "append_to_document": {
      const args = WriteSchemas.append_to_document.parse(raw);
      const current = await getDocument(env, args.id);
      if (current.kind === "journal" || current.visibility === "locked") {
        throw new Error("Refusing to edit locked or journal document.");
      }
      const section = args.heading ? `\n\n## ${args.heading}\n\n${args.text}` : `\n\n${args.text}`;
      const saved = await saveDocument(
        env,
        current.id,
        { version: current.version, title: current.title, folder: current.folder, body: current.body.trimEnd() + section },
        now,
      );
      return {
        result_id: saved.id,
        undo_payload: { kind: "restore_document", id: saved.id, title: current.title, folder: current.folder, body: current.body },
        open_target: { space: "writing", item_id: saved.id, label: `Open “${saved.title}”` },
      };
    }
    case "update_document": {
      const args = WriteSchemas.update_document.parse(raw);
      const current = await getDocument(env, args.id);
      if (current.kind === "journal" || current.visibility === "locked") {
        throw new Error("Refusing to edit locked or journal document.");
      }
      const saved = await saveDocument(
        env,
        current.id,
        {
          version: current.version,
          title: args.title ?? current.title,
          folder: args.folder ?? current.folder,
          body: args.body ?? current.body,
        },
        now,
      );
      return {
        result_id: saved.id,
        undo_payload: { kind: "restore_document", id: saved.id, title: current.title, folder: current.folder, body: current.body },
        open_target: { space: "writing", item_id: saved.id, label: `Open “${saved.title}”` },
      };
    }
    case "save_link": {
      const args = WriteSchemas.save_link.parse(raw);
      const saved = await saveLink(env, args.url, now);
      if (args.tags?.length) await updateLink(env, saved.id, { tags: args.tags }, now);
      if (args.note !== undefined) await setLinkNote(env, saved.id, args.note, now);
      return {
        result_id: saved.id,
        undo_payload: { kind: "delete_document", id: saved.id },
        open_target: { space: "inbox", item_id: saved.id, label: `Open “${saved.title.slice(0, 40)}”` },
      };
    }
    case "update_link": {
      const args = WriteSchemas.update_link.parse(raw);
      const current = await getLink(env, args.id);
      const fm = current.frontmatter_json ? safeParseJSON(current.frontmatter_json) : {};
      const undo_payload = {
        kind: "restore_link",
        id: current.id,
        read_at: current.read_at,
        title: current.title,
        frontmatter_json: current.frontmatter_json,
        note: current.note,
        had_note_row: current.note_updated_at !== null || current.note !== null,
      };
      if (typeof args.read === "boolean") await markRead(env, current.id, args.read, now);
      if (args.starred !== undefined || args.tags !== undefined || args.title !== undefined) {
        await updateLink(env, current.id, { starred: args.starred, tags: args.tags, title: args.title }, now);
      }
      if (args.note !== undefined) await setLinkNote(env, current.id, args.note, now);
      void fm;
      return {
        result_id: current.id,
        undo_payload,
        open_target: { space: "inbox", item_id: current.id, label: `Open “${(args.title ?? current.title).slice(0, 40)}”` },
      };
    }
    case "update_highlight": {
      const args = WriteSchemas.update_highlight.parse(raw);
      const current = await getHighlight(env, args.id);
      const patch: Record<string, unknown> = {};
      if ("stance" in args && args.stance !== undefined) patch.stance = args.stance;
      if ("note" in args && args.note !== undefined) patch.note = args.note;
      // Never pass `published` here.
      await updateHighlight(env, current.id, patch, now);
      return {
        result_id: current.id,
        undo_payload: {
          kind: "restore_highlight",
          id: current.id,
          stance: current.stance ?? null,
          note: current.note ?? null,
        },
      };
    }
    case "create_journal_entry": {
      const args = WriteSchemas.create_journal_entry.parse(raw);
      const happened = args.happened_at && Number.isFinite(Date.parse(args.happened_at))
        ? new Date(Date.parse(args.happened_at)).toISOString()
        : now.toISOString();
      const mood = args.mood ?? null;
      const state_of_mind = mood
        ? { valence: MOOD_VALENCE[mood], labels: [], associations: [], kind: "momentary" as const }
        : null;
      const { row } = await insertDocument(
        env,
        {
          kind: "journal",
          title: happened.slice(0, 16).replace("T", " "),
          body: args.body,
          folder: "Journal",
          frontmatter: {
            happened_at: happened,
            place: args.place_name ? { name: args.place_name } : null,
            mood,
            state_of_mind,
            attachments: [],
            source: "native",
            external_id: null,
            prompt: args.prompt ?? null,
          },
        },
        now,
        null,
      );
      return {
        result_id: row.id,
        undo_payload: { kind: "delete_document", id: row.id },
        open_target: { space: "journal", item_id: row.id, label: "Open Journal" },
      };
    }
    case "add_routine_exercise": {
      const args = WriteSchemas.add_routine_exercise.parse(raw);
      const { results } = await env.DB.prepare("SELECT id, name, exercises_json FROM training_routines WHERE archived = 0").all<{ id: string; name: string; exercises_json: string }>();
      const routine = matchRoutine(results ?? [], args.routine_id, args.routine_name);
      if (!routine) throw new Error("Training routine not found.");
      const prevJson = routine.exercises_json;
      const existing = JSON.parse(prevJson || "[]") as Record<string, unknown>[];
      const next = cleanExercises([
        ...existing,
        {
          name: args.exercise,
          sets: args.sets,
          reps: args.reps,
          reps_max: args.reps_max ?? null,
          weight: args.weight ?? null,
          unit: args.unit ?? "lb",
          rest: args.rest ?? 90,
        },
      ]);
      await env.DB.prepare("UPDATE training_routines SET exercises_json = ?, updated_at = ? WHERE id = ?")
        .bind(JSON.stringify(next), now.toISOString(), routine.id).run();
      return {
        result_id: routine.id,
        undo_payload: { kind: "restore_routine_exercises", id: routine.id, exercises_json: prevJson },
        open_target: { space: "training", label: "Open Training" },
      };
    }
    case "pick_today_workout": {
      const args = WriteSchemas.pick_today_workout.parse(raw);
      const prev = await env.DB.prepare("SELECT routine_id FROM training_picks WHERE day = ?").bind(args.day).first<{ routine_id: string }>();
      if (args.routine_id) {
        await env.DB.prepare(
          "INSERT INTO training_picks (day, routine_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET routine_id = excluded.routine_id, updated_at = excluded.updated_at",
        ).bind(args.day, args.routine_id, now.toISOString()).run();
      } else {
        await env.DB.prepare("DELETE FROM training_picks WHERE day = ?").bind(args.day).run();
      }
      return {
        result_id: args.day,
        undo_payload: { kind: "restore_training_pick", day: args.day, previous_routine_id: prev?.routine_id ?? null },
        open_target: { space: "training", date: args.day, label: "Open Training" },
      };
    }
    case "log_workout_set": {
      const args = WriteSchemas.log_workout_set.parse(raw);
      const prev = await env.DB.prepare(
        "SELECT routine_id, reps, weight, unit, rpe, done_at FROM training_sets WHERE day = ? AND exercise = ? AND set_number = ?",
      ).bind(args.day, args.exercise, args.set_number).first<Record<string, unknown>>();
      await env.DB.prepare(
        `INSERT INTO training_sets (routine_id, day, exercise, set_number, reps, weight, unit, rpe, done_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(day, exercise, set_number) DO UPDATE SET
           routine_id = COALESCE(excluded.routine_id, training_sets.routine_id),
           reps = excluded.reps, weight = excluded.weight, unit = excluded.unit, rpe = excluded.rpe, done_at = excluded.done_at`,
      ).bind(args.routine_id ?? null, args.day, args.exercise, args.set_number, args.reps, args.weight ?? null, args.unit ?? "lb", args.rpe ?? null, now.toISOString()).run();
      return {
        result_id: `${args.day}:${args.exercise}:${args.set_number}`,
        undo_payload: { kind: "restore_training_set", day: args.day, exercise: args.exercise, set_number: args.set_number, previous: prev ?? null },
        open_target: { space: "training", date: args.day, label: "Open Training" },
      };
    }
    case "add_library_item": {
      const args = WriteSchemas.add_library_item.parse(raw);
      const stamp = now.toISOString();
      const inserted = await env.DB.prepare(
        `INSERT INTO shelf_items (type, title, author, status, rating, note, published, date_added, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
      ).bind(args.type, args.title, args.author ?? null, args.status ?? (args.type === "book" ? "want_to_read" : "plan_to_watch"), args.rating ?? null, args.note ?? null, stamp, stamp, stamp).run();
      const newId = Number(inserted.meta?.last_row_id);
      return {
        result_id: String(newId),
        undo_payload: { kind: "delete_shelf_item", id: newId },
        open_target: { space: args.type === "book" ? "books" : "watching", item_id: String(newId), label: `Open “${args.title.slice(0, 40)}”` },
      };
    }
    case "update_library_item": {
      const args = WriteSchemas.update_library_item.parse(raw);
      const prev = await env.DB.prepare(
        "SELECT id, type, title, status, progress_current, progress_total, progress_unit, rating, note FROM shelf_items WHERE id = ?",
      ).bind(args.id).first<Record<string, unknown>>();
      if (!prev) throw new Error(`Shelf item #${args.id} not found.`);
      const sets: string[] = ["updated_at = ?"];
      const vals: unknown[] = [now.toISOString()];
      for (const col of ["status", "progress_current", "progress_total", "progress_unit", "rating", "note"] as const) {
        if (col in args && args[col] !== undefined) {
          sets.push(`${col} = ?`);
          vals.push(args[col]);
        }
      }
      await env.DB.prepare(`UPDATE shelf_items SET ${sets.join(", ")} WHERE id = ?`).bind(...vals, args.id).run();
      return {
        result_id: String(args.id),
        undo_payload: { kind: "restore_shelf_item", previous: prev },
        open_target: { space: prev.type === "book" ? "books" : "watching", item_id: String(args.id), label: `Open “${String(prev.title ?? "item").slice(0, 40)}”` },
      };
    }
    case "save_or_rename_place": {
      const args = WriteSchemas.save_or_rename_place.parse(raw);
      if (args.saved_place_id) {
        const prev = await env.DB.prepare(
          "SELECT id, name, kind, privacy, latitude, longitude, radius_m, note FROM saved_places WHERE id = ?",
        ).bind(args.saved_place_id).first<Record<string, unknown>>();
        if (!prev) throw new Error(`Saved place #${args.saved_place_id} not found.`);
        const patch: Record<string, unknown> = { name: args.name };
        if (args.kind !== undefined) patch.kind = args.kind;
        if (args.privacy !== undefined) patch.privacy = args.privacy;
        if (args.radius_m !== undefined) patch.radius_m = args.radius_m;
        if (args.note !== undefined) patch.note = args.note;
        await updateSaved(env, args.saved_place_id, patch, now);
        return {
          result_id: String(args.saved_place_id),
          undo_payload: { kind: "restore_saved_place", previous: prev },
          open_target: { space: "places", item_id: String(args.saved_place_id), label: "Open Places" },
        };
      }
      const created = (await addSaved(
        env,
        {
          name: args.name,
          kind: args.kind ?? "other",
          privacy: args.privacy ?? "normal",
          latitude: args.latitude,
          longitude: args.longitude,
          radius_m: args.radius_m ?? 75,
          note: args.note ?? null,
        },
        now,
      )) as Record<string, unknown> | null;
      const newId = Number(created?.id);
      return {
        result_id: String(newId),
        undo_payload: { kind: "delete_saved_place", id: newId },
        open_target: { space: "places", item_id: String(newId), label: "Open Places" },
      };
    }
    case "log_cooked_recipe": {
      const args = WriteSchemas.log_cooked_recipe.parse(raw);
      const day = args.cooked_on ?? now.toISOString().slice(0, 10);
      const inserted = await env.DB.prepare(
        "INSERT INTO recipe_log (recipe_id, cooked_on, rating, note, servings, created_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).bind(args.recipe_id, day, args.rating ?? null, args.note ?? null, args.servings ?? null, now.toISOString()).run();
      const logId = Number(inserted.meta?.last_row_id);
      return {
        result_id: String(logId),
        undo_payload: { kind: "delete_recipe_log", id: logId },
        open_target: { space: "cookbook", item_id: args.recipe_id, label: "Open Cookbook" },
      };
    }
    case "record_practice": {
      const args = WriteSchemas.record_practice.parse(raw);
      const undo: Record<string, unknown> = { kind: "restore_practice" };
      if (args.mark) {
        const day = args.day ?? now.toISOString().slice(0, 10);
        const existed = await env.DB.prepare("SELECT 1 AS ok FROM practice_marks WHERE day = ? AND kind = ?").bind(day, args.mark).first();
        await recordPractice(env, { day, kind: args.mark });
        if (!existed) undo.delete_mark = { day, kind: args.mark };
      }
      if (args.goals) {
        const prevGoals = await env.DB.prepare("SELECT minutes, reading, writing, speaking, reflection, publishing FROM practice_goals WHERE id = 1").first();
        await setPracticeGoals(env, args.goals);
        undo.previous_goals = prevGoals ?? null;
      }
      return {
        result_id: args.day ?? "goals",
        undo_payload: undo,
        open_target: { space: "practice", label: "Open Practice" },
      };
    }
    default:
      throw new Error(`Unsupported action execution: ${step.tool}`);
  }
}

async function undoOneStep(env: Env, step: AgentActionStep, now: Date): Promise<void> {
  const u = step.undo_payload;
  if (!u) return;
  switch (u.kind) {
    case "delete_document":
      await deleteDocument(env, String(u.id), now).catch(() => undefined);
      return;
    case "restore_document": {
      const current = await getDocument(env, String(u.id));
      await saveDocument(
        env,
        current.id,
        { version: current.version, title: String(u.title), folder: String(u.folder), body: String(u.body) },
        now,
      );
      return;
    }
    case "restore_link": {
      await env.DB.batch([
        env.DB.prepare("UPDATE links SET read_at = ? WHERE document_id = ?").bind(u.read_at ?? null, String(u.id)),
        env.DB.prepare("UPDATE documents SET title = ?, frontmatter_json = ?, updated_at = ?, version = version + 1 WHERE id = ?")
          .bind(String(u.title), u.frontmatter_json ?? null, now.toISOString(), String(u.id)),
      ]);
      if (u.had_note_row) {
        await setLinkNote(env, String(u.id), (u.note as string | null) ?? null, now);
      } else {
        await env.DB.prepare("DELETE FROM link_reading WHERE document_id = ? AND progress = 0 AND opened_at IS NULL").bind(String(u.id)).run();
      }
      return;
    }
    case "restore_highlight":
      await updateHighlight(env, String(u.id), { stance: u.stance ?? null, note: u.note ?? null }, now);
      return;
    case "restore_routine_exercises":
      await env.DB.prepare("UPDATE training_routines SET exercises_json = ?, updated_at = ? WHERE id = ?")
        .bind(String(u.exercises_json), now.toISOString(), String(u.id)).run();
      return;
    case "restore_training_pick":
      if (u.previous_routine_id) {
        await env.DB.prepare(
          "INSERT INTO training_picks (day, routine_id, updated_at) VALUES (?, ?, ?) ON CONFLICT(day) DO UPDATE SET routine_id = excluded.routine_id, updated_at = excluded.updated_at",
        ).bind(String(u.day), String(u.previous_routine_id), now.toISOString()).run();
      } else {
        await env.DB.prepare("DELETE FROM training_picks WHERE day = ?").bind(String(u.day)).run();
      }
      return;
    case "restore_training_set": {
      const prev = u.previous as Record<string, unknown> | null;
      if (!prev) {
        await env.DB.prepare("DELETE FROM training_sets WHERE day = ? AND exercise = ? AND set_number = ?")
          .bind(String(u.day), String(u.exercise), Number(u.set_number)).run();
      } else {
        await env.DB.prepare(
          `INSERT INTO training_sets (routine_id, day, exercise, set_number, reps, weight, unit, rpe, done_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day, exercise, set_number) DO UPDATE SET
             routine_id = excluded.routine_id, reps = excluded.reps, weight = excluded.weight, unit = excluded.unit, rpe = excluded.rpe, done_at = excluded.done_at`,
        ).bind(prev.routine_id ?? null, String(u.day), String(u.exercise), Number(u.set_number), prev.reps ?? null, prev.weight ?? null, prev.unit ?? "lb", prev.rpe ?? null, prev.done_at ?? now.toISOString()).run();
      }
      return;
    }
    case "delete_shelf_item":
      await env.DB.prepare("DELETE FROM shelf_items WHERE id = ?").bind(Number(u.id)).run();
      return;
    case "restore_shelf_item": {
      const p = u.previous as Record<string, unknown>;
      await env.DB.prepare(
        `UPDATE shelf_items SET status = ?, progress_current = ?, progress_total = ?, progress_unit = ?, rating = ?, note = ?, updated_at = ?
         WHERE id = ?`,
      ).bind(p.status ?? null, p.progress_current ?? null, p.progress_total ?? null, p.progress_unit ?? null, p.rating ?? null, p.note ?? null, now.toISOString(), Number(p.id)).run();
      return;
    }
    case "restore_saved_place": {
      const p = u.previous as Record<string, unknown>;
      await updateSaved(env, Number(p.id), { name: p.name, kind: p.kind, privacy: p.privacy, radius_m: p.radius_m, note: p.note }, now);
      return;
    }
    case "delete_saved_place":
      await deleteSaved(env, Number(u.id));
      return;
    case "delete_recipe_log":
      await env.DB.prepare("DELETE FROM recipe_log WHERE id = ?").bind(Number(u.id)).run();
      return;
    case "restore_practice": {
      const del = u.delete_mark as { day: string; kind: string } | undefined;
      if (del) {
        await env.DB.prepare("DELETE FROM practice_marks WHERE day = ? AND kind = ?").bind(del.day, del.kind).run();
      }
      if ("previous_goals" in u) {
        const g = u.previous_goals as Record<string, number> | null;
        if (g) {
          await env.DB.prepare(
            "INSERT INTO practice_goals (id, minutes, reading, writing, speaking, reflection, publishing) VALUES (1, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET minutes=excluded.minutes, reading=excluded.reading, writing=excluded.writing, speaking=excluded.speaking, reflection=excluded.reflection, publishing=excluded.publishing",
          ).bind(g.minutes, g.reading, g.writing, g.speaking, g.reflection, g.publishing).run();
        } else {
          await env.DB.prepare("DELETE FROM practice_goals WHERE id = 1").run();
        }
      }
      return;
    }
  }
}
