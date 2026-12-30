import type { Env } from "../types/env";
import { briefModel } from "./brief-language";
import { qwen, unpack } from "./discover/features";
import { evidenceWords } from "./discover/model";
import { cosine, type ItemTraits } from "./semantic-index";

export type IdeaThreadStatus = "unwritten" | "in_draft" | "written";

export type IdeaThreadPassage = {
  id: string;
  document_id: string;
  title: string;
  source_kind: "book" | "link" | "note";
  site: string | null;
  text: string;
  note: string | null;
  stance: string | null;
  created_at: string;
  similarity: number;
};

export type IdeaThreadLinkedWriting = {
  id: string;
  title: string;
  status: string;
  match_kind: "linked" | "semantic";
  similarity?: number;
};

export type IdeaThread = {
  id: string;
  title: string;
  question: string;
  status: IdeaThreadStatus;
  has_tension: boolean;
  source_count: number;
  passage_count: number;
  span_days: number;
  earliest_at: string;
  latest_at: string;
  stances: { agree: number; disagree: number; question: number; evidence: number };
  shared_terms: string[];
  label_source: "algorithm" | "token-pass";
  linked_writing: IdeaThreadLinkedWriting | null;
  passages: IdeaThreadPassage[];
};

export type IdeaThreadsResponse = {
  threads: IdeaThread[];
  summary: {
    total: number;
    unwritten: number;
    in_draft: number;
    written: number;
    with_tension: number;
    indexed_highlights: number;
  };
  model: string;
};

export type EmbeddedHighlight = {
  id: string;
  document_id: string;
  title: string;
  source_kind: "book" | "link" | "note";
  site: string | null;
  text: string;
  note: string | null;
  stance: string | null;
  created_at: string;
  vector: Float32Array;
  traits: Partial<ItemTraits> | null;
};

export type EmbeddedWriting = {
  id: string;
  title: string;
  status: string;
  frontmatter_json: string | null;
  vector: Float32Array;
};

const CLUSTER_DEFAULT = 0.6;
const CLUSTER_FALLBACK = 0.55;
const WRITING_MATCH_MIN = 0.64;
const COUNTERPOINT_THRESHOLD = 0.62;
const MAX_CLUSTER_SIZE = 8;
const LABEL_CACHE_KEY = "thinking/thread-labels-v1.json";

type CachedLabel = { title: string; question: string };

function normalizeVec(vec: Float32Array): Float32Array {
  let sq = 0;
  for (let i = 0; i < vec.length; i++) sq += vec[i] * vec[i];
  const norm = Math.sqrt(sq);
  if (norm <= 0) return vec;
  const out = new Float32Array(vec.length);
  for (let i = 0; i < vec.length; i++) out[i] = vec[i] / norm;
  return out;
}

function centroidOf(vectors: Float32Array[]): Float32Array {
  const dim = vectors[0]?.length ?? 0;
  const sum = new Float32Array(dim);
  for (const v of vectors) {
    for (let i = 0; i < Math.min(dim, v.length); i++) sum[i] += v[i];
  }
  return normalizeVec(sum);
}

function parseReadingSources(frontmatterJson: string | null): Set<string> {
  const out = new Set<string>();
  if (!frontmatterJson) return out;
  try {
    const parsed = JSON.parse(frontmatterJson) as { readingSources?: unknown };
    if (!Array.isArray(parsed.readingSources)) return out;
    for (const ref of parsed.readingSources) {
      if (!ref || typeof ref !== "object") continue;
      const r = ref as Record<string, unknown>;
      const link = typeof r.link === "string" ? r.link.trim() : "";
      const passage = typeof r.passage === "string" ? r.passage.trim() : "";
      if (link && passage) out.add(`${link}::${passage}`);
      else if (passage) out.add(`*::${passage}`);
    }
  } catch {
    // Ignore malformed frontmatter JSON.
  }
  return out;
}

function titleCase(word: string): string {
  return word.length > 0 ? word[0].toUpperCase() + word.slice(1) : word;
}

