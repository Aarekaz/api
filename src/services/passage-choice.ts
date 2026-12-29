import { keyOf } from "./discover/sources";
import { evidenceWords } from "./discover/model";
import type { Passage } from "./writing-signal";

type Mark = Passage & { url?: string | null; excerpt: string; annotated: number; draft: string | null };
const reference = ({ document_id, highlight_id }: Mark): Passage => ({ document_id, highlight_id });

// Input is already eligible and newest first. A deliberate start takes
// precedence over an annotation, then repetition across independent sources.
// No choice, terms, inferred link or text survives the request.
export function choosePassage(rows: Mark[]) {
  const resume = rows.find(r => r.draft);
  if (resume) return { mark: reference(resume), reason: "resume" as const };
  const note = rows.find(r => r.annotated);
  if (note) return { mark: reference(note), reason: "annotated" as const };

  const urls = rows.map(r => r.url ? keyOf(r.url) : "");
  const normalized = rows.map(r => r.excerpt.toLowerCase()
    .replace(/(?:^|[.?!\n])[^.?!\n]*\b(?:click (?:here|below)|subscribe|sign up|continue reading|all rights reserved|privacy policy)\b[^.?!\n]*/g, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ").trim());
  const repeats = new Set(normalized.filter((t, i) => normalized.indexOf(t) !== i));
  const terms = normalized.map(t => new Set(repeats.has(t) ? [] : evidenceWords(t)));
  for (const [i, first] of rows.entries()) {
    if (terms[i].size < 3) continue;
    for (let j = i + 1; j < rows.length; j++) {
      const other = rows[j];
      if (other.document_id === first.document_id || terms[j].size < 3) continue;
      if (urls[i] && urls[i] === urls[j]) continue;
      if (normalized[i].includes(normalized[j]) || normalized[j].includes(normalized[i])) continue;
      const shared = [...terms[i]].filter(t => terms[j].has(t));
      // Require a distinctive pair in sequence as well as a third shared term.
      if (shared.length < 3) continue;
      const overlap = new Set(shared);
      const words = normalized[i].split(" ");
      if (!words.some((word, k) => k > 0 && word !== words[k-1] && overlap.has(word) && overlap.has(words[k-1]) &&
        (" " + normalized[j] + " ").includes(" " + words[k-1] + " " + word + " "))) continue;
      return { mark: reference(first), reason: "compare" as const, related: reference(other) };
    }
  }
  return rows.length ? { mark: reference(rows[0]), reason: "passage" as const } : null;
}
