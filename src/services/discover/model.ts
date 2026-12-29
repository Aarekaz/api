// A small private contextual bandit. Rebuild its sufficient statistics from
// bounded recent evidence so deleted notes never live on in a separate profile.
export interface Pick {
  id: string;
  site: string;
  url: string;
  title: string;
  excerpt: string;
  topic: string;
  minutes: number | null;
  author?: string | null;
  image_url?: string | null;
  published_at: number | null;
}
export type History = {
  site: string;
  title: string;
  excerpt: string | null;
  progress: number;
  finished: number;
  // Only links have independent reading receipts. Reading a book uses a different clock.
  readMinute?: number;
  marks: number;
  noted: number;
  touched: string;
  itemId?: string;
  provisional?: boolean;
};
export type Impression = {
  item_id: string;
  action: "view" | "save" | "more" | "less";
  dwell_ms: number | null;
  depth: number | null;
  opened: number;
  created_at: number;
};

// A saved reference may be useful even when the reader wants fewer similar
// stories. Keep votes in their original newest-first order, including ties.
export function preferenceEvents(events: Impression[]) {
  const voted = new Set(events.filter((e) => e.action === "more" || e.action === "less").map((e) => e.item_id));
  return voted.size ? events.filter((e) => e.action !== "save" || !voted.has(e.item_id)) : events;
}
const day = 86_400_000;
const session = 30 * 60 * 1000;

// One Reader visit must supply both measurements. Don't combine a fast
// scroll on one visit with idle time on another to manufacture a read.
export function sustainedView(event: Impression) {
  return event.action === "view" && !!event.opened && (event.depth ?? 0) >= 0.5 && (event.dwell_ms ?? 0) >= 15000;
}

// Keep a single observation per story. In a newest-first stream the first
// vote wins ties. A return to the preview cannot undo a sustained Reader visit.
function observations(events: Impression[]) {
  const best = new Map<string, { index: number; priority: number }>();
  for (const [index, event] of events.entries()) {
    const priority = event.action !== "view" ? 2 : sustainedView(event) ? 1 : 0;
    if (priority > (best.get(event.item_id)?.priority ?? -1)) best.set(event.item_id, { index, priority });
  }
  return events.filter((event, i) => best.get(event.item_id)?.index === i);
}

const topics = {
  Writing:
    "writing write writer writers storytelling speak speaking communication articulate essay essays books reading prose language words sentence sentences speech vocabulary talk talks editing rhetoric",
  Design:
    "design typography fonts typeface interface interaction motion accessibility animation css visual product ux ui swiftui designer designers designing usability interfaces prototyping prototypes figma",
  "Artificial intelligence":
    "ai llm llms model models agents agent intelligence neural inference training embeddings prompting generative gpt reasoning anthropic claude machine chatgpt codex",
  Engineering:
    "engineering engineer engineers building software systems architecture compiler programming code coding developers database javascript developer swift debugging tools infrastructure internet computing computer tech hardware api web",
  Business:
    "startup startups founders founder company companies economics business markets money pricing venture growth product revenue investing finance entrepreneur investors capital marketing scale",
  Learning:
    "learning learn study skills practice teaching school education memory attention knowledge curiosity focus habits decisions decision productivity ideas thinking mental goals mastery discipline stoic stoicism grit",
  Work: "career careers hiring team teams leadership work manage manager managers management interview interviews jobs advice ambition remote workplace collaboration",
  Culture:
    "art history travel journal walking city cities culture society philosophy photography photos creative creativity movies music artists artist landscape architecture",
  Science:
    "science researchers research universe physics biology nature brain psychology mind mathematics quantum cognitive behavior human experiments experiment scientific",
};
const rules = Object.entries(topics).map(([topic, words]) => [topic, new Set(words.split(" "))] as const);
// The shared unit of evidence is one passage or one piece of writing.
const stop = new Set(
  "a an the and is how who in i for why my it are that there they what have about like this your with just which you into other when from would will were these their more been much should could some than them where never every here also there people things what first then through most that over after under before really many make being using out way back now get all them year how new can day should ago much even time one two has doing his her she don our because years not".split(
    " ",
  ),
);
function words(text: string) {
  return (text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).filter(
    (w) => (w.length >= 3 && !stop.has(w) && !/^\d+$/.test(w)) || w === "ai" || w === "ux" || w === "ui",
  );
}

// Function words frequently look rare in a small personal library.
const generic = new Set(
  (
    "above across actually almost already always among anything anyone another around become being below between " +
    "comes doesn doing during enough everything every everyone going happens having himself herself itself instead " +
    "might nothing often others ourselves quite rather right since someone something sometimes still takes themselves " +
    "think those three trying until wants whether while whole within without yourself yourselves"
  ).split(" "),
);

