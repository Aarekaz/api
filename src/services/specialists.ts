import type { Env } from "../types/env";
import { DocumentError } from "./documents";
import { ulid } from "./documents-core";
import { ideaThreads } from "./idea-threads";
import {
  cancelActionPlan,
  executeActionPlan,
  getActionPlan,
  saveActionPlan,
  undoActionPlan,
  type AgentActionPlan,
  type AgentActionStep,
  type AgentOpenTarget,
} from "./os-actions";
import { batchNamePlaces, unnamedClusters } from "./places-v2";

// Quiet background specialist agents:
// - Zero LLM tokens on cron ticks (pure SQL, statistics, and existing embeddings).
// - Silent by default: emit nothing when below high-signal thresholds.
// - Respect dismissal snoozes; auto-expire when resolved elsewhere.
// - Money proposals never print exact dollar amounts and stay opt-in (?money=1).
// - Every mutating proposal reuses agent_action_plans for preview, confirm, and undo.

export const SPECIALISTS = [
  "inbox_decay",
  "places_unnamed",
  "idea_threads",
  "body_baseline",
  "money_baseline",
] as const;

export type SpecialistName = (typeof SPECIALISTS)[number];
export type ProposalStatus = "pending" | "acted" | "dismissed" | "expired" | "undone";

const RUN_THROTTLE_MS = 6 * 60 * 60 * 1000;
const DAY_MS = 86_400_000;

const SNOOZE_DAYS: Record<SpecialistName, number> = {
  inbox_decay: 14,
  places_unnamed: 30,
  idea_threads: 21,
  body_baseline: 7,
  money_baseline: 30,
};

export interface SpecialistProposal {
  id: string;
  specialist: SpecialistName;
  fingerprint: string;
  priority: number;
  title: string;
  detail: string;
  scope_label: string;
  space: string;
  plan_id: string | null;
  plan: AgentActionPlan | null;
  payload: Record<string, unknown> | null;
  open_target: AgentOpenTarget | null;
  status: ProposalStatus;
  created_at: string;
  updated_at: string;
  acted_at: string | null;
  dismissed_at: string | null;
  snooze_until: string | null;
}

export interface SpecialistOutcome {
  specialist: SpecialistName;
  pending: number;
  acted: number;
  dismissed: number;
  undone: number;
  expired: number;
  acceptance_rate: number | null;
  last_run_at: string | null;
  last_status: string | null;
}

