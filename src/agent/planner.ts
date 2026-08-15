import type { SafetyClass } from "../artifact/schema.js";

/**
 * The vocabulary a planner can choose from on every observe/decide turn.
 * "navigate" | "click" | "fill" | "read" | "wait" map onto recordable UI
 * actions; "complete" and "escalate" are control-flow signals that stop the
 * discovery loop (goal satisfied, or a human needs to take over) rather than
 * producing a recorded step.
 */
export type PlannerActionType = "navigate" | "click" | "fill" | "read" | "wait" | "complete" | "escalate";

export type PlannerDecision = {
  action: PlannerActionType;
  target: {
    url?: string;
    locators?: Array<{ strategy: "role" | "label" | "text" | "css" | "xpath"; value: string; robustness: string; role?: string }>;
  };
  value?: string;
  safetyClass: SafetyClass;
  reason: string;
};

export type PlannerObservation = {
  goal: string;
  url: string;
  title: string;
  text: string;
  stepIndex: number;
};

export interface Planner {
  readonly name: string;
  decide(observation: PlannerObservation): Promise<PlannerDecision>;
}

export type PlannerProvider = "scripted" | "openai" | "openrouter" | "auto";

type PlannerEnv = Partial<Pick<NodeJS.ProcessEnv, "OPENAI_API_KEY" | "OPENAI_MODEL" | "OPENROUTER_API_KEY" | "OPENROUTER_MODEL">>;

const plannerDecisionJsonSchema = {
  type: "object",
  additionalProperties: false,
  required: ["action", "target", "safetyClass", "reason"],
  properties: {
    action: { enum: ["navigate", "click", "fill", "read", "wait", "complete", "escalate"] },
    target: {
      type: "object",
      additionalProperties: false,
      required: ["url", "locators"],
      properties: {
        url: { type: ["string", "null"] },
        locators: {
          type: "array",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["strategy", "value", "robustness"],
            properties: {
              strategy: { enum: ["role", "label", "text", "css", "xpath"] },
              value: { type: "string" },
              robustness: { type: "string" }
            }
          }
        }
      }
    },
    value: { type: ["string", "null"] },
    safetyClass: { enum: ["safe", "reversible", "risky"] },
    reason: { type: "string" }
  }
};

const plannerSystemPrompt = [
  "You control a browser for a synthetic local training web app that uses fake demo data only.",
  "The task is read-only member lookup in a mock back-office UI; do not handle real credentials, real PII, or real money movement.",
  "On every turn you receive one observation (goal, current url, page title, visible text) and must return exactly one JSON decision.",
  "You decide every step yourself -- nothing else in the system will click, fill, or navigate on your behalf, and nothing auto-advances the flow for you.",
  "Choose action from: navigate, click, fill, read, wait, complete, escalate.",
  "Use navigate to load a URL. Use fill to enter a value into a form control. Use click to submit or activate a control -- you must explicitly choose click yourself after a fill; it is never done for you.",
  "Use read when you want to note a value visible on the page. Use wait when you need to wait for text to appear before acting.",
  "If the observed text ends with a line like \"[Form field values currently entered: ...]\", that field has already been filled with that value -- do not fill it again; decide the next action (usually click) instead.",
  "Use complete as soon as the observation shows the goal has been satisfied (for this task, once the account summary with the member's savings balance is visible, or once a legitimate business outcome like \"no member found\", \"validation error\", or \"permission denied\" is shown).",
  "Use escalate if you are stuck, blocked, or asked to do something outside safe read-only lookup, and give a clear reason.",
  "Do not invent routes; use visible controls from the observation.",
  "Use parameter placeholders such as {{memberId}} instead of raw sensitive values.",
  "Return one JSON decision with action, target, value, safetyClass, and reason."
].join(" ");

export function createPlanner(provider: PlannerProvider, env: PlannerEnv = process.env): Planner {
  if (provider === "scripted") return new ScriptedPlanner();
  if (provider === "openai") return new OpenAIPlanner(env.OPENAI_API_KEY, env.OPENAI_MODEL);
  if (provider === "openrouter") return new OpenRouterPlanner(env.OPENROUTER_API_KEY, env.OPENROUTER_MODEL);
  if (env.OPENAI_API_KEY) return new OpenAIPlanner(env.OPENAI_API_KEY, env.OPENAI_MODEL);
  if (env.OPENROUTER_API_KEY) return new OpenRouterPlanner(env.OPENROUTER_API_KEY, env.OPENROUTER_MODEL);
  return new ScriptedPlanner();
}

/**
 * Deterministic stand-in for offline/local runs and tests. Implements the
 * same Planner contract a model-backed planner does; provenance records
 * the planner name that produced a run, so "scripted-planner" always
 * identifies which one this was.
 */
export class ScriptedPlanner implements Planner {
  readonly name = "scripted-planner";

  async decide(observation: PlannerObservation): Promise<PlannerDecision> {
    const terminalMarkers = ["Account Summary", "No member found", "Validation error", "Permission denied"];
    if (terminalMarkers.some((marker) => observation.text.includes(marker))) {
      return {
        action: "complete",
        target: {},
        safetyClass: "safe",
        reason: "Observed a terminal page state for the lookup goal."
      };
    }

    if (observation.stepIndex === 0 && observation.text.includes("Member Services")) {
      return {
        action: "fill",
        target: { locators: [{ strategy: "label", value: "Member ID", robustness: "Visible operator label; independent of table cell order." }] },
        value: "{{memberId}}",
        safetyClass: "safe",
        reason: "Enter the caller-supplied member identifier."
      };
    }

    return {
      action: "click",
      target: { locators: [{ strategy: "role", value: "Lookup", robustness: "Button name is visible business copy." }] },
      safetyClass: "safe",
      reason: "Submit the lookup."
    };
  }
}