function sharedTermsOf(passages: EmbeddedHighlight[]): string[] {
  const counts = new Map<string, number>();
  const docsByTerm = new Map<string, Set<string>>();
  for (const p of passages) {
    const unique = new Set(evidenceWords(`${p.text} ${p.note ?? ""}`));
    for (const w of unique) {
      counts.set(w, (counts.get(w) ?? 0) + 1);
      const docs = docsByTerm.get(w) ?? new Set<string>();
      docs.add(p.document_id);
      docsByTerm.set(w, docs);
    }
  }
  return [...counts.entries()]
    .filter(([term, n]) => (docsByTerm.get(term)?.size ?? 0) >= 2 || n >= 2)
    .sort((a, b) => {
      const docDiff = (docsByTerm.get(b[0])?.size ?? 0) - (docsByTerm.get(a[0])?.size ?? 0);
      if (docDiff !== 0) return docDiff;
      if (b[1] !== a[1]) return b[1] - a[1];
      return b[0].length - a[0].length;
    })
    .slice(0, 3)
    .map(([term]) => term);
}

function deterministicTitle(sharedTerms: string[], sourceCount: number): string {
  if (sharedTerms.length >= 2) {
    return `${titleCase(sharedTerms[0])} & ${titleCase(sharedTerms[1])}`;
  }
  if (sharedTerms.length === 1) {
    return `${titleCase(sharedTerms[0])} across ${sourceCount} sources`;
  }
  return `Recurring idea · ${sourceCount} sources`;
}

function deterministicQuestion(
  status: IdeaThreadStatus,
  hasTension: boolean,
  sourceCount: number,
  linkedTitle?: string,
): string {
  if (status === "unwritten") {
    return hasTension
      ? `You’ve circled this across ${sourceCount} sources with real tension — where do you actually stand?`
      : `You’ve highlighted this across ${sourceCount} sources without writing about it yet.`;
  }
  if (status === "in_draft" && linkedTitle) {
    return `Your draft “${linkedTitle}” already touches this — ready to pull these passages together?`;
  }
  if (status === "written" && linkedTitle) {
    return `You wrote “${linkedTitle}” on this — see how these passages compare now.`;
  }
  return `You’ve returned to this across ${sourceCount} sources.`;
}

function hashClusterSync(ids: string[]): string {
  const joined = ids.slice().sort().join("|");
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < joined.length; i++) {
    const ch = joined.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 0x01000193);
    h2 = Math.imul(h2 ^ ch, 0x85ebca6b);
  }
  return `th_${(h1 >>> 0).toString(16).padStart(8, "0")}${(h2 >>> 0).toString(16).padStart(8, "0")}`;
}

function clusterPassages(highlights: EmbeddedHighlight[], threshold: number): EmbeddedHighlight[][] {
  if (highlights.length < 2) return [];
  const ordered = highlights
    .slice()
    .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
  const used = new Set<string>();
  const clusters: EmbeddedHighlight[][] = [];

  for (let i = 0; i < ordered.length; i++) {
    const seed = ordered[i];
    if (used.has(seed.id)) continue;

    const group: EmbeddedHighlight[] = [seed];
    const candidates: { item: EmbeddedHighlight; sim: number }[] = [];
    for (let j = i + 1; j < ordered.length; j++) {
      const other = ordered[j];
      if (used.has(other.id)) continue;
      const sim = cosine(seed.vector, other.vector);
      if (sim >= threshold) candidates.push({ item: other, sim });
    }
    candidates.sort((a, b) => b.sim - a.sim);

    for (const { item } of candidates) {
      if (group.length >= MAX_CLUSTER_SIZE) break;
      const avgSim = group.reduce((sum, member) => sum + cosine(member.vector, item.vector), 0) / group.length;
      if (avgSim >= threshold) group.push(item);
    }

    const distinctSources = new Set(group.map((m) => m.document_id));
    if (distinctSources.size >= 2) {
      for (const m of group) used.add(m.id);
      clusters.push(group);
    }
  }
  return clusters;
}

function clipText(text: string, max = 260): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length <= max ? clean : `${clean.slice(0, max)}…`;
}

/**
 * Pure zero-token clustering + writing-coverage + stance/tension engine.
 */
