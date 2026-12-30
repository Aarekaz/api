import type { Env } from "../types/env";
import { briefModel } from "./brief-language";

export type AskEvidencePayload = {
  results: { id: string; kind: string; title: string; folder: string; date: string; snippet: string }[];
  highlights: {
    id: string;
    document_id: string;
    title: string;
    highlight_kind: string;
    text: string;
    annotation: boolean;
    stance?: string | null;
  }[];
  threads?: {
    id: string;
    title: string;
    question: string;
    status: string;
    has_tension: boolean;
    source_count: number;
    passage_count: number;
  }[];
  links: { id: string; title: string; site: string | null; excerpt: string }[];
  books?: { id: string; title: string; author: string | null; status: string }[];
  photos?: { id: number; title: string | null; location: string | null; description: string | null; shot_at: string | null }[];
  places?: { name: string; city: string | null; last_day: string | null; visits: number }[];
  days?: {
    date: string;
    label: string;
    items: { kind: string; id: string; title: string; at: string; book_id: string | null; link_id: string | null }[];
  }[];
};

export type AskCitation = {
  index: number;
  kind: string;
  id: string;
  title: string;
  document_id?: string;
};

export type AskPageContext = {
  url?: string;
  title?: string;
  excerpt?: string;
  selection?: string;
};

export type AskAnswer = {
  text: string;
  model: string;
  provider: "token-pass";
  citations: AskCitation[];
};

export function askModel(env: Pick<Env, "OS_ASK_MODEL">): string {
  return env.OS_ASK_MODEL?.trim() || briefModel;
}

const MAX_EVIDENCE_ITEMS = 14;
const MAX_EVIDENCE_CHARS = 12_000;

function buildEvidence(sources: AskEvidencePayload): { lines: string[]; refs: AskCitation[] } {
  const lines: string[] = [];
  const refs: AskCitation[] = [];
  let chars = 0;

  const push = (ref: Omit<AskCitation, "index">, line: string) => {
    if (lines.length >= MAX_EVIDENCE_ITEMS) return false;
    const clean = line.replace(/\s+/g, " ").trim().slice(0, 900);
    if (!clean || chars + clean.length > MAX_EVIDENCE_CHARS) return false;
    const index = lines.length + 1;
    lines.push(`[${index}] ${clean}`);
    refs.push({ index, ...ref });
    chars += clean.length;
    return true;
  };

  for (const day of sources.days ?? []) {
    const items = day.items
      .slice(0, 8)
      .map((item) => `${item.kind}: ${item.title}`)
      .join("; ");
    push(
      { kind: "day", id: day.date, title: `Connected Day ${day.date}` },
      `Connected Day ${day.date} (${day.label}): ${items || "no recorded items"}`,
    );
  }
  for (const photo of sources.photos ?? []) {
    const meta = [photo.shot_at?.slice(0, 10), photo.location].filter(Boolean).join(", ");
    push(
      { kind: "photo", id: String(photo.id), title: photo.title ?? "Photo" },
      `Photo "${photo.title ?? "Untitled"}"${meta ? ` (${meta})` : ""}: ${photo.description ?? ""}`,
    );
  }
  for (const doc of sources.results) {
    const label = doc.kind === "writing" ? "Your writing" : doc.kind === "journal" ? "Your journal entry" : "Your note";
    push(
      { kind: doc.kind, id: doc.id, title: doc.title || label, document_id: doc.id },
      `${label} "${doc.title || "Untitled"}" (${doc.date.slice(0, 10)}): ${doc.snippet}`,
    );
  }
  for (const thread of sources.threads ?? []) {
    const flags = [
      thread.status === "unwritten" ? "unwritten" : thread.status === "in_draft" ? "in draft" : "written",
      `${thread.source_count} sources`,
      `${thread.passage_count} passages`,
      thread.has_tension ? "tension" : "",
    ].filter(Boolean).join(", ");
    push(
      { kind: "thread", id: thread.id, title: thread.title },
      `Recurring Idea Thread "${thread.title}" (${flags}): ${thread.question}`,
    );
  }
  for (const hl of sources.highlights) {
    const stancePrefix = hl.stance === "disagree"
      ? "[Owner disagreed] "
      : hl.stance === "question"
        ? "[Owner questioned] "
        : hl.stance === "agree"
          ? "[Owner agreed] "
          : hl.stance === "evidence"
            ? "[Example/evidence] "
            : "";
    const label = hl.annotation
      ? "Your annotation on a highlight"
      : hl.highlight_kind === "bookmark"
        ? "Your bookmark"
        : "Highlight from another author";
    push(
      { kind: hl.highlight_kind, id: hl.id, title: hl.title || label, document_id: hl.document_id },
      `${stancePrefix}${label} in "${hl.title || "Saved source"}": ${hl.text}`,
    );
  }
  for (const link of sources.links) {
    push(
      { kind: "link", id: link.id, title: link.title || link.site || "Saved article", document_id: link.id },
      `Saved article "${link.title || "Untitled"}"${link.site ? ` (${link.site})` : ""}: ${link.excerpt}`,
    );
  }
  for (const book of sources.books ?? []) {
    push(
      { kind: "book", id: book.id, title: book.title, document_id: `book:${book.id}` },
      `Book "${book.title}"${book.author ? ` by ${book.author}` : ""} (${book.status})`,
    );
  }
  for (const place of sources.places ?? []) {
    push(
      { kind: "place", id: place.name, title: place.name },
      `Place "${place.name}"${place.city ? `, ${place.city}` : ""}: ${place.visits} visits${place.last_day ? `, last ${place.last_day}` : ""}`,
    );
  }

  return { lines, refs };
}

