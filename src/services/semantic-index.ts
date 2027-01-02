import type { Env } from "../types/env";
import { clef, pack, qwen, unpack } from "./discover/features";
import { briefModel } from "./brief-language";

export const EMBED_MODEL_VERSION = "qwen3-0.6b";
const DEFAULT_SYNC_LIMIT = 20;
const MAX_SYNC_LIMIT = 40;
const MAX_CLASSIFY_PER_SYNC = 6;

export type SemanticKind = "note" | "writing" | "journal" | "link" | "highlight" | "bookmark" | "book";

export type ItemTraits = {
  example: number;
  mechanism: number;
  counterpoint: number;
  reflection: number;
};

const traitQuestions: Record<keyof ItemTraits, string> = {
  example: "Does this text include a concrete example, scene, or observation?",
  mechanism: "Does this text explain how or why something works?",
  counterpoint: "Does this text weigh a tradeoff, tension, or counterargument?",
  reflection: "Does this text express personal reflection, belief, or a question to revisit?",
};

const probability = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= 1;

export function cosine(a: Float32Array, b: Float32Array): number {
  const len = Math.min(a.length, b.length);
  let sum = 0;
  for (let i = 0; i < len; i++) sum += a[i] * b[i];
  return sum;
}

function sanitizeForEmbedding(text: string, maxChars = 3600): string {
  const stripped = text.replace(/https?:\/\/[^\s)]+/g, " ").replace(/\s+/g, " ").trim();
  const sample =
    stripped.length <= maxChars
      ? stripped
      : [
          stripped.slice(0, Math.floor(maxChars * 0.5)),
          stripped.slice(Math.floor(stripped.length / 2) - 400, Math.floor(stripped.length / 2) + 400),
          stripped.slice(-Math.floor(maxChars * 0.22)),
        ].join(" … ");
  return new TextDecoder().decode(new TextEncoder().encode(sample).slice(0, 4400));
}

