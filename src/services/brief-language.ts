// Produce a small bank of generic invitations off the request path. The job
// runs for ALL actions, even on a quiet day. No progress, time zone, text or
// personal choice goes to the model, and the action stays under OS control.
import type { Env } from "../types/env";
export const invitations = {
  passage: "Write what one recent highlight means in your own words.",
  resume: "Continue your draft with one example.",
  annotated: "Write why you added a note to this highlight.",
  compare: "Compare the two passages in your own words.",
  explain: "Explain your draft aloud with one reason and one example.",
  write: "Write one paragraph about an idea you want to remember.",
  speak: "Explain one idea aloud as if a friend had asked.",
  read: "Read a little further in something you started.",
  reflect: "Think back on one idea that changed your mind this week.",
};
type Intent = keyof typeof invitations;
const verbs: Record<Intent, RegExp> = {
  resume: /^continue\b.*\bdraft\b/i,
  annotated: /^write\b.*\bnote\b.*\bhighlight\b/i,
  compare: /^(compare|connect)\b.*\b(two|these|both)\b.*\b(passages|highlights)\b/i,
  passage: /^(write|rewrite|restate|summarize|describe)\b.*\b(highlight|passage|quote)\b/i,
  explain: /^(explain|say|speak|describe|try)\b.*\b(draft|writing|wrote)\b.*\b(aloud|out loud)\b/i,
  write: /^(write|draft|describe|jot)\b/i,
  speak: /^(say|explain|describe|speak|tell)\b.*\b(aloud|out loud)\b/i,
  read: /^(read|continue reading|return to)\b/i,
  reflect: /^(think|reflect|recall|consider|look back)\b/i,
};
// Treat returned prose as untrusted display text. Permit a small vocabulary
// about the exercise only. Reject instructions involving anything else.
const vocabulary = new Set(
  (
    Object.values(invitations).join(" ") +
    " rewrite restate summarize describe meaning give put take choose both these highlights highlight passage quote recent saved highlighted sentence " +
    "a aloud back begin bring by can catch changed consider continue day different draft enough example feels few finish first friend friend's from further got how if important into it jot keep key last lesson like little look main made matter more new next of on out own pages part pick point practice put question read reading recall reflect remember return revisit say section shift shifted short simple single something speak start started story struck surprised tell that the then this thought thinking today topic try turn use want was what when where why with without worth yet yourself yesterday describing answering remembering idea ideas words"
  )
    .toLowerCase()
    .match(/[a-z]+/g),
);
function usable(intent: Intent, value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^[A-Za-z][a-zA-Z '’,\-]{12,108}\.$/.test(value) &&
    value
      .toLowerCase()
      .match(/[a-z]+/g)
      ?.every((word) => vocabulary.has(word)) === true &&
    value.split(/\s+/).length <= 16 &&
    verbs[intent].test(value) &&
    (intent === "annotated" || !/\bnote\b/i.test(value)) &&
    (intent === "resume" || intent === "explain" || !/\byour (?:last |recent |latest )?draft\b/i.test(value)) &&
    (intent === "compare" || !/\b(?:two|both|these) (?:passages|highlights)\b/i.test(value))
  );
}

export const briefModel = "deepseek/deepseek-v4.1-flash";
const keyFor = (time: number) => "practice/invitations-v1-" + new Date(time).toISOString().slice(0, 10) + ".json";
export async function refreshInvitations(
  { R2_PRIVATE: bucket, OS_TOKEN_PASS_KEY: key }: Pick<Env, "R2_PRIVATE" | "OS_TOKEN_PASS_KEY">,
  now: number,
) {
  if (!bucket || !key) return;
  const name = keyFor(now);
  if (await bucket.head(name)) return;
  // One reservation per UTC day, including a rejected or timed-out request.
  if (!(await bucket.put(name, "{}", { onlyIf: { etagDoesNotMatch: "*" } }))) return;
  const response = await fetch("https://ai-gateway.vercel.sh/v1/chat/completions", {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(20000),
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    body: JSON.stringify({
      model: briefModel,
      providerOptions: { gateway: { only: ["token-pass"] } },
      messages: [
        {
          role: "system",
          content:
            "Rewrite each practice invitation with a fresh, concrete angle. Return a flat JSON object with exactly the same keys and string values. Keep each opening verb, keep highlight in passage, two passages in compare, note then highlight in annotated, draft in resume, draft then aloud in explain. Use aloud in speak. Each one is one short imperative sentence ending with a period, under sixteen words. No claims, names, numbers, links, guilt, publishing or sharing.",
        },
        { role: "user", content: JSON.stringify(invitations) },
      ],
      max_tokens: 850,
      reasoning: { enabled: false },
      response_format: { type: "json_object" },
    }),
  });
  if (!response.ok) throw Error("Practice language unavailable");
  const answer = await response.json<{ choices?: { message?: { content?: string } }[] }>();
  const values = JSON.parse(answer.choices?.[0]?.message?.content ?? "{}");
  const valid = Object.fromEntries(
    (Object.keys(invitations) as Intent[]).filter((k) => usable(k, values?.[k])).map((k) => [k, values[k]]),
  );
  if (Object.keys(valid).length) await bucket.put(name, JSON.stringify(valid));
  // These are disposable phrases, not a daily activity log.
  await bucket.delete(keyFor(now - 86400000));
}
export async function phrase(env: Env, intent: Intent, now: number) {
  if (env.OS_TOKEN_PASS_KEY && env.R2_PRIVATE) {
    try {
      const saved = await env.R2_PRIVATE.get(keyFor(now));
      const value = (await saved?.json<Partial<typeof invitations>>())?.[intent];
      if (usable(intent, value)) return { text: value, source: "token-pass" as const };
    } catch {
      /* A local sentence is always available. */
    }
  }
  return { text: invitations[intent], source: "template" as const };
}