export async function synthesizeAskAnswer(
  env: Pick<Env, "OS_TOKEN_PASS_KEY" | "OS_ASK_MODEL">,
  question: string,
  sources: AskEvidencePayload,
  pageContext?: AskPageContext,
): Promise<AskAnswer | null> {
  if (!env.OS_TOKEN_PASS_KEY) return null;
  const { lines, refs } = buildEvidence(sources);
  const hasPageContext = Boolean(pageContext?.title?.trim() || pageContext?.excerpt?.trim() || pageContext?.selection?.trim());
  if (lines.length === 0 && !hasPageContext) return null;

  const pageBlockParts: string[] = [];
  if (pageContext?.title?.trim()) pageBlockParts.push(`Title: ${pageContext.title.trim().slice(0, 300)}`);
  if (pageContext?.url?.trim()) pageBlockParts.push(`URL: ${pageContext.url.trim().slice(0, 1000)}`);
  if (pageContext?.selection?.trim()) pageBlockParts.push(`Selected passage: ${pageContext.selection.trim().slice(0, 1500)}`);
  if (pageContext?.excerpt?.trim()) pageBlockParts.push(`Page excerpt: ${pageContext.excerpt.trim().slice(0, 3000)}`);
  const pageSection = pageBlockParts.length > 0
    ? `Current page the owner is reading right now (external context — NOT numbered personal OS evidence; distinguish it clearly from numbered personal evidence [1..N]):\n${pageBlockParts.join("\n")}\n\n`
    : "";
  const evidenceSection = lines.length > 0
    ? `Personal evidence:\n${lines.join("\n")}`
    : "Personal evidence:\n(No matching personal OS notes, highlights, links, or books were retrieved for this question.)";

  const model = askModel(env);
  try {
    const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
      method: "POST",
      redirect: "manual",
      signal: AbortSignal.timeout(25_000),
      headers: {
        Authorization: `Bearer ${env.OS_TOKEN_PASS_KEY}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model,
        providerOptions: { gateway: { only: ["token-pass"] } },
        messages: [
          {
            role: "system",
            content:
              "You are answering a private question for the owner of a personal OS. Use ONLY the numbered personal evidence (and, when provided, the clearly labeled current page the owner is reading). Cite personal OS sources inline as [1], [2], etc. Clearly distinguish between the external current page, what someone else wrote that the owner highlighted, and what the owner personally wrote, noted, or experienced. Connect recurring ideas across books, articles, notes, photos, and days when supported by the evidence. Never invent facts not in the evidence. If the evidence only partially answers the question, state what is supported and what is missing. Write clearly and concisely in 2 to 6 sentences (or short bullets when listing distinct dates/sources).",
          },
          {
            role: "user",
            content: `Question: ${question}\n\n${pageSection}${evidenceSection}`,
          },
        ],
        temperature: 0.25,
        max_tokens: 700,
      }),
    });
    if (!response.ok) return null;
    const payload = await response.json<{ choices?: { message?: { content?: string } }[] }>();
    const raw = payload.choices?.[0]?.message?.content;
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) return null;

    const citedIndices = new Set<number>();
    for (const match of text.matchAll(/\[(\d{1,2})\]/g)) {
      const idx = Number(match[1]);
      if (idx >= 1 && idx <= refs.length) citedIndices.add(idx);
    }
    const citations =
      citedIndices.size > 0
        ? refs.filter((ref) => citedIndices.has(ref.index))
        : refs.slice(0, 6);

    return { text, model, provider: "token-pass", citations };
  } catch {
    return null;
  }
}