// Count distinctive terms, not occurrences. Ignore very long tokens (often identifiers).
export function evidenceWords(text: string) {
  return words(text).filter((word) => word.length >= 5 && word.length <= 32 && !generic.has(word));
}

// Build once per request. A term can match many passages. Each individual
// passage must support at least two terms before it contributes to a score.
function interestIndex(annotations: string[] = [], drafts: string[] = []) {
  const index = new Map<string, number[]>();
  [...annotations, ...drafts].forEach((text, id) => {
    for (const word of new Set(evidenceWords(text).slice(0, 75))) {
      const ids = index.get(word) ?? [];
      ids.push(id);
      index.set(word, ids);
    }
  });
  return (rare: Set<string>) => {
    const records = new Map<number, string[]>();
    for (const word of rare) {
      for (const id of index.get(word) ?? []) {
        const words = records.get(id) ?? [];
        words.push(word);
        records.set(id, words);
      }
    }
    const weights = new Map<string, number>();
    let origin: string | undefined;
    for (const [id, matches] of records) {
      if (matches.length < 2) continue;
      const highlight = id < annotations.length;
      if (highlight) origin = "Related to your highlights";
      else origin ??= "Related to your writing";
      for (const term of matches) weights.set(term, (weights.get(term) ?? 0) + (highlight ? 0.55 : 0.2));
    }
    return { weights, origin };
  };
}

export function classify(title: string, excerpt: string, fallback: string) {
  const primary = new Set(words(title)),
    context = new Set(words(excerpt.slice(0, 480)));
  let best = 0;
  let result = fallback;
  for (const [topic, terms] of rules) {
    let points = topic === fallback ? 1.5 : 0;
    for (const word of terms) points += (primary.has(word) ? 3 : 0) + (context.has(word) ? 1 : 0);
    if (points > best) {
      result = topic;
      best = points;
    }
  }
  return result;
}

// A pause is relative to this reader. Six prior glances keep the first
// accidental swipe from becoming the norm. Idle time never earns credit.
export function reward(event: Impression, paceMs: number) {
  if (event.action === "more" || event.action === "save") return 1;
  if (event.action === "less") return -1;
  const ms = event.dwell_ms ?? 0;
  if (ms < 250) return 0;
  if (event.opened) {
    if (ms > 60000 && (event.depth ?? 0) < 0.12) return 0;
    if (ms < 2400 && (event.depth ?? 0) < 0.12) return -0.12;
    const reading = Math.min(1, ms / 45000);
    return 0.12 + 0.36 * reading + 0.36 * Math.min(1, (event.depth ?? 0) * Math.min(1, ms / 12000));
  }
  if (ms > 60000) return 0;
  return 0.28 * Math.tanh(Math.log(ms / paceMs));
}

type Evidence = { yes: number; no: number };
function estimate(e?: Evidence) {
  const a = 2 + (e?.yes ?? 0),
    b = 2 + (e?.no ?? 0);
  const p = a / (a + b);
  return { mean: p, sd: Math.sqrt((p * (1 - p)) / (a + b + 1)) };
}
function add(counts: Map<string, Evidence>, key: string, amount: number) {
  if (!key || !amount) return;
  const count = counts.get(key) ?? { yes: 0, no: 0 };
  if (amount > 0) count.yes += amount;
  else count.no -= amount;
  counts.set(key, count);
}

export type Context = {
  enabled: boolean;
  // Only the API sees these terms, never the model providers or clients.
  annotations?: string[];
  drafts?: string[];
  signals?: Map<string, { weight: number; reason?: string }>;
};

