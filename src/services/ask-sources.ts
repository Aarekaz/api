import type { Env } from "../types/env";
import { dayInZone, isDay, shiftDay } from "../utils/date";
import { searchStatement } from "./documents";
import { historyEvents } from "./history";
import { ideaThreads, type IdeaThread } from "./idea-threads";
import { semanticSearch } from "./semantic-index";

// Web sends keywords. For a full question, keep words such as "I" and
// "in" from counting as independent clues in unrelated passages.
const framing = new Set(
  ("a all an and about are at can could did do does find for from have how i in is it me my of on the to was " +
    "what when where which who why with write wrote written read highlight highlighted save saved show tell").split(" "),
);
const memoryFraming = new Set(
  ("day took photo photos picture pictures taken visited went place places trip reading that this these those " +
    "reading read book books article articles note notes journal wrote written").split(" "),
);
const memorySignal = /\b(day|took|photo|photos|picture|pictures|taken|visited|went|place|places|trip)\b/i;
const thinkingSignal = /\b(repeatedly|recurring|themes?|threads?|never written|haven['’]?t written|unwritten|keep highlighting|disagree|pushback|tension|contradict)\b/i;

function lookupTerms(q: string) {
  let words = q.toLowerCase().trim().split(/\s+/).filter(Boolean);
  if (/\?$|^(what|how|when|where|which|who|why|show|find|tell)\s/i.test(q)) {
    const topic = words.map((word) => word.replace(/^[“"(]+|[”"?!.,:;)]+$/g, ""))
      .filter((word) => word && !framing.has(word));
    if (topic.length) words = topic;
  }
  // "What are my highlights about X?" arrives as "highlights X" on web.
  if (words.length > 1 && /^(highlights|notes|passages|quotes)$/.test(words[0])) words.shift();
  return [...new Set(words)].slice(0, 8);
}

function memoryTerms(q: string) {
  const words = q.toLowerCase()
    .replace(/[“”"?!.,:;()]/g, " ")
    .split(/\s+/)
    .filter((word) => word.length > 1 && !framing.has(word) && !memoryFraming.has(word) && !/^\d{4}-\d{2}-\d{2}$/.test(word));
  return [...new Set(words)].slice(0, 8);
}

function zoneOffsetMs(tz: string, day: string): number {
  const probe = new Date(Date.parse(`${day}T05:00:00Z`));
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(probe);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  const localAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return localAsUtc - probe.getTime();
}

function dayWindow(day: string, shotAt?: string | null, tz?: string): { start: string; end: string } {
  const offsetMatch = shotAt?.match(/([+-])(\d{2}):(\d{2})$/);
  if (offsetMatch) {
    const sign = offsetMatch[1] === "-" ? -1 : 1;
    const offsetMs = sign * (Number(offsetMatch[2]) * 60 + Number(offsetMatch[3])) * 60_000;
    const startMs = Date.parse(`${day}T05:00:00Z`) - offsetMs;
    return { start: new Date(startMs).toISOString(), end: new Date(startMs + 86_400_000).toISOString() };
  }
  if (tz) {
    try {
      dayInZone(tz);
      const startMs = Date.parse(`${day}T05:00:00Z`) - zoneOffsetMs(tz, day);
      const nextDay = shiftDay(day, 1);
      const endMs = Date.parse(`${nextDay}T05:00:00Z`) - zoneOffsetMs(tz, nextDay);
      if (endMs > startMs) return { start: new Date(startMs).toISOString(), end: new Date(endMs).toISOString() };
    } catch {
      // Unknown time zone falls back to UTC calendar day.
    }
  }
  return { start: `${day}T00:00:00.000Z`, end: `${shiftDay(day, 1)}T00:00:00.000Z` };
}

// Unlike automatic recommendations, direct lookup can find something the
// owner disliked, a bookmark, or a note. Return only the matching part.
// Binding one JSON array keeps every search term literal, including % and _.
export async function askSources(env: Env, q: string, journal: boolean, tz?: string) {
  const terms = lookupTerms(q);
  const placePhotoTerms = memoryTerms(q);
  const explicitDates = [...new Set(q.match(/\b\d{4}-\d{2}-\d{2}\b/g) ?? [])].filter(isDay);
  const hasMemoryIntent = explicitDates.length > 0 || memorySignal.test(q);

  // One clue must be in the quote or note. A second may be in the
  // source title, but a title alone must never return every passage.
  const minimum = terms.length > 1 ? 2 : 1;
  const memoryMin = Math.min(placePhotoTerms.length, 2);
  const matches = (field: string) => `(SELECT count(*) FROM json_each(?1) WHERE instr(lower(${field}),value)>0)`;
  const context = matches("coalesce(text,'') || ' ' || coalesce(note,'') || ' ' || coalesce(title,'')");
  const excerpt = (value: unknown) => {
    const text = String(value ?? "");
    if (text.length <= 180) return text;
    const lower = text.toLowerCase();
    const offset = Math.min(...terms.map((term) => lower.indexOf(term)).filter((at) => at >= 0));
    const start = Number.isFinite(offset) ? Math.max(0, offset - 60) : 0;
    return (start ? "…" : "") + text.slice(start, start + 180) + (start + 180 < text.length ? "…" : "");
  };
  const args = JSON.stringify(terms);
  const memoryArgs = JSON.stringify(placePhotoTerms);

  const statements: D1PreparedStatement[] = [
    searchStatement(env, terms.join(" "), 12, { journal }),
    env.DB.prepare(
      `SELECT id,document_id,title,highlight_kind,
        CASE WHEN words >= thoughts THEN text ELSE note END AS text, thoughts>words AS annotation FROM (
      SELECT h.id,h.document_id,h.text,h.note,coalesce(d.title,b.title) AS title,h.created_at,
        coalesce(h.kind,'highlight') AS highlight_kind,${matches("h.text")} AS words,${matches("h.note")} AS thoughts
      FROM highlights h
      LEFT JOIN documents d ON h.document_id=d.id AND d.deleted_at IS NULL AND d.visibility!='locked'
        AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
        AND d.kind='link'
      LEFT JOIN books b ON h.document_id GLOB 'book:*' AND b.id=substr(h.document_id,6) AND b.deleted_at IS NULL
      WHERE h.deleted_at IS NULL AND (d.id IS NOT NULL OR b.id IS NOT NULL)
    ) WHERE words+thoughts>0 AND (?2=1 OR ${context}>=2)
      ORDER BY max(words,thoughts) DESC,created_at DESC,id LIMIT 8`,
    ).bind(args, minimum),
    env.DB.prepare(
      `SELECT id,title,site,excerpt FROM (
      SELECT d.id,d.title,l.site,coalesce(l.excerpt,'') AS excerpt,d.updated_at,
        ${matches("d.title || ' ' || coalesce(l.site,'') || ' ' || coalesce(l.excerpt,'')")} AS hits
      FROM links l JOIN documents d ON d.id=l.document_id
      WHERE d.kind='link' AND d.deleted_at IS NULL AND d.visibility!='locked'
        AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
    ) WHERE hits>=?2 ORDER BY hits DESC,updated_at DESC,id LIMIT 8`,
    ).bind(args, minimum),
    env.DB.prepare(
      `SELECT id,title,author,status FROM (
      SELECT id,title,author,status,updated_at,
        ${matches("coalesce(title,'') || ' ' || coalesce(author,'')")} AS hits
      FROM books
      WHERE deleted_at IS NULL
    ) WHERE hits>=?2 ORDER BY hits DESC,updated_at DESC,id LIMIT 6`,
    ).bind(args, minimum),
  ];

  if (placePhotoTerms.length > 0) {
    statements.push(
      env.DB.prepare(
        `SELECT id,title,location,description,shot_at,thumb_url FROM (
          SELECT id,title,location,description,shot_at,thumb_url,
            ${matches("coalesce(title,'') || ' ' || coalesce(location,'') || ' ' || coalesce(description,'') || ' ' || coalesce(shot_at,'') || ' ' || coalesce(camera,'') || ' ' || coalesce(lens,'')")} AS hits
          FROM photos
        ) WHERE hits>=?2 ORDER BY hits DESC, shot_at DESC, id DESC LIMIT 6`,
      ).bind(memoryArgs, memoryMin),
      env.DB.prepare(
        `SELECT name,city,last_day,visits FROM (
          SELECT coalesce(nullif(trim(place),''),nullif(trim(city),''),nullif(trim(address),'')) AS name,
            city,max(coalesce(local_date,substr(arrived_at,1,10))) AS last_day,count(*) AS visits,max(hits) AS best_hits
          FROM (
            SELECT place,city,address,country,local_date,arrived_at,
              ${matches("coalesce(place,'') || ' ' || coalesce(city,'') || ' ' || coalesce(address,'') || ' ' || coalesce(country,'')")} AS hits
            FROM visits
          ) WHERE hits>=?2 AND coalesce(nullif(trim(place),''),nullif(trim(city),''),nullif(trim(address),'')) IS NOT NULL
          GROUP BY name,city
        ) ORDER BY best_hits DESC, visits DESC, last_day DESC LIMIT 6`,
      ).bind(memoryArgs, memoryMin),
    );
  }

  const batchResults = await env.DB.batch<Record<string, unknown>>(statements);
  const semantic = env.AI
    ? await semanticSearch(env, q, { journal, limit: 16, minScore: 0.42 }).catch(() => null)
    : null;
  const [documents, marks, links, bookRows, photoRows, placeRows] = batchResults;
  const photos = (photoRows?.results ?? []).map((p) => ({
    id: Number(p.id),
    title: typeof p.title === "string" ? p.title : null,
    location: typeof p.location === "string" ? p.location : null,
    description: typeof p.description === "string" ? p.description : null,
    shot_at: typeof p.shot_at === "string" ? p.shot_at : null,
    thumb_url: typeof p.thumb_url === "string" ? p.thumb_url : null,
  }));
  const places = (placeRows?.results ?? []).map((p) => ({
    name: String(p.name),
    city: typeof p.city === "string" ? p.city : null,
    last_day: typeof p.last_day === "string" ? p.last_day : null,
    visits: Number(p.visits ?? 0),
  }));
  const results = documents.results.map(({ id, kind, title, folder, updated_at, happened_at, snippet }) => ({
    id: String(id),
    kind: String(kind),
    title: String(title ?? ""),
    folder: String(folder ?? ""),
    date: String(happened_at ?? updated_at ?? ""),
    snippet: String(snippet ?? ""),
  }));
  const highlights: {
    id: string;
    document_id: string;
    title: string;
    highlight_kind: string;
    text: string;
    annotation: boolean;
    stance?: string | null;
  }[] = marks.results.map((r) => ({
    id: String(r.id),
    document_id: String(r.document_id),
    title: String(r.title ?? ""),
    highlight_kind: String(r.highlight_kind ?? "highlight"),
    text: excerpt(r.text),
    annotation: !!r.annotation,
  }));
  const linkList = links.results.map((r) => ({
    id: String(r.id),
    title: String(r.title ?? ""),
    site: typeof r.site === "string" ? r.site : null,
    excerpt: excerpt(r.excerpt),
  }));
  const books = (bookRows?.results ?? []).map((b) => ({
    id: String(b.id),
    title: String(b.title ?? ""),
    author: typeof b.author === "string" ? b.author : null,
    status: String(b.status ?? "unread"),
  }));

  let semanticMatches = 0;
  if (semantic) {
    const seenDocs = new Set(results.map((r) => r.id));
    for (const doc of semantic.documents) {
      if (doc.kind === "journal" && !journal) continue;
      if (seenDocs.has(doc.id)) continue;
      seenDocs.add(doc.id);
      results.push({
        id: doc.id,
        kind: doc.kind,
        title: doc.title,
        folder: doc.folder,
        date: doc.date,
        snippet: doc.snippet,
      });
      semanticMatches += 1;
    }
    const seenMarks = new Set(highlights.map((h) => h.id));
    for (const hl of semantic.highlights) {
      if (seenMarks.has(hl.id)) continue;
      seenMarks.add(hl.id);
      highlights.push({
        id: hl.id,
        document_id: hl.document_id,
        title: hl.title,
        highlight_kind: hl.highlight_kind,
        text: hl.text,
        annotation: hl.annotation,
        stance: hl.stance ?? null,
      });
      semanticMatches += 1;
    }
    const seenLinks = new Set(linkList.map((l) => l.id));
    for (const link of semantic.links) {
      if (seenLinks.has(link.id)) continue;
      seenLinks.add(link.id);
      linkList.push({
        id: link.id,
        title: link.title,
        site: link.site,
        excerpt: link.excerpt,
      });
      semanticMatches += 1;
    }
    const seenBooks = new Set(books.map((b) => b.id));
    for (const book of semantic.books) {
      if (seenBooks.has(book.id)) continue;
      seenBooks.add(book.id);
      books.push({
        id: book.id,
        title: book.title,
        author: book.author,
        status: book.status,
      });
      semanticMatches += 1;
    }
  }

  const days: {
    date: string;
    label: string;
    items: {
      kind: string;
      id: string;
      title: string;
      at: string;
      ended_at: string | null;
      book_id: string | null;
      link_id: string | null;
    }[];
  }[] = [];

  if (hasMemoryIntent) {
    const candidates: { date: string; label: string; shotAt?: string | null }[] = [];
    const seenDates = new Set<string>();
    for (const date of explicitDates) {
      if (!seenDates.has(date)) {
        seenDates.add(date);
        candidates.push({ date, label: date });
      }
    }
    for (const photo of photos) {
      if (!photo.shot_at || !/^\d{4}-\d{2}-\d{2}/.test(photo.shot_at)) continue;
      const date = photo.shot_at.slice(0, 10);
      if (isDay(date) && !seenDates.has(date)) {
        seenDates.add(date);
        candidates.push({ date, label: photo.title?.trim() || date, shotAt: photo.shot_at });
      }
    }

    for (const candidate of candidates.slice(0, 2)) {
      const { start, end } = dayWindow(candidate.date, candidate.shotAt, tz);
      const [events, visitsResult] = await Promise.all([
        historyEvents(env, start, end, 40, null),
        env.DB.prepare(
          `SELECT id,place,city,address,arrived_at,departed_at FROM visits
           WHERE coalesce(local_date,substr(arrived_at,1,10)) = ?
           ORDER BY arrived_at ASC LIMIT 10`,
        ).bind(candidate.date).all<Record<string, unknown>>(),
      ]);

      const linkIds = [...new Set(events.filter((e) => e.kind === "highlight" && e.link_id).map((e) => e.link_id!))];
      const excludedLinks = new Set<string>();
      if (linkIds.length > 0) {
        const holes = linkIds.map(() => "?").join(",");
        const { results: restricted } = await env.DB.prepare(
          `SELECT id FROM documents WHERE id IN (${holes}) AND (visibility = 'locked' OR source GLOB 'trail:*' OR deleted_at IS NOT NULL)`,
        ).bind(...linkIds).all<{ id: string }>();
        for (const row of restricted) excludedLinks.add(row.id);
      }

      const items = events
        .filter((e) => (e.kind !== "journal" || journal) && !(e.kind === "highlight" && e.link_id && excludedLinks.has(e.link_id)))
        .map((e) => ({
          kind: e.kind,
          id: e.id,
          title: e.title,
          at: e.at,
          ended_at: e.ended_at,
          book_id: e.book_id,
          link_id: e.link_id,
        }));

      for (const v of visitsResult.results ?? []) {
        const label = [v.place, v.city, v.address].find((x): x is string => typeof x === "string" && x.trim().length > 0) ?? "Visit";
        items.push({
          kind: "visit",
          id: String(v.id),
          title: label,
          at: typeof v.arrived_at === "string" ? v.arrived_at : start,
          ended_at: typeof v.departed_at === "string" ? v.departed_at : null,
          book_id: null,
          link_id: null,
        });
      }

      days.push({ date: candidate.date, label: candidate.label, items });
    }
  }

  let threads: IdeaThread[] = [];
  if (thinkingSignal.test(q)) {
    const wantsUnwritten = /\b(never written|haven['’]?t written|unwritten)\b/i.test(q);
    const wantsTension = /\b(disagree|pushback|tension|contradict)\b/i.test(q);
    const found = await ideaThreads(env, {
      status: wantsUnwritten ? "unwritten" : "all",
      tension: wantsTension ? true : undefined,
      limit: 6,
      label: false,
    }).catch(() => null);
    if (found?.threads.length) {
      threads = found.threads;
      const seenMarks = new Set(highlights.map((h) => h.id));
      for (const thread of threads) {
        for (const p of thread.passages.slice(0, 3)) {
          if (seenMarks.has(p.id)) continue;
          seenMarks.add(p.id);
          highlights.push({
            id: p.id,
            document_id: p.document_id,
            title: p.title,
            highlight_kind: "highlight",
            text: p.text,
            annotation: Boolean(p.note),
            stance: p.stance,
          });
        }
      }
    }
  }

  return {
    results,
    highlights,
    links: linkList,
    books,
    photos,
    places,
    days,
    ...(threads.length ? { threads } : {}),
    semantic_matches: semanticMatches,
  };
}