export class OpenAIPlanner implements Planner {
  readonly name = "openai-planner";

  constructor(private readonly apiKey = process.env.OPENAI_API_KEY, private readonly model = process.env.OPENAI_MODEL ?? "gpt-4.1-mini") {}

  async decide(observation: PlannerObservation): Promise<PlannerDecision> {
    if (!this.apiKey) {
      throw new Error("OPENAI_API_KEY is required for OpenAIPlanner");
    }
    if (observation.url === "about:blank") {
      return blankPageGuard();
    }

    const response = await fetch("https://api.openai.com/v1/responses", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({
        model: this.model,
        input: [
          {
            role: "system",
            content: plannerSystemPrompt
          },
          {
            role: "user",
            content: JSON.stringify(observation)
          }
        ],
        text: {
          format: {
            type: "json_schema",
            name: "planner_decision",
            strict: true,
            schema: plannerDecisionJsonSchema
          }
        }
      })
    });

    if (!response.ok) {
      throw new Error(`OpenAI planner failed: ${response.status} ${await response.text()}`);
    }

    const json = await response.json() as { output_text?: string; output?: Array<{ content?: Array<{ text?: string }> }> };
    const text = json.output_text ?? json.output?.flatMap((item) => item.content ?? []).find((content) => content.text)?.text ?? JSON.stringify(json);
    return parsePlannerDecision(text);
  }
}

export class OpenRouterPlanner implements Planner {
  readonly name = "openrouter-planner";

  constructor(
    private readonly apiKey = process.env.OPENROUTER_API_KEY,
    private readonly model = process.env.OPENROUTER_MODEL ?? "openrouter/free",
    private readonly timeoutMs = Number(process.env.OPENROUTER_TIMEOUT_MS ?? 45000)
  ) {}

  async decide(observation: PlannerObservation): Promise<PlannerDecision> {
    if (!this.apiKey) {
      throw new Error("OPENROUTER_API_KEY is required for OpenRouterPlanner");
    }
    if (observation.url === "about:blank") {
      return blankPageGuard();
    }

    const response = await fetch("https://openrouter.ai/api/v1/chat/completions", {
      method: "POST",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        "Content-Type": "application/json",
        "HTTP-Referer": "http://localhost",
        "X-OpenRouter-Title": "Computer-Use Automation Take-Home"
      },
      body: JSON.stringify({
        model: this.model,
        messages: [
          { role: "system", content: plannerSystemPrompt },
          { role: "user", content: JSON.stringify(observation) }
        ],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "planner_decision",
            strict: true,
            schema: plannerDecisionJsonSchema
          }
        }
      })
    });

    if (!response.ok) {
      throw new Error(`OpenRouter planner failed: ${response.status} ${await response.text()}`);
    }

    const json = await response.json() as { choices?: Array<{ message?: { content?: string } }> };
    const text = json.choices?.[0]?.message?.content;
    if (!text) {
      throw new Error("OpenRouter planner returned no message content");
    }
    return parsePlannerDecision(text);
  }
}

/**
 * The browser has no page loaded yet; there is nothing on screen for a
 * model to reason about, so we short-circuit before spending an API call.
 * This never fires from the discovery loop in this repo (the harness
 * navigates to the target's entry point as an explicit bootstrap step
 * before the planner is ever consulted -- see discovery.ts) but stays here
 * as a safety net for any other caller of these planner classes.
 */
function blankPageGuard(): PlannerDecision {
  return {
    action: "navigate",
    target: { url: "/" },
    safetyClass: "safe",
    reason: "Bootstrap guard: no page is loaded yet; navigate to the entry point before acting on controls."
  };
}

function parsePlannerDecision(text: string): PlannerDecision {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return normalizePlannerDecision(JSON.parse(fenced ? fenced[1] : trimmed));
}

function normalizePlannerDecision(raw: unknown): PlannerDecision {
  if (!raw || typeof raw !== "object") {
    throw new Error("Planner decision must be an object");
  }
  const decision = raw as Record<string, unknown>;
  const action = decision.action === "type" ? "fill" : decision.action;
  const target = typeof decision.target === "string"
    ? {
        locators: [
          {
            strategy: "css",
            value: decision.target,
            robustness: "Model supplied a direct CSS target; replay stores it as a locator candidate."
          }
        ]
      }
    : decision.target;

  return repairMemberIdLocator({
    ...decision,
    action,
    target
  } as PlannerDecision);
}

/**
 * If the model targets something that looks like the member-id field but
 * didn't land on the page's actual accessible label, prepend a robust
 * label-based candidate ahead of the model's own guess. The model's
 * original candidate is kept as a fallback, not discarded -- this only
 * enriches the locator priority chain (see resolveLocator).
 */
function repairMemberIdLocator(decision: PlannerDecision): PlannerDecision {
  if (decision.action !== "fill") {
    return decision;
  }
  const locators = decision.target.locators ?? [];
  const targetsMemberId = locators.some((locator) => /member[-_]?id/i.test(locator.value));
  if (!targetsMemberId) {
    return decision;
  }
  const hasLabel = locators.some((locator) => locator.strategy === "label" && locator.value === "Member ID");
  if (hasLabel) {
    return decision;
  }
  return {
    ...decision,
    target: {
      ...decision.target,
      locators: [
        {
          strategy: "label",
          value: "Member ID",
          robustness: "Visible label on the local mock form; added ahead of the model's own member-id-like target as a more robust first candidate."
        },
        ...locators
      ]
    }
  };
}
