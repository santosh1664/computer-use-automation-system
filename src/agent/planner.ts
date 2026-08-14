import type { ActionType, SafetyClass } from "../artifact/schema.js";

export type PlannerDecision = {
  action: ActionType;
  target: {
    url?: string;
    locators?: Array<{ strategy: "role" | "label" | "text" | "css" | "xpath"; value: string; robustness: string }>;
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
    action: { enum: ["navigate", "click", "fill", "waitFor", "extract", "checkpoint"] },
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

const plannerSystemPrompt = "You control a browser for a synthetic local training web app that uses fake demo data only. The task is read-only member lookup in a mock back-office UI; do not handle real credentials, real PII, or real money movement. If the current URL is about:blank, the next action must be navigate with target.url set to \"/\". Do not invent routes; use visible controls from the observation. On the Member Services page, fill the Member ID field, then click the Lookup button. Return one JSON decision with action, target, value, safetyClass, and reason. Use parameter placeholders such as {{memberId}} instead of raw sensitive values.";

export function createPlanner(provider: PlannerProvider, env: PlannerEnv = process.env): Planner {
  if (provider === "scripted") return new ScriptedPlanner();
  if (provider === "openai") return new OpenAIPlanner(env.OPENAI_API_KEY, env.OPENAI_MODEL);
  if (provider === "openrouter") return new OpenRouterPlanner(env.OPENROUTER_API_KEY, env.OPENROUTER_MODEL);
  if (env.OPENAI_API_KEY) return new OpenAIPlanner(env.OPENAI_API_KEY, env.OPENAI_MODEL);
  if (env.OPENROUTER_API_KEY) return new OpenRouterPlanner(env.OPENROUTER_API_KEY, env.OPENROUTER_MODEL);
  return new ScriptedPlanner();
}

export class ScriptedPlanner implements Planner {
  readonly name = "scripted-planner";

  async decide(observation: PlannerObservation): Promise<PlannerDecision> {
    if (observation.stepIndex === 0) {
      return { action: "navigate", target: { url: "/" }, safetyClass: "safe", reason: "Start at the member search page." };
    }
    if (observation.stepIndex === 1 && observation.text.includes("Member Services")) {
      return {
        action: "fill",
        target: { locators: [{ strategy: "label", value: "Member ID", robustness: "Visible operator label; independent of table cell order." }] },
        value: "{{memberId}}",
        safetyClass: "safe",
        reason: "Enter the caller-supplied member identifier."
      };
    }
    if (observation.stepIndex === 2) {
      return {
        action: "click",
        target: { locators: [{ strategy: "role", value: "Lookup", robustness: "Button name is visible business copy." }] },
        safetyClass: "safe",
        reason: "Submit the lookup."
      };
    }
    return {
      action: "checkpoint",
      target: { locators: [{ strategy: "text", value: "Account Summary", robustness: "Business-state heading confirms the detail page." }] },
      safetyClass: "safe",
      reason: "The account summary is visible."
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
            content: "You control a browser for a legacy banking app. Return one JSON decision with action, target, value, safetyClass, and reason. Use parameter placeholders such as {{memberId}} instead of raw sensitive values."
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
    return parsePlannerDecision(text, observation);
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
    return parsePlannerDecision(text, observation);
  }
}

function parsePlannerDecision(text: string, observation?: PlannerObservation): PlannerDecision {
  const trimmed = text.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return normalizePlannerDecision(JSON.parse(fenced ? fenced[1] : trimmed), observation);
}

function normalizePlannerDecision(raw: unknown, observation?: PlannerObservation): PlannerDecision {
  if (!raw || typeof raw !== "object") {
    throw new Error("Planner decision must be an object");
  }
  if (observation?.url === "about:blank") {
    return {
      action: "navigate",
      target: { url: "/" },
      safetyClass: "safe",
      reason: "Safety repair: start from the application entry point before acting on controls."
    };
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
          robustness: "Visible label on the local mock form; repaired from member-id-like model target."
        },
        ...locators
      ]
    }
  };
}