export function buildIdeaThreads(
  highlights: EmbeddedHighlight[],
  writings: EmbeddedWriting[],
  options: {
    status?: "all" | IdeaThreadStatus;
    tension?: boolean;
    limit?: number;
    threshold?: number;
  } = {},
): IdeaThreadsResponse {
  let clusters = clusterPassages(highlights, options.threshold ?? CLUSTER_DEFAULT);
  if (!options.threshold && clusters.length < 3 && highlights.length >= 4) {
    clusters = clusterPassages(highlights, CLUSTER_FALLBACK);
  }

  const writingRefs = writings.map((w) => ({
    writing: w,
    refs: parseReadingSources(w.frontmatter_json),
  }));

  const allThreads: IdeaThread[] = clusters.map((group) => {
    const centroid = centroidOf(group.map((m) => m.vector));
    const scored = group.map((m) => ({
      item: m,
      sim: Math.max(0, Math.min(1, Math.round(cosine(centroid, m.vector) * 1000) / 1000)),
      rank:
        cosine(centroid, m.vector) * 0.65 +
        (m.note?.trim() ? 0.12 : 0) +
        (m.stance ? 0.1 : 0) +
        (Number.isFinite(Date.parse(m.created_at)) ? Math.min(0.13, Math.max(0, (Date.parse(m.created_at) - Date.now() + 90 * 86_400_000) / (90 * 86_400_000)) * 0.13) : 0),
    }));
    scored.sort((a, b) => b.rank - a.rank);

    const stances = { agree: 0, disagree: 0, question: 0, evidence: 0 };
    let traitTension = false;
    for (const m of group) {
      if (m.stance === "agree") stances.agree += 1;
      else if (m.stance === "disagree") stances.disagree += 1;
      else if (m.stance === "question") stances.question += 1;
      else if (m.stance === "evidence") stances.evidence += 1;
      if (typeof m.traits?.counterpoint === "number" && m.traits.counterpoint >= COUNTERPOINT_THRESHOLD) {
        traitTension = true;
      }
    }
    const hasTension = stances.disagree > 0 || stances.question > 0 || traitTension;

    // 1) Exact readingSources match wins over semantic similarity.
    let linked: IdeaThreadLinkedWriting | null = null;
    for (const { writing, refs } of writingRefs) {
      const hit = group.some((m) => refs.has(`${m.document_id}::${m.id}`) || refs.has(`*::${m.id}`));
      if (!hit) continue;
      const candidate: IdeaThreadLinkedWriting = {
        id: writing.id,
        title: writing.title || "Untitled draft",
        status: writing.status || "draft",
        match_kind: "linked",
      };
      if (!linked || (candidate.status === "published" && linked.status !== "published")) {
        linked = candidate;
      }
    }

    // 2) Fallback: centroid cosine similarity to embedded writing documents.
    if (!linked) {
      let best: { writing: EmbeddedWriting; sim: number } | null = null;
      for (const w of writings) {
        const sim = cosine(centroid, w.vector);
        if (sim < WRITING_MATCH_MIN) continue;
        if (!best || sim > best.sim || (sim === best.sim && w.status === "published")) {
          best = { writing: w, sim };
        }
      }
      if (best) {
        linked = {
          id: best.writing.id,
          title: best.writing.title || "Untitled draft",
          status: best.writing.status || "draft",
          match_kind: "semantic",
          similarity: Math.round(best.sim * 1000) / 1000,
        };
      }
    }

    const status: IdeaThreadStatus = !linked
      ? "unwritten"
      : linked.status === "published"
        ? "written"
        : "in_draft";

    const times = group.map((m) => Date.parse(m.created_at)).filter(Number.isFinite).sort((a, b) => a - b);
    const earliestAt = times.length ? new Date(times[0]).toISOString() : new Date().toISOString();
    const latestAt = times.length ? new Date(times[times.length - 1]).toISOString() : earliestAt;
    const spanDays = times.length >= 2 ? Math.max(0, Math.round((times[times.length - 1] - times[0]) / 86_400_000)) : 0;
    const sourceCount = new Set(group.map((m) => m.document_id)).size;
    const sharedTerms = sharedTermsOf(group);

    return {
      id: hashClusterSync(group.map((m) => m.id)),
      title: deterministicTitle(sharedTerms, sourceCount),
      question: deterministicQuestion(status, hasTension, sourceCount, linked?.title),
      status,
      has_tension: hasTension,
      source_count: sourceCount,
      passage_count: group.length,
      span_days: spanDays,
      earliest_at: earliestAt,
      latest_at: latestAt,
      stances,
      shared_terms: sharedTerms,
      label_source: "algorithm",
      linked_writing: linked,
      passages: scored.map(({ item, sim }) => ({
        id: item.id,
        document_id: item.document_id,
        title: item.title || "Saved source",
        source_kind: item.source_kind,
        site: item.site,
        text: clipText(item.text),
        note: item.note ? clipText(item.note, 180) : null,
        stance: item.stance,
        created_at: item.created_at,
        similarity: sim,
      })),
    };
  });

  // Sort: unwritten with tension first, then unwritten by breadth & recency, then in_draft, then written.
  const statusWeight: Record<IdeaThreadStatus, number> = { unwritten: 0, in_draft: 1, written: 2 };
  allThreads.sort((a, b) => {
    const sw = statusWeight[a.status] - statusWeight[b.status];
    if (sw !== 0) return sw;
    if (a.has_tension !== b.has_tension) return a.has_tension ? -1 : 1;
    if (b.source_count !== a.source_count) return b.source_count - a.source_count;
    return Date.parse(b.latest_at) - Date.parse(a.latest_at);
  });

  const summary = {
    total: allThreads.length,
    unwritten: allThreads.filter((t) => t.status === "unwritten").length,
    in_draft: allThreads.filter((t) => t.status === "in_draft").length,
    written: allThreads.filter((t) => t.status === "written").length,
    with_tension: allThreads.filter((t) => t.has_tension).length,
    indexed_highlights: highlights.length,
  };

  let filtered = allThreads;
  if (options.status && options.status !== "all") {
    filtered = filtered.filter((t) => t.status === options.status);
  }
  if (options.tension) {
    filtered = filtered.filter((t) => t.has_tension);
  }
  const limit = Math.max(1, Math.min(options.limit ?? 12, 24));
  return {
    threads: filtered.slice(0, limit),
    summary,
    model: qwen,
  };
}