async function contentHash(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${EMBED_MODEL_VERSION}:${hex.slice(0, 32)}`;
}

export async function embedText(ai: NonNullable<Env["AI"]>, text: string): Promise<string | null> {
  const state = sanitizeForEmbedding(text);
  if (!state) return null;
  try {
    const result = await ai.run(qwen, { text: [state] });
    const vector = (result as { data?: number[][] })?.data?.[0];
    if (!Array.isArray(vector) || vector.length !== 1024) return null;
    return pack(vector);
  } catch {
    return null;
  }
}

export async function classifyTraits(ai: NonNullable<Env["AI"]>, text: string): Promise<ItemTraits | null> {
  const state = sanitizeForEmbedding(text, 2800);
  if (!state) return null;
  try {
    const result = await ai.run(clef, {
      model: "clef-flash",
      state,
      questions: Object.fromEntries(
        Object.entries(traitQuestions).map(([key, instructions]) => [key, { type: "noul", instructions }]),
      ),
    });
    const answers = (result as { answers?: Record<string, { noul?: unknown }> })?.answers;
    const example = answers?.example?.noul;
    const mechanism = answers?.mechanism?.noul;
    const counterpoint = answers?.counterpoint?.noul;
    const reflection = answers?.reflection?.noul;
    if (![example, mechanism, counterpoint, reflection].every(probability)) return null;
    return {
      example: example as number,
      mechanism: mechanism as number,
      counterpoint: counterpoint as number,
      reflection: reflection as number,
    };
  } catch {
    return null;
  }
}

type Candidate = {
  itemKey: string;
  kind: SemanticKind;
  sourceId: string;
  documentId: string | null;
  title: string;
  text: string;
  classify: boolean;
};

async function collectCandidates(db: D1Database): Promise<Candidate[]> {
  const hasStance = async () => {
    try {
      await db.prepare("SELECT stance FROM highlights LIMIT 0").run();
      return true;
    } catch {
      return false;
    }
  };
  const stanceSelect = (await hasStance()) ? ", h.stance" : "";
  const [docs, marks, links, books] = await db.batch<Record<string, unknown>>([
    db.prepare(
      `SELECT id, kind, title, substr(body, 1, 3200) AS body
       FROM documents
       WHERE kind IN ('note', 'writing', 'quote', 'journal')
         AND deleted_at IS NULL
         AND (source IS NULL OR source NOT GLOB 'trail:*')
         AND (kind = 'journal' OR visibility != 'locked')
         AND length(trim(coalesce(title, '') || ' ' || coalesce(body, ''))) > 0
       ORDER BY updated_at DESC, id DESC`,
    ),
    db.prepare(
      `SELECT h.id, h.document_id, coalesce(h.kind, 'highlight') AS mark_kind,
              coalesce(d.title, b.title, '') AS source_title, h.text, h.note${stanceSelect}
       FROM highlights h
       LEFT JOIN documents d ON h.document_id = d.id AND d.deleted_at IS NULL
         AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
       LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
       WHERE h.deleted_at IS NULL
         AND (d.id IS NOT NULL OR b.id IS NOT NULL)
         AND length(trim(coalesce(h.text, '') || coalesce(h.note, ''))) > 0
       ORDER BY h.updated_at DESC, h.id DESC`,
    ),
    db.prepare(
      `SELECT d.id, d.title, l.site, coalesce(l.excerpt, '') AS excerpt, substr(d.body, 1, 2400) AS body
       FROM links l JOIN documents d ON d.id = l.document_id
       WHERE d.kind = 'link' AND d.deleted_at IS NULL
         AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
       ORDER BY d.updated_at DESC, d.id DESC`,
    ),
    db.prepare(
      `SELECT id, title, author
       FROM books
       WHERE deleted_at IS NULL AND length(trim(coalesce(title, ''))) > 0
       ORDER BY updated_at DESC, id DESC`,
    ),
  ]);

  const candidates: Candidate[] = [];
  for (const row of docs.results ?? []) {
    const id = String(row.id);
    const kind = String(row.kind) as SemanticKind;
    const title = String(row.title ?? "").trim();
    const body = String(row.body ?? "").trim();
    candidates.push({
      itemKey: `doc:${id}`,
      kind,
      sourceId: id,
      documentId: id,
      title,
      text: [title, body].filter(Boolean).join("\n"),
      classify: kind === "writing",
    });
  }
  for (const row of marks.results ?? []) {
    const id = String(row.id);
    const documentId = String(row.document_id);
    const rawKind = String(row.mark_kind ?? "highlight");
    const kind: SemanticKind = rawKind === "bookmark" ? "bookmark" : "highlight";
    const sourceTitle = String(row.source_title ?? "").trim();
    const text = String(row.text ?? "").trim();
    const note = typeof row.note === "string" ? row.note.trim() : "";
    const stance = typeof row.stance === "string" ? row.stance.trim() : "";
    const stanceTag = stance === "disagree" ? "[Disagree] " : stance === "question" ? "[Question] " : "";
    candidates.push({
      itemKey: `hl:${id}`,
      kind,
      sourceId: id,
      documentId,
      title: sourceTitle,
      text: [sourceTitle, `${stanceTag}${text}`, note ? `Note: ${note}` : ""].filter(Boolean).join("\n"),
      classify: kind === "highlight" && text.length >= 60,
    });
  }
  for (const row of links.results ?? []) {
    const id = String(row.id);
    const title = String(row.title ?? "").trim();
    const site = typeof row.site === "string" && row.site.trim() ? ` (${row.site.trim()})` : "";
    const excerpt = String(row.excerpt ?? "").trim();
    const body = String(row.body ?? "").trim();
    candidates.push({
      itemKey: `link:${id}`,
      kind: "link",
      sourceId: id,
      documentId: id,
      title,
      text: [`${title}${site}`.trim(), excerpt, body].filter(Boolean).join("\n"),
      classify: true,
    });
  }
  for (const row of books.results ?? []) {
    const id = String(row.id);
    const title = String(row.title ?? "").trim();
    const author = typeof row.author === "string" && row.author.trim() ? ` by ${row.author.trim()}` : "";
    candidates.push({
      itemKey: `book:${id}`,
      kind: "book",
      sourceId: id,
      documentId: `book:${id}`,
      title,
      text: `${title}${author}`.trim(),
      classify: false,
    });
  }
  return candidates;
}

async function pruneStaleEmbeddings(db: D1Database): Promise<number> {
  const results = await db.batch([
    db.prepare(
      `DELETE FROM semantic_embeddings
       WHERE item_key LIKE 'doc:%'
         AND NOT EXISTS (
           SELECT 1 FROM documents d
           WHERE d.id = source_id
             AND d.kind IN ('note', 'writing', 'quote', 'journal')
             AND d.deleted_at IS NULL
             AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
             AND (d.kind = 'journal' OR d.visibility != 'locked')
         )`,
    ),
    db.prepare(
      `DELETE FROM semantic_embeddings
       WHERE item_key LIKE 'link:%'
         AND NOT EXISTS (
           SELECT 1 FROM links l JOIN documents d ON d.id = l.document_id
           WHERE d.id = source_id
             AND d.kind = 'link'
             AND d.deleted_at IS NULL
             AND d.visibility != 'locked'
             AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
         )`,
    ),
    db.prepare(
      `DELETE FROM semantic_embeddings
       WHERE item_key LIKE 'hl:%'
         AND NOT EXISTS (
           SELECT 1 FROM highlights h
           LEFT JOIN documents d ON h.document_id = d.id AND d.deleted_at IS NULL
             AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
           LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
           WHERE h.id = source_id
             AND h.deleted_at IS NULL
             AND (d.id IS NOT NULL OR b.id IS NOT NULL)
         )`,
    ),
    db.prepare(
      `DELETE FROM semantic_embeddings
       WHERE item_key LIKE 'book:%'
         AND NOT EXISTS (
           SELECT 1 FROM books b WHERE b.id = source_id AND b.deleted_at IS NULL
         )`,
    ),
  ]);
  return results.reduce((sum, r) => sum + Number(r.meta?.changes ?? 0), 0);
}

export async function syncSemanticIndex(
  env: Env,
  options: { limit?: number; classify?: boolean; now?: number } = {},
): Promise<{ indexed: number; classified: number; pruned: number; remaining: number }> {
  if (!env.AI) return { indexed: 0, classified: 0, pruned: 0, remaining: 0 };
  const limit = Math.max(1, Math.min(options.limit ?? DEFAULT_SYNC_LIMIT, MAX_SYNC_LIMIT));
  const shouldClassify = options.classify !== false;
  const stamp = new Date(options.now ?? Date.now()).toISOString();

  const pruned = await pruneStaleEmbeddings(env.DB);
  const candidates = await collectCandidates(env.DB);
  const existingRows = await env.DB.prepare(
    "SELECT item_key, content_hash, traits_json IS NOT NULL AS has_traits FROM semantic_embeddings",
  ).all<{ item_key: string; content_hash: string; has_traits: number }>();

  const existing = new Map(existingRows.results.map((r) => [r.item_key, r]));
  const stale: { candidate: Candidate; hash: string }[] = [];
  for (const candidate of candidates) {
    const hash = await contentHash(candidate.text);
    const prev = existing.get(candidate.itemKey);
    if (!prev || prev.content_hash !== hash) {
      stale.push({ candidate, hash });
    }
  }

  const batch = stale.slice(0, limit);
  let indexed = 0;
  let classified = 0;
  let classifyBudget = shouldClassify ? MAX_CLASSIFY_PER_SYNC : 0;
  const statements: D1PreparedStatement[] = [];

  for (let i = 0; i < batch.length; i += 4) {
    const chunk = batch.slice(i, i + 4);
    const settled = await Promise.allSettled(
      chunk.map(async ({ candidate, hash }) => {
        const vector = await embedText(env.AI!, candidate.text);
        if (!vector) return null;
        let traits: ItemTraits | null = null;
        if (candidate.classify && classifyBudget > 0) {
          classifyBudget -= 1;
          traits = await classifyTraits(env.AI!, candidate.text);
        }
        return { candidate, hash, vector, traits };
      }),
    );
    for (const entry of settled) {
      if (entry.status !== "fulfilled" || !entry.value) continue;
      const { candidate, hash, vector, traits } = entry.value;
      indexed += 1;
      if (traits) classified += 1;
      statements.push(
        env.DB.prepare(
          `INSERT INTO semantic_embeddings
             (item_key, kind, source_id, document_id, title, content_hash, vector, traits_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(item_key) DO UPDATE SET
             kind = excluded.kind,
             source_id = excluded.source_id,
             document_id = excluded.document_id,
             title = excluded.title,
             content_hash = excluded.content_hash,
             vector = excluded.vector,
             traits_json = COALESCE(excluded.traits_json, semantic_embeddings.traits_json),
             updated_at = excluded.updated_at`,
        ).bind(
          candidate.itemKey,
          candidate.kind,
          candidate.sourceId,
          candidate.documentId,
          candidate.title,
          hash,
          vector,
          traits ? JSON.stringify(traits) : null,
          stamp,
        ),
      );
    }
  }

  if (statements.length) await env.DB.batch(statements);
  return { indexed, classified, pruned, remaining: Math.max(0, stale.length - batch.length) };
}

export type SemanticSearchHits = {
  documents: { id: string; kind: string; title: string; folder: string; date: string; snippet: string; score: number }[];
  highlights: {
    id: string;
    document_id: string;
    title: string;
    highlight_kind: string;
    text: string;
    annotation: boolean;
    stance?: string | null;
    score: number;
  }[];
  links: { id: string; title: string; site: string | null; excerpt: string; score: number }[];
  books: { id: string; title: string; author: string | null; status: string; score: number }[];
};

const emptyHits = (): SemanticSearchHits => ({ documents: [], highlights: [], links: [], books: [] });

function clipSnippet(text: string, max = 180): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : flat.slice(0, max) + "…";
}

export async function semanticSearch(
  env: Env,
  query: string,
  options: { journal: boolean; limit?: number; minScore?: number },
): Promise<SemanticSearchHits> {
  if (!env.AI || !query.trim()) return emptyHits();
  const hasAny = await env.DB.prepare("SELECT 1 FROM semantic_embeddings LIMIT 1").first();
  if (!hasAny) return emptyHits();
  const packed = await embedText(env.AI, query);
  if (!packed) return emptyHits();
  let queryVec: Float32Array;
  try {
    queryVec = unpack(packed);
  } catch {
    return emptyHits();
  }

  const limit = Math.max(1, Math.min(options.limit ?? 16, 40));
  const minScore = options.minScore ?? 0.42;

  const stanceSelect = await env.DB.prepare("SELECT stance FROM highlights LIMIT 0").run()
    .then(() => ", h.stance")
    .catch(() => "");
  const [docRows, hlRows, linkRows, bookRows] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, d.kind, d.title, d.folder, d.updated_at,
              substr(d.body, 1, 240) AS body,
              CASE WHEN d.kind = 'journal' AND json_valid(d.frontmatter_json)
                   THEN json_extract(d.frontmatter_json, '$.happened_at') END AS happened_at
       FROM semantic_embeddings e
       JOIN documents d ON d.id = e.source_id
       WHERE e.item_key LIKE 'doc:%'
         AND d.deleted_at IS NULL
         AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
         AND ((d.kind != 'journal' AND d.visibility != 'locked') ${options.journal ? "OR d.kind = 'journal'" : ""})`,
    ),
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, h.document_id, coalesce(h.kind, 'highlight') AS highlight_kind,
              coalesce(d.title, b.title, '') AS title, h.text, h.note${stanceSelect}
       FROM semantic_embeddings e
       JOIN highlights h ON h.id = e.source_id
       LEFT JOIN documents d ON h.document_id = d.id AND d.deleted_at IS NULL
         AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
       LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
       WHERE e.item_key LIKE 'hl:%'
         AND h.deleted_at IS NULL
         AND (d.id IS NOT NULL OR b.id IS NOT NULL)`,
    ),
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, d.title, l.site, coalesce(l.excerpt, '') AS excerpt
       FROM semantic_embeddings e
       JOIN links l ON l.document_id = e.source_id
       JOIN documents d ON d.id = l.document_id
       WHERE e.item_key LIKE 'link:%'
         AND d.kind = 'link' AND d.deleted_at IS NULL
         AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')`,
    ),
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, b.title, b.author, b.status
       FROM semantic_embeddings e
       JOIN books b ON b.id = e.source_id
       WHERE e.item_key LIKE 'book:%' AND b.deleted_at IS NULL`,
    ),
  ]);

  type Scored<T> = T & { score: number };
  const rank = <T>(
    rows: Record<string, unknown>[] | undefined,
    build: (row: Record<string, unknown>, score: number) => T | null,
    cap: number,
  ): Scored<T>[] => {
    const out: Scored<T>[] = [];
    for (const row of rows ?? []) {
      const encoded = row.vector;
      if (typeof encoded !== "string") continue;
      let score: number;
      try {
        score = cosine(queryVec, unpack(encoded));
      } catch {
        continue;
      }
      if (score < minScore) continue;
      const item = build(row, score);
      if (item) out.push({ ...item, score: Math.round(score * 1000) / 1000 });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, cap);
  };

  return {
    documents: rank(
      docRows.results,
      (r, score) => ({
        id: String(r.id),
        kind: String(r.kind),
        title: String(r.title ?? ""),
        folder: String(r.folder ?? ""),
        date: String(r.happened_at ?? r.updated_at ?? ""),
        snippet: clipSnippet(String(r.body ?? "")),
        score,
      }),
      Math.min(limit, 8),
    ),
    highlights: rank(
      hlRows.results,
      (r, score) => {
        const text = String(r.text ?? "").trim();
        const note = typeof r.note === "string" ? r.note.trim() : "";
        const display = text || note;
        if (!display) return null;
        return {
          id: String(r.id),
          document_id: String(r.document_id),
          title: String(r.title ?? ""),
          highlight_kind: String(r.highlight_kind ?? "highlight"),
          text: clipSnippet(display),
          annotation: !text && !!note ? true : !!note,
          stance: typeof r.stance === "string" && r.stance.trim() ? r.stance.trim() : null,
          score,
        };
      },
      Math.min(limit, 8),
    ),
    links: rank(
      linkRows.results,
      (r, score) => ({
        id: String(r.id),
        title: String(r.title ?? ""),
        site: typeof r.site === "string" ? r.site : null,
        excerpt: clipSnippet(String(r.excerpt ?? "")),
        score,
      }),
      Math.min(limit, 6),
    ),
    books: rank(
      bookRows.results,
      (r, score) => ({
        id: String(r.id),
        title: String(r.title ?? ""),
        author: typeof r.author === "string" ? r.author : null,
        status: String(r.status ?? "unread"),
        score,
      }),
      Math.min(limit, 4),
    ),
  };
}

export async function semanticStatus(env: Env) {
  const [byKind, meta, totals] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare("SELECT kind, count(*) AS n FROM semantic_embeddings GROUP BY kind"),
    env.DB.prepare(
      "SELECT count(*) AS indexed, sum(CASE WHEN traits_json IS NOT NULL THEN 1 ELSE 0 END) AS classified, max(updated_at) AS last_updated_at FROM semantic_embeddings",
    ),
    env.DB.prepare(
      `SELECT
         (SELECT count(*) FROM documents WHERE kind IN ('note','writing','quote','journal') AND deleted_at IS NULL
           AND (source IS NULL OR source NOT GLOB 'trail:*') AND (kind = 'journal' OR visibility != 'locked')
           AND length(trim(coalesce(title,'') || ' ' || coalesce(body,''))) > 0) +
         (SELECT count(*) FROM highlights h
           LEFT JOIN documents d ON h.document_id = d.id AND d.deleted_at IS NULL AND d.visibility != 'locked'
             AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
           LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
           WHERE h.deleted_at IS NULL AND (d.id IS NOT NULL OR b.id IS NOT NULL)
             AND length(trim(coalesce(h.text,'') || coalesce(h.note,''))) > 0) +
         (SELECT count(*) FROM links l JOIN documents d ON d.id = l.document_id
           WHERE d.kind = 'link' AND d.deleted_at IS NULL AND d.visibility != 'locked'
             AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')) +
         (SELECT count(*) FROM books WHERE deleted_at IS NULL AND length(trim(coalesce(title,''))) > 0) AS eligible`,
    ),
  ]);

  const counts: Record<string, number> = {
    note: 0,
    writing: 0,
    journal: 0,
    link: 0,
    highlight: 0,
    bookmark: 0,
    book: 0,
  };
  for (const row of byKind.results ?? []) {
    counts[String(row.kind)] = Number(row.n ?? 0);
  }
  const summary = meta.results?.[0] ?? {};
  const indexed = Number(summary.indexed ?? 0);
  const classified = Number(summary.classified ?? 0);
  const eligible = Number(totals.results?.[0]?.eligible ?? 0);
  const lastUpdated = typeof summary.last_updated_at === "string" ? summary.last_updated_at : null;

  return {
    embedding_model: qwen,
    embedding_version: EMBED_MODEL_VERSION,
    classifier_model: clef,
    synthesis_model: env.OS_ASK_MODEL?.trim() || briefModel,
    agent_model: env.OS_AGENT_MODEL?.trim() || "zai/glm-5.4",
    deep_model: env.OS_DEEP_MODEL?.trim() || "moonshotai/kimi-k3.1-pro",
    synthesis_provider: "vercel-ai-gateway:token-pass",
    synthesis_configured: Boolean(env.OS_TOKEN_PASS_KEY),
    workers_ai_configured: Boolean(env.AI),
    decision_model: "discover-contextual-bandit-v1",
    index: {
      indexed,
      eligible,
      classified,
      last_updated_at: lastUpdated,
      by_kind: counts,
    },
  };
}