export function recommend(
  pool: Pick[],
  history: History[],
  events: Impression[],
  excluded: Set<string>,
  now: number,
  preceding?: string,
  limit = 4,
  context?: Context,
) {
  events = preferenceEvents(events);
  if (context?.enabled) events = observations(events);
  const affinity = new Map<string, Evidence>(),
    source = new Map<string, Evidence>(),
    terms = new Map<string, Evidence>();
  function learn(site: string, topic: string, title: string, excerpt: string | null, weight: number) {
    add(affinity, topic, weight);
    add(source, site, weight);
    const names = new Set(words(title));
    for (const word of names) add(terms, word, weight);
    for (const word of new Set(words(excerpt ?? ""))) {
      if (!names.has(word)) add(terms, word, weight * 0.25);
    }
  }
  const improve = context?.enabled;
  const personal = improve ? interestIndex(context.annotations, context.drafts) : null;
  const deliberate = new Set(
    history.filter((h) => h.itemId && (h.finished || h.marks || h.noted || h.readMinute)).map((h) => h.itemId),
  );
  const explicitChoice = new Map<string, string>();
  for (const event of events)
    if (event.action !== "view" && !explicitChoice.has(event.item_id)) explicitChoice.set(event.item_id, event.action);
  // Do not infer a new interest just because one newsletter dominates the queue.
  const volume = new Map<string, number>();
  if (improve) {
    for (const h of history) {
      if (!h.provisional && h.site) volume.set(h.site, (volume.get(h.site) ?? 0) + 1);
    }
  }
  for (const record of history) {
    if (
      record.itemId &&
      explicitChoice.has(record.itemId) &&
      (explicitChoice.get(record.itemId) === "less" || (improve && !deliberate.has(record.itemId)))
    )
      continue;
    if (improve && record.provisional && !(record.finished || record.marks || record.noted || record.readMinute)) continue;
    const age = Math.max(0, now - (Date.parse(record.touched) || 0)) / day;
    // Merely saving something is weak evidence. Repeated marks on one book
    // saturate rather than counting as dozens of independent votes.
    const strength =
      0.08 + 0.45 * record.progress + 0.3 * record.finished + 0.18 * Math.min(3, record.marks) + 0.34 * record.noted;
    if (improve) {
      const subject = classify(record.title, record.excerpt ?? "", "");
      // Two time scales. A recent sustained read can surface a short-lived
      // curiosity without wiping out the interests demonstrated over months.
      // The same minute and progress can describe the same read. Use the
      // stronger signal so a slow read of a long article still counts once.
      const confidence = Math.min(
        1.6,
        0.025 +
          Math.max(0.38 * record.progress, record.readMinute ? 0.31 : 0) +
          0.19 * record.finished +
          0.31 * Math.min(3, record.marks) +
          0.45 * record.noted,
      );
      const weight = confidence * (0.7 * 0.5 ** (age / 90) + 0.6 * 0.5 ** (age / 8));
      learn("", subject, record.title, record.excerpt, weight);
      add(source, record.site, weight / Math.sqrt(Math.max(1, (volume.get(record.site) ?? 1) / 4)));
      continue;
    }
    learn(
      record.site,
      classify(record.title, record.excerpt ?? "", ""),
      record.title,
      record.excerpt,
      Math.min(1.45, strength) * (0.25 + 0.75 * Math.pow(0.5, age / 90)),
    );
  }
  const index = new Map(pool.map((i) => [i.id, i]));
  const paced = events
    .filter(
      (e) =>
        e.action === "view" &&
        !e.opened &&
        (e.dwell_ms ?? 0) >= 250 &&
        (e.dwell_ms ?? 0) < 60000 &&
        now - e.created_at <= session,
    )
    .slice(0, 24);
  const pace = Math.exp(
    (6 * Math.log(3500) + paced.reduce((sum, e) => sum + Math.log(e.dwell_ms!), 0)) / (6 + paced.length),
  );
  const seen = new Set(excluded);
  const credited = new Set<string>();
  // Newest first. A deliberate choice supersedes passive evidence on the same page.
  for (const explicit of [true, false]) {
    for (const e of events) {
      const item = index.get(e.item_id);
      if (!item || (e.action !== "view") !== explicit) continue;
      seen.add(item.id);
      if (credited.has(item.id)) continue;
      if (improve && !explicit && deliberate.has(item.id)) continue;
      credited.add(item.id);
      const halfLife = explicit ? 90 : 7;
      const weight =
        reward(e, pace) * (explicit ? 4 : 1.6) * Math.pow(0.5, Math.max(0, now - e.created_at) / day / halfLife);
      learn(item.site, item.topic, item.title, item.excerpt, weight);
    }
  }

  const last = events.filter((e) => improve ? now - e.created_at <= session : e.action === "view").slice(0, 3);
  const changeSubject = last.length === 3 && last.every((e) => e.action === "view" && reward(e, pace) < -0.08);
  // Rare words shared with previous reads carry more information than common
  // prose. Keep several strong matches even if they cross a topic boundary.
  const frequency = new Map<string, number>();
  const features = pool.map((i) => {
    const title = new Set(words(i.title));
    const body = new Set([...title, ...words(i.excerpt)]);
    for (const w of body) frequency.set(w, (frequency.get(w) ?? 0) + 1);
    return { item: i, title, body };
  });
  const ranked = features
    .filter(({ item }) => !seen.has(item.id))
    .map(({ item, title, body }) => {
      const topic = estimate(affinity.get(item.topic)),
        host = estimate(source.get(item.site));
      const matches: number[] = [];
      const rarity = (word: string) => Math.log((1 + pool.length) / frequency.get(word)!) / Math.log(1 + pool.length);
      const rare = new Set<string>();
      if (personal) {
        for (const word of body) {
          if (rarity(word) > 0.45 && estimate(terms.get(word)).mean >= 0.5) rare.add(word);
        }
      }
      const support = personal?.(rare);
      for (const word of body) {
        const base = terms.get(word);
        const credit = support?.weights.get(word);
        if (!base && !credit) continue;
        const evidence = credit ? { yes: (base?.yes ?? 0) + credit, no: base?.no ?? 0 } : base;
        matches.push((estimate(evidence).mean - 0.5) * rarity(word) * (title.has(word) ? 1 : 0.45));
      }
      matches.sort((a, b) => Math.abs(b) - Math.abs(a));
      const shared = matches.slice(0, 4).reduce((a, b) => a + b, 0);
      const extra = improve ? context.signals?.get(item.id) : null;
      const value = improve
        ? 0.48 * topic.mean + 0.24 * host.mean + 0.28 * 0.5 + 0.51 * shared + (extra?.weight ?? 0)
        : 0.58 * topic.mean + 0.42 * host.mean + 0.32 * shared;
      const uncertainty = 0.65 * topic.sd + 0.35 * host.sd;
      const fresh = item.published_at ? 0.04 * Math.pow(0.5, Math.max(0, now - item.published_at) / day / 28) : 0;
      const origin = support?.origin;
      return { item, value, uncertainty, fresh, host, topic, shared, title, origin };
    });
  // Keep a second interest alive. Every fourth slot seeks an unfamiliar
  // subject. After repeated fast skips, try it earlier too.
  const result = [];
  const usedItems = new Set<string>();
  const usedSites = new Set<string>(),
    usedTopics = new Set<string>(),
    usedWords = new Set<string>();
  const lastItem = index.get(preceding ?? (improve ? last : events)[0]?.item_id);
  let previous = lastItem?.topic;
  let minutes = lastItem?.minutes ?? 0;
  for (let slot = 0; slot < limit; slot++) {
    const explore = slot % 4 === 3 || (changeSubject && slot === 0);
    const remaining = ranked.filter(({ item }) => !usedItems.has(item.id));
    let choices = remaining.filter(({ item }) => !usedSites.has(item.site));
    // Toward the end of a session fewer publishers may be left than slots.
    // Prefer a different publisher, but keep offering unseen articles.
    if (!choices.length) {
      usedSites.clear();
      choices = remaining;
    }
    if (!choices.length) break;
    if (slot === 0 && lastItem && choices.some((c) => c.item.site !== lastItem.site)) {
      choices = choices.filter((c) => c.item.site !== lastItem.site);
    }
    if (explore) {
      const novel = choices.filter(
        (c) => c.host.mean >= 0.4 && c.topic.mean >= 0.4 && !usedTopics.has(c.item.topic) && c.item.topic !== previous,
      );
      if (novel.length) choices = novel;
    }
    let high = -Infinity,
      winner = choices[0];
    for (const c of choices) {
      const overlap = [...c.title].filter((w) => usedWords.has(w)).length / Math.max(c.title.size, 1);
      const pacing = minutes >= 12 && c.item.minutes && c.item.minutes <= 7 ? 0.055 : 0;
      const base = explore ? 0.25 * c.value + 1.55 * c.uncertainty : c.value - 0.45 * c.uncertainty;
      const score =
        base +
        c.fresh +
        pacing -
        (previous === c.item.topic ? 0.14 : 0) -
        0.25 * overlap -
        (usedTopics.has(c.item.topic) ? 0.065 : 0);
      if (score > high) {
        high = score;
        winner = c;
      }
    }
    const { item, host, topic, shared, title } = winner;
    const reason =
      explore && !usedTopics.has(item.topic) && item.topic !== previous
        ? "A different direction"
        : host.mean > 0.55
          ? "A source you read"
          : shared > 0.06 || topic.mean > 0.53
            ? "Related to your reading"
            : "New to you";
    usedSites.add(item.site);
    usedItems.add(item.id);
    usedTopics.add(item.topic);
    for (const w of title) usedWords.add(w);
    previous = item.topic;
    minutes = item.minutes ?? 0;
    const evidence = improve && !explore ? (winner.origin ?? context.signals?.get(item.id)?.reason) : undefined;
    result.push({ ...item, reason: evidence || reason });
  }
  return result;
}