function validLabel(raw: unknown): CachedLabel | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const title = typeof r.title === "string" ? r.title.replace(/\s+/g, " ").trim() : "";
  const question = typeof r.question === "string" ? r.question.replace(/\s+/g, " ").trim() : "";
  if (title.length < 3 || title.length > 60 || /[\r\n]/.test(title)) return null;
  if (question.length < 15 || question.length > 140 || /[\r\n]/.test(question)) return null;
  return { title, question };
}

async function applyCachedAndOptionalLabels(
  env: Env,
  threads: IdeaThread[],
  allowGenerate: boolean,
): Promise<IdeaThread[]> {
  if (!threads.length || !env.R2_PRIVATE) return threads;
  let cache: Record<string, CachedLabel> = {};
  try {
    const saved = await env.R2_PRIVATE.get(LABEL_CACHE_KEY);
    if (saved) {
      const parsed = await saved.json<Record<string, unknown>>();
      if (parsed && typeof parsed === "object") {
        for (const [key, value] of Object.entries(parsed)) {
          const valid = validLabel(value);
          if (valid) cache[key] = valid;
        }
      }
    }
  } catch {
    cache = {};
  }

  const missing = threads.filter((t) => !cache[t.id]).slice(0, 3);
  if (allowGenerate && env.OS_TOKEN_PASS_KEY && missing.length > 0) {
    const promptInput = missing.map((t) => ({
      id: t.id,
      status: t.status,
      has_tension: t.has_tension,
      passages: t.passages.slice(0, 4).map((p) => ({
        source: p.title,
        stance: p.stance,
        quote: p.text.slice(0, 220),
      })),
    }));
    try {
      const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
        method: "POST",
        redirect: "manual",
        signal: AbortSignal.timeout(12_000),
        headers: {
          Authorization: `Bearer ${env.OS_TOKEN_PASS_KEY}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          model: briefModel,
          providerOptions: { gateway: { only: ["token-pass"] } },
          messages: [
            {
              role: "system",
              content:
                "Name each cluster of personal reading highlights with a crisp 3 to 6 word concept title and one concise synthesis question (under 110 characters). Return a JSON object mapping each cluster id to {\"title\": string, \"question\": string}. Respect disagree/question stances without claiming the reader agrees. No markdown, no quotes around titles, no fluff.",
            },
            { role: "user", content: JSON.stringify(promptInput) },
          ],
          temperature: 0.2,
          max_tokens: 450,
          reasoning: { enabled: false },
          response_format: { type: "json_object" },
        }),
      });
      if (response.ok) {
        const data = await response.json<{ choices?: { message?: { content?: string } }[] }>();
        const content = data.choices?.[0]?.message?.content;
        if (typeof content === "string") {
          const parsed = JSON.parse(content) as Record<string, unknown>;
          let updated = false;
          for (const t of missing) {
            const label = validLabel(parsed?.[t.id]);
            if (label) {
              cache[t.id] = label;
              updated = true;
            }
          }
          if (updated) {
            const entries = Object.entries(cache).slice(-200);
            cache = Object.fromEntries(entries);
            await env.R2_PRIVATE.put(LABEL_CACHE_KEY, JSON.stringify(cache)).catch(() => {});
          }
        }
      }
    } catch {
      // Deterministic labels are always available.
    }
  }

  return threads.map((t) => {
    const label = cache[t.id];
    if (!label) return t;
    return { ...t, title: label.title, question: label.question, label_source: "token-pass" };
  });
}

function parseTraits(raw: unknown): Partial<ItemTraits> | null {
  if (typeof raw !== "string" || !raw) return null;
  try {
    return JSON.parse(raw) as Partial<ItemTraits>;
  } catch {
    return null;
  }
}

export async function ideaThreads(
  env: Env,
  options: {
    status?: "all" | IdeaThreadStatus;
    tension?: boolean;
    limit?: number;
    label?: boolean;
  } = {},
): Promise<IdeaThreadsResponse> {
  if (!env.DB) {
    return {
      threads: [],
      summary: { total: 0, unwritten: 0, in_draft: 0, written: 0, with_tension: 0, indexed_highlights: 0 },
      model: qwen,
    };
  }

  const stanceSelect = await env.DB.prepare("SELECT stance FROM highlights LIMIT 0").run()
    .then(() => ", h.stance")
    .catch(() => "");

  const [hlRows, writingRows] = await env.DB.batch<Record<string, unknown>>([
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, e.traits_json,
              h.document_id, h.text, h.note, h.created_at${stanceSelect},
              coalesce(d.title, b.title, '') AS title,
              CASE WHEN b.id IS NOT NULL THEN 'book' WHEN d.kind = 'link' THEN 'link' ELSE 'note' END AS source_kind,
              l.site
       FROM semantic_embeddings e
       JOIN highlights h ON h.id = e.source_id
       LEFT JOIN documents d ON h.document_id = d.id AND d.deleted_at IS NULL
         AND d.visibility != 'locked' AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
       LEFT JOIN links l ON l.document_id = d.id
       LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id = substr(h.document_id, 6) AND b.deleted_at IS NULL
       WHERE e.item_key LIKE 'hl:%'
         AND h.deleted_at IS NULL
         AND coalesce(h.kind, 'highlight') = 'highlight'
         AND length(trim(coalesce(h.text, ''))) > 0
         AND (d.id IS NOT NULL OR b.id IS NOT NULL)
       ORDER BY h.created_at DESC
       LIMIT 500`,
    ),
    env.DB.prepare(
      `SELECT e.source_id AS id, e.vector, d.title, coalesce(d.status, 'draft') AS status, d.frontmatter_json
       FROM semantic_embeddings e
       JOIN documents d ON d.id = e.source_id
       WHERE e.item_key LIKE 'doc:%'
         AND d.kind = 'writing'
         AND d.deleted_at IS NULL
         AND d.visibility != 'locked'
       ORDER BY d.updated_at DESC
       LIMIT 200`,
    ),
  ]);

  const highlights: EmbeddedHighlight[] = [];
  for (const row of hlRows.results ?? []) {
    if (typeof row.vector !== "string") continue;
    let vec: Float32Array;
    try {
      vec = normalizeVec(unpack(row.vector));
    } catch {
      continue;
    }
    highlights.push({
      id: String(row.id),
      document_id: String(row.document_id),
      title: String(row.title ?? ""),
      source_kind: (row.source_kind === "book" || row.source_kind === "link" ? row.source_kind : "note"),
      site: typeof row.site === "string" ? row.site : null,
      text: String(row.text ?? ""),
      note: typeof row.note === "string" && row.note.trim() ? row.note.trim() : null,
      stance: typeof row.stance === "string" && row.stance.trim() ? row.stance.trim() : null,
      created_at: String(row.created_at ?? ""),
      vector: vec,
      traits: parseTraits(row.traits_json),
    });
  }

  const writings: EmbeddedWriting[] = [];
  for (const row of writingRows.results ?? []) {
    if (typeof row.vector !== "string") continue;
    let vec: Float32Array;
    try {
      vec = normalizeVec(unpack(row.vector));
    } catch {
      continue;
    }
    writings.push({
      id: String(row.id),
      title: String(row.title ?? ""),
      status: String(row.status ?? "draft"),
      frontmatter_json: typeof row.frontmatter_json === "string" ? row.frontmatter_json : null,
      vector: vec,
    });
  }

  const computed = buildIdeaThreads(highlights, writings, options);
  const labeled = await applyCachedAndOptionalLabels(env, computed.threads, options.label !== false);
  return { ...computed, threads: labeled };
}