interface Candidate {
  specialist: SpecialistName;
  fingerprint: string;
  priority: number;
  title: string;
  detail: string;
  scope_label: string;
  space: string;
  payload?: Record<string, unknown>;
  open_target?: AgentOpenTarget;
  createPlan?: () => Promise<AgentActionPlan>;
  baseline?: Record<string, unknown>;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function avg(values: number[]): number {
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function parseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function parseOpenTarget(raw: unknown): AgentOpenTarget | null {
  const obj = parseJsonObject(raw);
  if (!obj || typeof obj.space !== "string" || typeof obj.label !== "string") return null;
  return {
    space: obj.space,
    label: obj.label,
    ...(typeof obj.item_id === "string" ? { item_id: obj.item_id } : {}),
    ...(typeof obj.date === "string" ? { date: obj.date } : {}),
  };
}

// ---- 5 Independent Zero-LLM-Token Detectors ----

async function detectInboxDecay(env: Env, nowMs: number): Promise<Candidate | null> {
  const cutoff = new Date(nowMs - 45 * DAY_MS).toISOString();
  const { results } = await env.DB.prepare(
    `SELECT d.id, d.title, l.site, d.created_at
     FROM links l
     JOIN documents d ON d.id = l.document_id
     LEFT JOIN link_reading r ON r.document_id = l.document_id
     WHERE d.kind = 'link'
       AND d.deleted_at IS NULL
       AND d.visibility != 'locked'
       AND (d.source IS NULL OR d.source NOT GLOB 'trail:*')
       AND l.read_at IS NULL
       AND d.created_at <= ?
       AND json_extract(d.frontmatter_json, '$.starred_at') IS NULL
       AND coalesce(r.progress, 0) < 0.05
       AND NOT EXISTS (
         SELECT 1 FROM highlights h WHERE h.document_id = d.id AND h.deleted_at IS NULL
       )
     ORDER BY d.created_at ASC
     LIMIT 6`,
  ).bind(cutoff).all<{ id: string; title: string; site: string | null; created_at: string }>();

  const rows = results ?? [];
  if (rows.length < 3) return null;

  const ages = rows.map((r) => Math.max(0, Math.floor((nowMs - Date.parse(r.created_at)) / DAY_MS)));
  const minAge = Math.min(...ages);
  const maxAge = Math.max(...ages);
  const sortedIds = rows.map((r) => r.id).sort();
  const fingerprint = sortedIds.join(",").slice(0, 180);

  return {
    specialist: "inbox_decay",
    fingerprint,
    priority: 60,
    title: `Archive ${rows.length} untouched Inbox links`,
    detail: `Saved ${minAge === maxAge ? `${minAge}` : `${minAge}–${maxAge}`} days ago with no highlights or progress.`,
    scope_label: "Private · Reversible",
    space: "inbox",
    open_target: { space: "inbox", label: "Open Inbox" },
    createPlan: async () => {
      const steps: AgentActionStep[] = rows.map((r) => ({
        id: ulid(nowMs),
        tool: "update_link",
        space: "inbox",
        title: `Archive “${(r.title || r.site || "Saved link").slice(0, 64)}”`,
        detail: [r.site ?? "", `${Math.max(0, Math.floor((nowMs - Date.parse(r.created_at)) / DAY_MS))}d untouched`].filter(Boolean).join(" · "),
        scope_label: "Private · Reversible",
        reversible: true,
        args: { id: r.id, read: true },
        status: "proposed",
        open_target: { space: "inbox", item_id: r.id, label: "Open link" },
      }));
      return saveActionPlan(
        env,
        { prompt: "Quiet specialist: Archive untouched Inbox links", model: "specialist:inbox_decay", steps },
        new Date(nowMs),
      );
    },
  };
}

async function detectUnnamedPlaces(env: Env): Promise<Candidate | null> {
  const clusters = await unnamedClusters(env);
  const top = clusters.find((c) => c.total_visits >= 5 || c.total_minutes >= 180);
  if (!top) return null;

  const hours = Math.round(top.total_minutes / 60);
  const firstYear = top.first.slice(0, 4);
  const lastYear = top.last.slice(0, 4);
  const span = firstYear === lastYear ? firstYear : `${firstYear}–${lastYear}`;
  const locationHint = top.sample_label || (top.city ? `${top.city}` : `${top.lat.toFixed(3)}, ${top.lng.toFixed(3)}`);
  const fingerprint = `${top.lead_key}:${Math.floor(top.total_visits / 5)}`;

  return {
    specialist: "places_unnamed",
    fingerprint,
    priority: 70,
    title: top.city ? `Name frequent spot in ${top.city}` : `Name ${top.total_visits}-visit unnamed spot`,
    detail: `${top.total_visits} visits (${hours} h) near ${locationHint}, ${span}.`,
    scope_label: "Private · Reversible",
    space: "places",
    payload: {
      cluster_id: top.cluster_id,
      lead_key: top.lead_key,
      keys: top.keys,
      lat: top.lat,
      lng: top.lng,
      total_visits: top.total_visits,
      total_minutes: top.total_minutes,
      sample_label: top.sample_label,
      city: top.city,
      country: top.country,
    },
    open_target: { space: "places", label: "Open Places" },
  };
}

async function detectIdeaThreads(env: Env, nowMs: number): Promise<Candidate | null> {
  const found = await ideaThreads(env, { status: "unwritten", limit: 6, label: false });
  const eligible = found.threads
    .filter((t) => t.source_count >= 2 && t.passage_count >= 3)
    .sort((a, b) => {
      if (a.has_tension !== b.has_tension) return a.has_tension ? -1 : 1;
      const scoreA = a.source_count * 2 + a.passage_count;
      const scoreB = b.source_count * 2 + b.passage_count;
      return scoreB - scoreA;
    });
  const top = eligible[0];
  if (!top) return null;

  const tension = top.has_tension ? " · tension" : "";
  const fingerprint = `${top.id}:${top.passage_count}`;

  return {
    specialist: "idea_threads",
    fingerprint,
    priority: 80,
    title: `Draft “${top.title}”`,
    detail: `${top.passage_count} passages across ${top.source_count} sources, unwritten${tension}.`,
    scope_label: "Private · Reversible",
    space: "writing",
    open_target: { space: "writing", label: "Open Writing" },
    createPlan: async () => {
      const step: AgentActionStep = {
        id: ulid(nowMs),
        tool: "create_draft",
        space: "writing",
        title: `Create draft: “${top.title}”`,
        detail: `Private starter attaching ${top.passages.length} passages${tension}.`,
        scope_label: "Private · Reversible",
        reversible: true,
        args: {
          title: top.title,
          body: `${top.question}\n`,
          source_highlight_ids: top.passages.slice(0, 12).map((p) => p.id),
        },
        status: "proposed",
        open_target: { space: "writing", label: `Open draft “${top.title}”` },
      };
      return saveActionPlan(
        env,
        { prompt: `Quiet specialist: Start draft for “${top.title}”`, model: "specialist:idea_threads", steps: [step] },
        new Date(nowMs),
      );
    },
  };
}

interface DayMetric {
  day: string;
  recovery: number | null;
  hrv: number | null;
  rhr: number | null;
  sleepMin: number | null;
}

async function detectBodyBaseline(env: Env, nowMs: number): Promise<Candidate | null> {
  const sinceIso = new Date(nowMs - 36 * DAY_MS).toISOString();
  const sinceDay = new Date(nowMs - 36 * DAY_MS).toISOString().slice(0, 10);

  const [whoopRec, whoopSleep, appleDaily] = await Promise.all([
    env.DB.prepare(
      `SELECT substr(upstream_updated_at, 1, 10) AS day, recovery_score, resting_heart_rate, hrv_rmssd_milliseconds
       FROM whoop_recoveries
       WHERE deleted_at IS NULL AND upstream_updated_at >= ?
       ORDER BY upstream_updated_at ASC`,
    ).bind(sinceIso).all<{ day: string; recovery_score: number | null; resting_heart_rate: number | null; hrv_rmssd_milliseconds: number | null }>().catch(() => ({ results: [] })),
    env.DB.prepare(
      `SELECT substr(end_at, 1, 10) AS day,
              (coalesce(stage_light_milliseconds,0) + coalesce(stage_slow_wave_milliseconds,0) + coalesce(stage_rem_milliseconds,0)) / 60000.0 AS sleep_min
       FROM whoop_sleeps
       WHERE deleted_at IS NULL AND coalesce(nap, 0) = 0 AND end_at >= ?
       ORDER BY end_at ASC`,
    ).bind(sinceIso).all<{ day: string; sleep_min: number | null }>().catch(() => ({ results: [] })),
    env.DB.prepare(
      `SELECT date AS day, resting_heart_rate, hrv_avg, sleep_duration_minutes
       FROM apple_health_daily
       WHERE date >= ?
       ORDER BY date ASC`,
    ).bind(sinceDay).all<{ day: string; resting_heart_rate: number | null; hrv_avg: number | null; sleep_duration_minutes: number | null }>().catch(() => ({ results: [] })),
  ]);

  const byDay = new Map<string, DayMetric>();
  const touch = (day: string): DayMetric => {
    const existing = byDay.get(day);
    if (existing) return existing;
    const created: DayMetric = { day, recovery: null, hrv: null, rhr: null, sleepMin: null };
    byDay.set(day, created);
    return created;
  };
  for (const r of whoopRec.results ?? []) {
    const m = touch(r.day);
    if (typeof r.recovery_score === "number") m.recovery = r.recovery_score;
    if (typeof r.hrv_rmssd_milliseconds === "number") m.hrv = r.hrv_rmssd_milliseconds;
    if (typeof r.resting_heart_rate === "number") m.rhr = r.resting_heart_rate;
  }
  for (const s of whoopSleep.results ?? []) {
    const m = touch(s.day);
    if (typeof s.sleep_min === "number" && s.sleep_min > 60) m.sleepMin = s.sleep_min;
  }
  for (const a of appleDaily.results ?? []) {
    const m = touch(a.day);
    if (m.hrv === null && typeof a.hrv_avg === "number") m.hrv = a.hrv_avg;
    if (m.rhr === null && typeof a.resting_heart_rate === "number") m.rhr = a.resting_heart_rate;
    if (m.sleepMin === null && typeof a.sleep_duration_minutes === "number" && a.sleep_duration_minutes > 60) {
      m.sleepMin = a.sleep_duration_minutes;
    }
  }

  const recentCutoff = new Date(nowMs - 5 * DAY_MS).toISOString().slice(0, 10);
  const baseStart = new Date(nowMs - 32 * DAY_MS).toISOString().slice(0, 10);
  const baseEnd = new Date(nowMs - 3 * DAY_MS).toISOString().slice(0, 10);

  const sorted = [...byDay.values()].sort((a, b) => a.day.localeCompare(b.day));
  const baselineRows = sorted.filter((d) => d.day >= baseStart && d.day < baseEnd);
  const recentRows = sorted.filter((d) => d.day >= recentCutoff).slice(-3);
  if (baselineRows.length < 10 || recentRows.length < 3) return null;

  const triggered: { metric: string; label: string; baseline: number; recent: number }[] = [];

  const check = (
    metric: string,
    key: "recovery" | "hrv" | "rhr" | "sleepMin",
    fn: (baseMed: number, recAvg: number) => string | null,
  ) => {
    const baseVals = baselineRows.map((d) => d[key]).filter((v): v is number => v !== null);
    const recVals = recentRows.map((d) => d[key]).filter((v): v is number => v !== null);
    if (baseVals.length < 10 || recVals.length < 3) return;
    const baseMed = median(baseVals);
    const recAvg = avg(recVals);
    const label = fn(baseMed, recAvg);
    if (label) triggered.push({ metric, label, baseline: Math.round(baseMed), recent: Math.round(recAvg) });
  };

  check("recovery", "recovery", (b, r) => (r <= b - 15 ? `Recovery ${Math.round(r)}% vs ${Math.round(b)}% baseline` : null));
  check("hrv", "hrv", (b, r) => (b > 0 && r <= b * 0.82 ? `HRV ${Math.round(r)} ms vs ${Math.round(b)} ms baseline` : null));
  check("rhr", "rhr", (b, r) => (r >= b + 4 ? `RHR ${Math.round(r)} bpm vs ${Math.round(b)} bpm baseline` : null));
  check("sleep", "sleepMin", (b, r) => {
    if (r > b - 45) return null;
    const diff = Math.round(b - r);
    return `Sleep down ${diff} min vs baseline`;
  });

  if (triggered.length === 0) return null;

  const weekBucket = Math.floor(nowMs / (7 * DAY_MS));
  const fingerprint = `${weekBucket}:${triggered.map((t) => t.metric).sort().join(",")}`;

  return {
    specialist: "body_baseline",
    fingerprint,
    priority: 90,
    title: "3-day shift vs your baseline",
    detail: triggered.map((t) => t.label).join(" · "),
    scope_label: "Private · Advisory",
    space: "body",
    payload: { metrics: triggered },
    open_target: { space: "body", label: "Open Body" },
  };
}

interface MoneySnapshot {
  savingsRatePct: number;
  spendingRatioPct: number;
  allocationRatioPct: number;
}

async function detectMoneyBaseline(env: Env, nowMs: number, previousBaseline: Record<string, unknown> | null): Promise<Candidate | null> {
  const row = await env.DB.prepare(
    "SELECT budget_json, updated_at FROM finance_plan WHERE id = 1",
  ).first<{ budget_json: string | null; updated_at: string | null }>().catch(() => null);
  if (!row || !row.budget_json) return null;

  const budget = parseJsonObject(row.budget_json);
  if (!budget) return null;

  const income = typeof budget.monthly_gross_income === "number" && budget.monthly_gross_income > 0
    ? budget.monthly_gross_income
    : 0;
  const items = Array.isArray(budget.items) ? (budget.items as Record<string, unknown>[]) : [];
  const totalItems = items.reduce((sum, item) => sum + (typeof item.amount === "number" ? item.amount : 0), 0);
  const spendingItems = items
    .filter((item) => item.kind === "spending")
    .reduce((sum, item) => sum + (typeof item.amount === "number" ? item.amount : 0), 0);
  const retirementPct = typeof budget.retirement_401k_percent === "number" ? budget.retirement_401k_percent : 0;
  const hsaMonthly = typeof budget.hsa_monthly === "number" ? budget.hsa_monthly : 0;
  const invMonthly = typeof budget.investment_monthly === "number" ? budget.investment_monthly : 0;
  const hysaMonthly = typeof budget.hysa_monthly === "number" ? budget.hysa_monthly : 0;
  const savingsMonthly = (income * retirementPct) / 100 + hsaMonthly + invMonthly + hysaMonthly;

  const snapshot: MoneySnapshot = income > 0
    ? {
        savingsRatePct: Math.round((savingsMonthly / income) * 100),
        spendingRatioPct: Math.round((spendingItems / income) * 100),
        allocationRatioPct: Math.round(((totalItems + savingsMonthly) / income) * 100),
      }
    : { savingsRatePct: 0, spendingRatioPct: 0, allocationRatioPct: 0 };

  const baseline = snapshot as unknown as Record<string, unknown>;
  const ageDays = row.updated_at && Number.isFinite(Date.parse(row.updated_at))
    ? Math.floor((nowMs - Date.parse(row.updated_at)) / DAY_MS)
    : 0;

  // Never include raw dollar amounts or `$` symbols in title/detail!
  if (income > 0 && snapshot.allocationRatioPct > 102) {
    const overPct = snapshot.allocationRatioPct - 100;
    return {
      specialist: "money_baseline",
      fingerprint: `over:${Math.floor(overPct / 5)}`,
      priority: 55,
      title: `Monthly allocations exceed income by ${overPct}%`,
      detail: "Review your budget splits in Money. No numbers are shared outside Money.",
      scope_label: "Private · Advisory",
      space: "money",
      open_target: { space: "money", label: "Open Money" },
      baseline,
    };
  }

  if (previousBaseline && typeof previousBaseline.savingsRatePct === "number" && typeof previousBaseline.spendingRatioPct === "number") {
    const savingsShift = Math.abs(snapshot.savingsRatePct - previousBaseline.savingsRatePct);
    const spendingShift = Math.abs(snapshot.spendingRatioPct - previousBaseline.spendingRatioPct);
    if (savingsShift >= 10 || spendingShift >= 10) {
      const part = savingsShift >= spendingShift
        ? `Savings rate shifted ${snapshot.savingsRatePct >= previousBaseline.savingsRatePct ? "+" : ""}${snapshot.savingsRatePct - previousBaseline.savingsRatePct} pts`
        : `Spending share shifted ${snapshot.spendingRatioPct >= previousBaseline.spendingRatioPct ? "+" : ""}${snapshot.spendingRatioPct - previousBaseline.spendingRatioPct} pts`;
      return {
        specialist: "money_baseline",
        fingerprint: `shift:${snapshot.savingsRatePct}:${snapshot.spendingRatioPct}`,
        priority: 55,
        title: "Budget ratio changed vs baseline",
        detail: `${part} since your last baseline snapshot.`,
        scope_label: "Private · Advisory",
        space: "money",
        open_target: { space: "money", label: "Open Money" },
        baseline,
      };
    }
  }

  if (ageDays >= 90) {
    const bucket = Math.floor(ageDays / 30);
    return {
      specialist: "money_baseline",
      fingerprint: `stale:${bucket}`,
      priority: 55,
      title: `Money plan unreviewed for ${ageDays} days`,
      detail: "Check whether your budget ratios and savings targets still match this quarter.",
      scope_label: "Private · Advisory",
      space: "money",
      open_target: { space: "money", label: "Open Money" },
      baseline,
    };
  }

  return null;
}

// ---- Scheduler & Lifecycle ----

async function expirePendingFor(env: Env, specialist: SpecialistName, keepFingerprint: string | null, nowIso: string): Promise<void> {
  const { results } = await env.DB.prepare(
    "SELECT id, fingerprint, plan_id FROM specialist_proposals WHERE specialist = ? AND status = 'pending'",
  ).bind(specialist).all<{ id: string; fingerprint: string; plan_id: string | null }>();

  for (const row of results ?? []) {
    if (keepFingerprint && row.fingerprint === keepFingerprint) continue;
    await env.DB.prepare(
      "UPDATE specialist_proposals SET status = 'expired', updated_at = ? WHERE id = ?",
    ).bind(nowIso, row.id).run();
    if (row.plan_id) {
      await cancelActionPlan(env, row.plan_id).catch(() => undefined);
    }
  }
}

export async function maybeRunSpecialists(
  env: Env,
  nowMs = Date.now(),
  options: { force?: boolean; tz?: string } = {},
): Promise<{ skipped: boolean; results: Record<string, string> }> {
  if (!options.force) {
    const latest = await env.DB.prepare("SELECT MAX(last_run_at) AS last FROM specialist_runs")
      .first<{ last: string | null }>()
      .catch(() => null);
    if (latest?.last && Number.isFinite(Date.parse(latest.last))) {
      if (nowMs - Date.parse(latest.last) < RUN_THROTTLE_MS) {
        return { skipped: true, results: {} };
      }
    }
  }

  const nowIso = new Date(nowMs).toISOString();
  const prevRuns = await env.DB.prepare("SELECT specialist, baseline_json FROM specialist_runs")
    .all<{ specialist: string; baseline_json: string | null }>()
    .catch(() => ({ results: [] }));
  const baselineMap = new Map<string, Record<string, unknown> | null>(
    (prevRuns.results ?? []).map((r) => [r.specialist, parseJsonObject(r.baseline_json)]),
  );

  const detectors: Record<SpecialistName, () => Promise<Candidate | null>> = {
    inbox_decay: () => detectInboxDecay(env, nowMs),
    places_unnamed: () => detectUnnamedPlaces(env),
    idea_threads: () => detectIdeaThreads(env, nowMs),
    body_baseline: () => detectBodyBaseline(env, nowMs),
    money_baseline: () => detectMoneyBaseline(env, nowMs, baselineMap.get("money_baseline") ?? null),
  };

  const results: Record<string, string> = {};
  for (const specialist of SPECIALISTS) {
    try {
      const candidate = await detectors[specialist]();
      if (!candidate) {
        await expirePendingFor(env, specialist, null, nowIso);
        await env.DB.prepare(
          `INSERT INTO specialist_runs (specialist, last_run_at, last_signal_at, last_status, baseline_json, detail)
           VALUES (?, ?, NULL, 'silent', ?, NULL)
           ON CONFLICT(specialist) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = 'silent', detail = NULL`,
        ).bind(specialist, nowIso, baselineMap.get(specialist) ? JSON.stringify(baselineMap.get(specialist)) : null).run();
        results[specialist] = "silent";
        continue;
      }

      const baselineJson = candidate.baseline ? JSON.stringify(candidate.baseline) : (baselineMap.get(specialist) ? JSON.stringify(baselineMap.get(specialist)) : null);

      const existingPending = await env.DB.prepare(
        "SELECT id FROM specialist_proposals WHERE specialist = ? AND fingerprint = ? AND status = 'pending' LIMIT 1",
      ).bind(specialist, candidate.fingerprint).first<{ id: string }>();

      if (existingPending) {
        await env.DB.prepare(
          "UPDATE specialist_proposals SET title = ?, detail = ?, updated_at = ? WHERE id = ?",
        ).bind(candidate.title, candidate.detail, nowIso, existingPending.id).run();
        await env.DB.prepare(
          `INSERT INTO specialist_runs (specialist, last_run_at, last_signal_at, last_status, baseline_json, detail)
           VALUES (?, ?, ?, 'proposed', ?, ?)
           ON CONFLICT(specialist) DO UPDATE SET last_run_at = excluded.last_run_at, last_signal_at = excluded.last_signal_at, last_status = 'proposed', baseline_json = COALESCE(excluded.baseline_json, specialist_runs.baseline_json), detail = excluded.detail`,
        ).bind(specialist, nowIso, nowIso, baselineJson, candidate.title).run();
        results[specialist] = "pending";
        continue;
      }

      const snoozed = await env.DB.prepare(
        `SELECT id FROM specialist_proposals
         WHERE specialist = ? AND fingerprint = ? AND status = 'dismissed' AND snooze_until IS NOT NULL AND snooze_until > ?
         LIMIT 1`,
      ).bind(specialist, candidate.fingerprint, nowIso).first<{ id: string }>();

      if (snoozed) {
        await expirePendingFor(env, specialist, null, nowIso);
        await env.DB.prepare(
          `INSERT INTO specialist_runs (specialist, last_run_at, last_signal_at, last_status, baseline_json, detail)
           VALUES (?, ?, ?, 'silent', ?, 'snoozed')
           ON CONFLICT(specialist) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = 'silent', baseline_json = COALESCE(excluded.baseline_json, specialist_runs.baseline_json), detail = 'snoozed'`,
        ).bind(specialist, nowIso, nowIso, baselineJson).run();
        results[specialist] = "snoozed";
        continue;
      }

      await expirePendingFor(env, specialist, candidate.fingerprint, nowIso);
      const plan = candidate.createPlan ? await candidate.createPlan() : null;
      const proposalId = ulid(nowMs);
      await env.DB.prepare(
        `INSERT INTO specialist_proposals (
           id, specialist, fingerprint, priority, title, detail, scope_label, space,
           plan_id, payload_json, open_target_json, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      ).bind(
        proposalId,
        specialist,
        candidate.fingerprint,
        candidate.priority,
        candidate.title,
        candidate.detail,
        candidate.scope_label,
        candidate.space,
        plan?.id ?? null,
        candidate.payload ? JSON.stringify(candidate.payload) : null,
        candidate.open_target ? JSON.stringify(candidate.open_target) : null,
        nowIso,
        nowIso,
      ).run();

      await env.DB.prepare(
        `INSERT INTO specialist_runs (specialist, last_run_at, last_signal_at, last_status, baseline_json, detail)
         VALUES (?, ?, ?, 'proposed', ?, ?)
         ON CONFLICT(specialist) DO UPDATE SET last_run_at = excluded.last_run_at, last_signal_at = excluded.last_signal_at, last_status = 'proposed', baseline_json = COALESCE(excluded.baseline_json, specialist_runs.baseline_json), detail = excluded.detail`,
      ).bind(specialist, nowIso, nowIso, baselineJson, candidate.title).run();

      results[specialist] = "proposed";
    } catch (err) {
      const msg = err instanceof Error ? err.message.slice(0, 200) : "error";
      await env.DB.prepare(
        `INSERT INTO specialist_runs (specialist, last_run_at, last_signal_at, last_status, baseline_json, detail)
         VALUES (?, ?, NULL, 'error', NULL, ?)
         ON CONFLICT(specialist) DO UPDATE SET last_run_at = excluded.last_run_at, last_status = 'error', detail = excluded.detail`,
      ).bind(specialist, nowIso, msg).run().catch(() => undefined);
      results[specialist] = `error: ${msg}`;
    }
  }

  return { skipped: false, results };
}

async function presentProposalRow(env: Env, row: Record<string, unknown>): Promise<SpecialistProposal> {
  const planId = typeof row.plan_id === "string" ? row.plan_id : null;
  const plan = planId ? await getActionPlan(env, planId) : null;
  const rawPayload = parseJsonObject(row.payload_json);
  // Strip server-only previous_names snapshot from client responses.
  let payload: Record<string, unknown> | null = rawPayload;
  if (rawPayload && "previous_names" in rawPayload) {
    const { previous_names: _prev, ...rest } = rawPayload;
    payload = rest;
  }
  return {
    id: String(row.id),
    specialist: String(row.specialist) as SpecialistName,
    fingerprint: String(row.fingerprint),
    priority: Number(row.priority ?? 50),
    title: String(row.title),
    detail: String(row.detail),
    scope_label: String(row.scope_label),
    space: String(row.space),
    plan_id: planId,
    plan,
    payload,
    open_target: parseOpenTarget(row.open_target_json),
    status: String(row.status) as ProposalStatus,
    created_at: String(row.created_at),
    updated_at: String(row.updated_at),
    acted_at: typeof row.acted_at === "string" ? row.acted_at : null,
    dismissed_at: typeof row.dismissed_at === "string" ? row.dismissed_at : null,
    snooze_until: typeof row.snooze_until === "string" ? row.snooze_until : null,
  };
}

export async function listSpecialistProposals(
  env: Env,
  options: { includeMoney?: boolean } = {},
): Promise<{ proposals: SpecialistProposal[]; outcomes: SpecialistOutcome[]; last_run_at: string | null }> {
  const where = options.includeMoney ? "status = 'pending'" : "status = 'pending' AND specialist != 'money_baseline'";
  const [pendingRes, countsRes, runsRes] = await Promise.all([
    env.DB.prepare(`SELECT * FROM specialist_proposals WHERE ${where} ORDER BY priority DESC, created_at DESC LIMIT 20`).all<Record<string, unknown>>(),
    env.DB.prepare("SELECT specialist, status, count(*) AS n FROM specialist_proposals GROUP BY specialist, status").all<{ specialist: string; status: string; n: number }>(),
    env.DB.prepare("SELECT specialist, last_run_at, last_status FROM specialist_runs").all<{ specialist: string; last_run_at: string; last_status: string }>(),
  ]);

  const proposals = await Promise.all((pendingRes.results ?? []).map((r) => presentProposalRow(env, r)));
  const countMap = new Map<string, Record<ProposalStatus, number>>();
  for (const s of SPECIALISTS) {
    countMap.set(s, { pending: 0, acted: 0, dismissed: 0, undone: 0, expired: 0 });
  }
  for (const row of countsRes.results ?? []) {
    const bucket = countMap.get(row.specialist);
    if (bucket && row.status in bucket) bucket[row.status as ProposalStatus] = Number(row.n ?? 0);
  }
  const runMap = new Map((runsRes.results ?? []).map((r) => [r.specialist, r]));

  const outcomes: SpecialistOutcome[] = SPECIALISTS
    .filter((s) => options.includeMoney || s !== "money_baseline")
    .map((s) => {
      const c = countMap.get(s)!;
      const run = runMap.get(s);
      const decided = c.acted + c.dismissed;
      return {
        specialist: s,
        ...c,
        acceptance_rate: decided > 0 ? Math.round((c.acted / decided) * 100) / 100 : null,
        last_run_at: run?.last_run_at ?? null,
        last_status: run?.last_status ?? null,
      };
    });

  const lastRunAt = (runsRes.results ?? []).map((r) => r.last_run_at).sort().at(-1) ?? null;
  return { proposals, outcomes, last_run_at: lastRunAt };
}

async function loadProposalRow(env: Env, id: string): Promise<Record<string, unknown>> {
  const row = await env.DB.prepare("SELECT * FROM specialist_proposals WHERE id = ?").bind(id).first<Record<string, unknown>>();
  if (!row) throw new DocumentError("Proposal not found", 404);
  return row;
}

export async function actOnProposal(
  env: Env,
  id: string,
  input: { step_ids?: string[]; name?: string; kind?: string; privacy?: string } = {},
  now = new Date(),
): Promise<{ proposal: SpecialistProposal; plan: AgentActionPlan | null; affected_spaces: string[]; can_undo: boolean }> {
  const row = await loadProposalRow(env, id);
  if (row.status !== "pending") {
    throw new DocumentError(`Proposal is already ${String(row.status)}`, 409);
  }
  const specialist = String(row.specialist) as SpecialistName;
  const nowIso = now.toISOString();
  let planId = typeof row.plan_id === "string" ? row.plan_id : null;
  let plan: AgentActionPlan | null = null;
  let affectedSpaces: string[] = [String(row.space)];
  let canUndo = false;

  if (planId) {
    const exec = await executeActionPlan(env, planId, input.step_ids, now);
    plan = exec.plan;
    affectedSpaces = exec.affected_spaces.length ? exec.affected_spaces : affectedSpaces;
    canUndo = exec.can_undo;
  } else if (specialist === "places_unnamed") {
    const cleanName = input.name?.trim();
    if (!cleanName) throw new DocumentError("A place name is required", 400);
    const payload = parseJsonObject(row.payload_json) ?? {};
    const keys = Array.isArray(payload.keys) ? payload.keys.filter((k): k is string => typeof k === "string") : [];
    const lat = Number(payload.lat);
    const lng = Number(payload.lng);
    const city = typeof payload.city === "string" ? payload.city : null;
    const country = typeof payload.country === "string" ? payload.country : null;

    const createdPlan = await saveActionPlan(
      env,
      {
        prompt: `Name frequent spot “${cleanName}”`,
        model: "specialist:places_unnamed",
        steps: [
          {
            id: ulid(now.getTime()),
            tool: "save_or_rename_place",
            space: "places",
            title: `Save place “${cleanName}”`,
            detail: `${keys.length} grouped map keys`,
            scope_label: "Private · Reversible",
            reversible: true,
            args: {
              name: cleanName,
              kind: input.kind ?? "other",
              privacy: input.privacy ?? "normal",
              latitude: lat,
              longitude: lng,
              radius_m: 120,
            },
            status: "proposed",
          },
        ],
      },
      now,
    );
    const exec = await executeActionPlan(env, createdPlan.id, undefined, now);
    const named = keys.length
      ? await batchNamePlaces(env, { keys, name: cleanName, city, country }, now)
      : { updated: 0, previous: [] as Record<string, unknown>[] };

    const nextPayload = { ...payload, named_keys: keys, previous_names: named.previous };
    await env.DB.prepare("UPDATE specialist_proposals SET plan_id = ?, payload_json = ? WHERE id = ?")
      .bind(createdPlan.id, JSON.stringify(nextPayload), id).run();
    planId = createdPlan.id;
    plan = exec.plan;
    affectedSpaces = ["places"];
    canUndo = true;
  }

  await env.DB.prepare(
    "UPDATE specialist_proposals SET status = 'acted', acted_at = ?, updated_at = ?, plan_id = ? WHERE id = ?",
  ).bind(nowIso, nowIso, planId, id).run();

  const updated = await loadProposalRow(env, id);
  return {
    proposal: await presentProposalRow(env, updated),
    plan,
    affected_spaces: affectedSpaces,
    can_undo: canUndo,
  };
}

export async function dismissProposal(
  env: Env,
  id: string,
  now = new Date(),
): Promise<{ proposal: SpecialistProposal }> {
  const row = await loadProposalRow(env, id);
  if (row.status !== "pending") {
    throw new DocumentError(`Proposal is already ${String(row.status)}`, 409);
  }
  const specialist = String(row.specialist) as SpecialistName;
  const snoozeDays = SNOOZE_DAYS[specialist] ?? 14;
  const nowIso = now.toISOString();
  const snoozeUntil = new Date(now.getTime() + snoozeDays * DAY_MS).toISOString();

  if (typeof row.plan_id === "string") {
    await cancelActionPlan(env, row.plan_id).catch(() => undefined);
  }
  await env.DB.prepare(
    "UPDATE specialist_proposals SET status = 'dismissed', dismissed_at = ?, snooze_until = ?, updated_at = ? WHERE id = ?",
  ).bind(nowIso, snoozeUntil, nowIso, id).run();

  const updated = await loadProposalRow(env, id);
  return { proposal: await presentProposalRow(env, updated) };
}

export async function undoProposal(
  env: Env,
  id: string,
  now = new Date(),
): Promise<{ proposal: SpecialistProposal; plan: AgentActionPlan | null; affected_spaces: string[] }> {
  const row = await loadProposalRow(env, id);
  if (row.status !== "acted") {
    throw new DocumentError(`Cannot undo proposal in status ${String(row.status)}`, 409);
  }
  const nowIso = now.toISOString();
  let plan: AgentActionPlan | null = null;
  let affectedSpaces: string[] = [String(row.space)];

  if (typeof row.plan_id === "string") {
    const undone = await undoActionPlan(env, row.plan_id, now);
    plan = undone.plan;
    affectedSpaces = undone.affected_spaces.length ? undone.affected_spaces : affectedSpaces;
  }

  if (String(row.specialist) === "places_unnamed") {
    const payload = parseJsonObject(row.payload_json) ?? {};
    const namedKeys = Array.isArray(payload.named_keys) ? payload.named_keys.filter((k): k is string => typeof k === "string") : [];
    const prevRows = Array.isArray(payload.previous_names) ? (payload.previous_names as Record<string, unknown>[]) : [];
    const prevByKey = new Map(prevRows.map((p) => [String(p.key), p]));
    const stmts: D1PreparedStatement[] = [];
    for (const key of namedKeys) {
      const prev = prevByKey.get(key);
      if (prev) {
        stmts.push(
          env.DB.prepare(
            `INSERT INTO place_names (key, name, city, country, category, map_item_id, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET
               name = excluded.name, city = excluded.city, country = excluded.country,
               category = excluded.category, map_item_id = excluded.map_item_id, updated_at = excluded.updated_at`,
          ).bind(key, prev.name ?? null, prev.city ?? null, prev.country ?? null, prev.category ?? null, prev.map_item_id ?? null, nowIso),
        );
      } else {
        stmts.push(env.DB.prepare("DELETE FROM place_names WHERE key = ?").bind(key));
      }
    }
    if (stmts.length) await env.DB.batch(stmts);
    affectedSpaces = ["places"];
  }

  await env.DB.prepare(
    "UPDATE specialist_proposals SET status = 'undone', updated_at = ? WHERE id = ?",
  ).bind(nowIso, id).run();

  const updated = await loadProposalRow(env, id);
  return {
    proposal: await presentProposalRow(env, updated),
    plan,
    affected_spaces: affectedSpaces,
  };
}
