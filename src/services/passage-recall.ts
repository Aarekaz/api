import { evidenceWords } from "./discover/model";
import type { Passage } from "./writing-signal";

export type Candidate = Passage & { title: string; text: string };

const tokens = (s: string) => " " + (s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).join(" ") + " ";
const clean = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();

// Small, ephemeral index. A heavily marked book should count once when estimating
// how informative a word is, and should not take every slot in the result.
export function recall(draft: string, original: string, candidates: Candidate[]) {
  const full = clean(draft);
  const paragraphs = original
    .split(/\n+/)
    .map((text) => ({ words: [...new Set(evidenceWords(text))], text: tokens(text) }))
    .filter((p) => p.words.length >= 2);
  if (!paragraphs.length) return [];
  const documents = new Set<string>();
  const frequency = new Map<string, Set<string>>();
  const indexed = candidates.map((item) => {
    documents.add(item.document_id);
    const unique = new Set(evidenceWords(item.text));
    for (const term of unique) {
      const sources = frequency.get(term) ?? new Set<string>();
      sources.add(item.document_id);
      frequency.set(term, sources);
    }
    return { item, unique, text: tokens(item.text) };
  });
  const weight = (term: string) => Math.log((documents.size + 1) / (frequency.get(term)!.size + 0.5));
  const ranked = indexed.flatMap(({ item, unique, text }) => {
    // Direct quotes are already handled by the exact-source UI. A term near
    // the start and another at the end of an essay don't establish a topic.
    if (unique.size < 2 || full.includes(clean(item.text))) return [];
    let score = 0,
      matched_terms: string[] = [];
    for (const paragraph of paragraphs) {
      const terms = paragraph.words
        .filter((t) => unique.has(t))
        .sort((a, b) => weight(b) - weight(a))
        .slice(0, 3);
      if (terms.length < 2) continue;
      // Two scattered words are usually a coincidence. Accept a shared phrase
      // or three distinct words in one paragraph, with two uncommon ones.
      if (documents.size >= 5 && weight(terms[1]) < 0.9) continue;
      if (terms.length === 2 && !hasPhrase(paragraph.text, text, terms)) continue;
      const value = terms.reduce((sum, t) => sum + weight(t), 0) / Math.sqrt(8 + unique.size);
      if (value > score) {
        score = value;
        matched_terms = terms;
      }
    }
    return score ? [{ item, score, matched_terms }] : [];
  });
  const seen = new Set<string>(),
    texts = new Set<string>();
  return ranked
    .sort((a, b) => b.score - a.score)
    .flatMap(({ item, matched_terms }) => {
      const text = clean(item.text);
      if (seen.size >= 3 || seen.has(item.document_id) || texts.has(text)) return [];
      seen.add(item.document_id);
      texts.add(text);
      // Deliberate allow-list. Database rows may also carry URLs or source IDs.
      const { document_id, highlight_id, title } = item;
      return [{ document_id, highlight_id, title, text: item.text, matched_terms }];
    });
}

function hasPhrase(draft: string, mark: string, [a, b]: string[]) {
  return [` ${a} ${b} `, ` ${b} ${a} `].some((phrase) => draft.includes(phrase) && mark.includes(phrase));
}
