import type { Env } from "../types/env";
import { dayInZone } from "../utils/date";
import {
  invokeAgentTool,
  saveActionPlan,
  toolSpecsForScope,
  type AgentActionPlan,
  type AgentActionStep,
  type AgentEvidenceBucket,
  type AgentOpenTarget,
  type AgentScope,
  type AgentToolTrace,
} from "./os-actions";

export const AGENT_CONTROL_MODEL = "zai/glm-5.4";
export const AGENT_FAST_MODEL = "deepseek/deepseek-v4.1-flash";
export const AGENT_DEEP_MODEL = "moonshotai/kimi-k3.1-pro";

export type AgentTier = "control" | "fast" | "deep";

export interface AgentTurn {
  role: "user" | "assistant";
  content: string;
}

export interface AgentPageContext {
  url?: string;
  title?: string;
  excerpt?: string;
  selection?: string;
}

export interface AgentRunInput {
  prompt: string;
  history?: AgentTurn[];
  tier?: AgentTier;
  tz?: string;
  sources?: string[];
  journal?: boolean;
  money?: boolean;
  page_context?: AgentPageContext;
}

export interface AgentRunResult {
  answer: string;
  model: string;
  tier: AgentTier;
  provider: "token-pass";
  tools_used: AgentToolTrace[];
  plan: AgentActionPlan | null;
  open_targets: AgentOpenTarget[];
  citations: AgentEvidenceBucket["citations"];
  links: AgentEvidenceBucket["links"];
  photos: AgentEvidenceBucket["photos"];
  days: AgentEvidenceBucket["days"];
}

type GatewayToolCall = {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
};

type GatewayMessage = {
  role: "system" | "user" | "assistant" | "tool";
  content?: string | null;
  tool_calls?: GatewayToolCall[];
  tool_call_id?: string;
};

type GatewayResponse = {
  choices?: {
    message?: {
      role?: string;
      content?: string | null;
      tool_calls?: GatewayToolCall[];
    };
  }[];
};

const MAX_ROUNDS = 4;
const MAX_TOOL_CALLS = 12;
const TOTAL_BUDGET_MS = 35_000;

export function resolveAgentModel(
  env: Pick<Env, "OS_AGENT_MODEL" | "OS_ASK_MODEL" | "OS_DEEP_MODEL">,
  tier: AgentTier,
): string {
  switch (tier) {
    case "fast":
      return env.OS_ASK_MODEL?.trim() || AGENT_FAST_MODEL;
    case "deep":
      return env.OS_DEEP_MODEL?.trim() || AGENT_DEEP_MODEL;
    default:
      return env.OS_AGENT_MODEL?.trim() || AGENT_CONTROL_MODEL;
  }
}

function defaultSources(): Set<string> {
  return new Set(["notes", "articles", "photos", "health", "training", "places", "music", "library"]);
}

function buildSystemPrompt(scope: AgentScope, today: string): string {
  const perms = [
    scope.journal ? "Journal: ON (explicitly enabled for this session)" : "Journal: OFF",
    scope.money ? "Money: ON (explicitly enabled for this session)" : "Money: OFF",
    "Publishing to anuragd.me: NEVER allowed (always private drafts/items)",
  ].join("; ");

  return [
    `You are the personal intelligence and controller inside Anurag's private OS. Today is ${today} (${scope.tz}).`,
    `Permissions: ${perms}.`,
    "Use read tools whenever you need real facts, IDs, titles, dates, highlights, or state before answering or proposing changes. Never invent IDs or numbers.",
    "Write tools do NOT execute immediately: every write tool creates a reversible preview step in a review card for Anurag to confirm (with per-step toggles and Undo). Say clearly that changes are queued for confirmation.",
    "You can chain multiple steps in one turn (for example: inspect Inbox links or Idea Threads, create a private draft attaching relevant highlights, mark finished links read, or tag highlight stances).",
    "Distinguish clearly between what Anurag wrote/experienced vs. passages from other authors.",
    "Use navigate_app sparingly when opening a specific space or day helps.",
    "Be concise, plain, and grounded (2–6 sentences or tight bullets). Never mention internal tool schemas or raw JSON.",
  ].join("\n");
}

