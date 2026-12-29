import { unpack, type Features, type Insight } from "./features";
import { preferenceEvents, reward, sustainedView, type Impression, type Pick } from "./model";

// Cosine only compares article text with article text. Positive and negative
// evidence stay separate so one strong interest does not erase another.
function cosine(a: Float32Array, b: Float32Array) {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
  return sum;
}
const traits = ["example", "mechanism", "counterpoint"] as const;
export function meaning(items: Pick[], data: Features, events: Impression[], now: number) {
  events = preferenceEvents(events);
  const vectors = new Map<string, Float32Array>();
  for (const { id } of items) {
    if (!data[id]) continue;
    try {
      vectors.set(id, unpack(data[id].vector));
    } catch {
      /* omit damaged edition */
    }
  }
  const anchors = new Map<string, number>();
  // Preview dwell is too weak to multiply through a semantic neighbourhood.
  for (const direct of [true, false]) {
    for (const e of events) {
      if ((e.action !== "view") !== direct || anchors.has(e.item_id) || !vectors.has(e.item_id)) continue;
      if (!direct && !sustainedView(e)) continue;
      const strength =
        reward(e, 3500) * (direct ? 1 : 0.4) * 0.5 ** (Math.max(0, now - e.created_at) / 86400000 / (direct ? 90 : 7));
      anchors.set(e.item_id, strength);
      if (anchors.size >= 16) break;
    }
    if (anchors.size >= 16) break;
  }
  // Aggregate feedback on the kind of explanation the reader values. With
  // no votes a weak editorial prior favours substance over sales copy.
  function preference(trait: keyof Insight & (typeof traits)[number]) {
    let n = 0,
      total = 0;
    for (const [id, strength] of anchors) {
      n += Math.abs(strength);
      total += strength * (data[id][trait] - 0.5);
    }
    return 0.035 + (0.12 * total) / (n + 3);
  }
  const weights = traits.map(preference);
  const signals = new Map<string, { weight: number; reason?: string }>();
  for (const [id, v] of vectors) {
    const entry = data[id];
    let positive = 0,
      negative = 0;
    for (const [key, strength] of anchors) {
      if (key === id) continue;
      const match = Math.max(0, cosine(v, vectors.get(key)!) - 0.48) * strength;
      positive = Math.max(positive, match);
      negative = Math.min(negative, match);
    }
    const structure = traits.reduce((total, trait, i) => total + weights[i] * (entry[trait] - 0.4), 0);
    const weight = structure - 0.22 * entry.promotion + 0.36 * (positive + negative);
    const reason =
      positive > 0.12 && positive + negative > 0.08
        ? "Related to your reading"
        : entry.example > 0.83 && entry.promotion < 0.2
          ? "A concrete example"
          : entry.counterpoint > 0.86 && entry.promotion < 0.2
            ? "Explores a counterargument"
            : undefined;
    signals.set(id, { weight, reason });
  }
  // Emit only IDs already on the page. Same-topic lexical matching stays
  // available to old clients and for stories still waiting to be indexed.
  function pageConnections(page: Pick[]) {
    // Do not assume one absolute cosine threshold transfers across topics.
    // For a weaker match require both directions to agree AND a shared topic.
    const nearest = new Map<string, { id: string; score: number }[]>();
    for (const item of page) {
      const v = vectors.get(item.id);
      if (!v) continue;
      const matches = page
        .filter((i) => i.id !== item.id && vectors.has(i.id))
        .map((i) => ({
          id: i.id,
          score: cosine(v, vectors.get(i.id)!),
        }))
        .sort((a, b) => b.score - a.score);
      nearest.set(item.id, matches);
    }
    return (item: Pick) =>
      (nearest.get(item.id) ?? [])
        .filter(
          ({ id, score }, pos) =>
            score >= 0.57 ||
            (pos === 0 &&
              score >= 0.45 &&
              nearest.get(id)?.[0]?.id === item.id &&
              page.find((i) => i.id === id)?.topic === item.topic),
        )
        .slice(0, 2)
        .map((i) => i.id);
  }
  return { signals, pageConnections };
}