async function callTokenPass(
  key: string,
  model: string,
  messages: GatewayMessage[],
  tools: ReturnType<typeof toolSpecsForScope>,
  toolChoice: "auto" | "none",
  timeoutMs: number,
): Promise<GatewayResponse> {
  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(Math.max(4_000, timeoutMs)),
    headers: {
      Authorization: `Bearer ${key}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      providerOptions: { gateway: { only: ["token-pass"] } },
      messages,
      ...(tools.length > 0 ? { tools, tool_choice: toolChoice } : {}),
      temperature: 0.2,
      max_tokens: 1200,
    }),
  });
  if (!response.ok) {
    throw new Error(`Token Pass HTTP ${response.status} (${model})`);
  }
  return response.json<GatewayResponse>();
}

async function callWithFallback(
  key: string,
  primaryModel: string,
  messages: GatewayMessage[],
  tools: ReturnType<typeof toolSpecsForScope>,
  toolChoice: "auto" | "none",
  remainingMs: number,
): Promise<{ data: GatewayResponse; usedModel: string }> {
  try {
    const data = await callTokenPass(key, primaryModel, messages, tools, toolChoice, Math.min(remainingMs, 22_000));
    return { data, usedModel: primaryModel };
  } catch (err) {
    if (primaryModel === AGENT_FAST_MODEL || remainingMs < 6_000) throw err;
    const data = await callTokenPass(key, AGENT_FAST_MODEL, messages, tools, toolChoice, Math.min(remainingMs, 18_000));
    return { data, usedModel: AGENT_FAST_MODEL };
  }
}

export async function runOsAgent(env: Env, input: AgentRunInput): Promise<AgentRunResult> {
  if (!env.OS_TOKEN_PASS_KEY) {
    throw new Error("Token Pass key is not configured");
  }
  const tier: AgentTier = input.tier ?? "control";
  const tz = input.tz?.trim() || "UTC";
  let today: string;
  try {
    today = dayInZone(tz)(Date.now());
  } catch {
    today = dayInZone("UTC")(Date.now());
  }
  const sourceSet = input.sources && input.sources.length > 0 ? new Set(input.sources) : defaultSources();
  if (input.journal) sourceSet.add("journal");
  if (input.money) sourceSet.add("money");
  const scope: AgentScope = {
    sources: sourceSet,
    journal: Boolean(input.journal),
    money: Boolean(input.money),
    tz,
  };

  const tools = toolSpecsForScope(scope);
  const messages: GatewayMessage[] = [
    { role: "system", content: buildSystemPrompt(scope, today) },
  ];
  for (const turn of (input.history ?? []).slice(-10)) {
    if (turn.content.trim()) {
      messages.push({ role: turn.role, content: turn.content.trim().slice(0, 2000) });
    }
  }
  const pageParts: string[] = [];
  if (input.page_context?.title) pageParts.push(`Title: ${input.page_context.title.slice(0, 300)}`);
  if (input.page_context?.url) pageParts.push(`URL: ${input.page_context.url.slice(0, 1000)}`);
  if (input.page_context?.selection) pageParts.push(`Selected: ${input.page_context.selection.slice(0, 1500)}`);
  if (input.page_context?.excerpt) pageParts.push(`Excerpt: ${input.page_context.excerpt.slice(0, 2500)}`);
  const userContent = pageParts.length > 0
    ? `${input.prompt.trim()}\n\nCurrent page context (external):\n${pageParts.join("\n")}`
    : input.prompt.trim();
  messages.push({ role: "user", content: userContent });

  const bucket: AgentEvidenceBucket = {
    citations: [],
    links: [],
    photos: [],
    days: [],
    open_targets: [],
  };
  const proposedSteps: AgentActionStep[] = [];
  const toolsUsed: AgentToolTrace[] = [];

  let activeModel = resolveAgentModel(env, tier);
  const deadline = Date.now() + TOTAL_BUDGET_MS;
  let totalToolCalls = 0;
  let finalText = "";

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const remaining = deadline - Date.now();
    if (remaining < 3_000) break;

    const { data, usedModel } = await callWithFallback(
      env.OS_TOKEN_PASS_KEY,
      activeModel,
      messages,
      tools,
      "auto",
      remaining,
    );
    activeModel = usedModel;

    const message = data.choices?.[0]?.message;
    const calls = message?.tool_calls ?? [];
    const content = typeof message?.content === "string" ? message.content.trim() : "";

    if (!calls.length) {
      finalText = content;
      break;
    }

    messages.push({
      role: "assistant",
      content: content || null,
      tool_calls: calls,
    });

    const allowedCalls = calls.slice(0, Math.max(0, MAX_TOOL_CALLS - totalToolCalls));
    totalToolCalls += allowedCalls.length;

    const results = await Promise.all(
      allowedCalls.map((call) =>
        invokeAgentTool(
          env,
          call.function.name,
          call.function.arguments,
          scope,
          bucket,
          proposedSteps,
        ).then((res) => ({ id: call.id, ...res })),
      ),
    );

    for (const r of results) {
      if (r.trace) toolsUsed.push(r.trace);
      messages.push({ role: "tool", tool_call_id: r.id, content: r.output });
    }
    // If we sliced off overflow calls in a burst, still satisfy tool_call_id pairs cleanly.
    for (const skipped of calls.slice(allowedCalls.length)) {
      messages.push({
        role: "tool",
        tool_call_id: skipped.id,
        content: JSON.stringify({ error: "Skipped: per-turn tool limit reached." }),
      });
    }

    if (totalToolCalls >= MAX_TOOL_CALLS) break;
  }

  if (!finalText) {
    const remaining = deadline - Date.now();
    if (remaining >= 4_000) {
      try {
        const { data, usedModel } = await callWithFallback(
          env.OS_TOKEN_PASS_KEY,
          activeModel,
          [
            ...messages,
            { role: "user", content: "Summarize your findings and any queued confirmation actions briefly." },
          ],
          tools,
          "none",
          remaining,
        );
        activeModel = usedModel;
        finalText = (data.choices?.[0]?.message?.content ?? "").trim();
      } catch {
        // Fallback plain summary below.
      }
    }
  }

  if (!finalText) {
    finalText = proposedSteps.length > 0
      ? `Prepared ${proposedSteps.length} ${proposedSteps.length === 1 ? "action" : "actions"} below for your confirmation.`
      : "I checked your OS, but couldn’t finish writing a summary just now.";
  }

  const plan = proposedSteps.length > 0
    ? await saveActionPlan(env, { prompt: input.prompt, model: activeModel, steps: proposedSteps })
    : null;

  return {
    answer: finalText,
    model: activeModel,
    tier,
    provider: "token-pass",
    tools_used: toolsUsed,
    plan,
    open_targets: bucket.open_targets,
    citations: bucket.citations,
    links: bucket.links,
    photos: bucket.photos,
    days: bucket.days,
  };
}
