import { afterEach, describe, expect, it, vi } from "vitest";
import { OpenAIPlanner, createPlanner, OpenRouterPlanner } from "../src/agent/planner.js";

const observation = {
  goal: "Look up member 12345 and read their balance.",
  url: "http://127.0.0.1:4317/",
  title: "Member Services",
  text: "Member Services Member ID Lookup",
  stepIndex: 1
};

describe("OpenRouterPlanner", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls OpenRouter chat completions with strict structured output", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: "fill",
              target: {
                url: null,
                locators: [
                  {
                    strategy: "label",
                    value: "Member ID",
                    robustness: "Visible operator label."
                  }
                ]
              },
              value: "{{memberId}}",
              safetyClass: "safe",
              reason: "Enter member id."
            })
          }
        }
      ]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const decision = await planner.decide(observation);

    expect(decision.action).toBe("fill");
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string; signal: AbortSignal }];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init.headers.Authorization).toBe("Bearer or-test-key");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("openrouter/free");
    expect(init.signal).toBeInstanceOf(AbortSignal);
    expect(body.messages[0].content).toContain("synthetic local training web app");
    expect(body.messages[0].content).toContain("fake demo data");
    expect(body.messages[0].content).toContain("Choose action from: navigate, click, fill, read, wait, complete, escalate");
    expect(body.messages[0].content).toContain("you must explicitly choose click yourself after a fill");
    expect(body.messages[0].content).toContain("Do not invent routes");
    expect(body.response_format).toMatchObject({
      type: "json_schema",
      json_schema: {
        name: "planner_decision",
        strict: true
      }
    });
  });

  it("parses fenced JSON returned by free routed models", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [
        {
          message: {
            content: "```json\n{\"action\":\"navigate\",\"target\":{\"url\":\"/\",\"locators\":[]},\"value\":null,\"safetyClass\":\"safe\",\"reason\":\"Open search.\"}\n```"
          }
        }
      ]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const decision = await planner.decide(observation);

    expect(decision).toMatchObject({
      action: "navigate",
      target: { url: "/" },
      safetyClass: "safe"
    });
  });

  it("normalizes common browser-agent action aliases from free models", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: "type",
              target: "input[name='memberId']",
              value: "{{memberId}}",
              safetyClass: "safe",
              reason: "Enter the member ID."
            })
          }
        }
      ]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const decision = await planner.decide(observation);

    expect(decision.action).toBe("fill");
    expect(decision.target.locators).toContainEqual(expect.objectContaining({
      strategy: "css",
      value: "input[name='memberId']"
    }));
  });

  it("adds a stable label locator for member id field guesses", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: "fill",
              target: {
                locators: [
                  {
                    strategy: "css",
                    value: "#memberId",
                    robustness: "Guessed id."
                  }
                ]
              },
              value: "{{memberId}}",
              safetyClass: "safe",
              reason: "Enter member id."
            })
          }
        }
      ]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const decision = await planner.decide({ ...observation, url: "http://127.0.0.1:4317/" });

    expect(decision.target.locators?.[0]).toMatchObject({
      strategy: "label",
      value: "Member ID"
    });
  });

  it("short-circuits to initial navigation on about:blank without spending an API call", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              action: "type",
              target: "input#member-id",
              value: "{{memberId}}",
              safetyClass: "safe",
              reason: "Fill member id."
            })
          }
        }
      ]
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const decision = await planner.decide({ ...observation, url: "about:blank", text: "" });

    expect(decision).toMatchObject({
      action: "navigate",
      target: { url: "/" },
      safetyClass: "safe"
    });
    // This is a bootstrap guard, not a planner decision -- it must never
    // reach the model (this repo's own discovery loop never hits this path
    // at all, since it bootstraps before ever calling the planner).
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes control-flow actions (complete, escalate) through unmodified", async () => {
    const completeMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ action: "complete", target: {}, safetyClass: "safe", reason: "Goal satisfied." }) } }]
    }), { status: 200 }));
    vi.stubGlobal("fetch", completeMock);
    const planner = new OpenRouterPlanner("or-test-key", "openrouter/free");
    const completeDecision = await planner.decide(observation);
    expect(completeDecision.action).toBe("complete");

    const escalateMock = vi.fn(async () => new Response(JSON.stringify({
      choices: [{ message: { content: JSON.stringify({ action: "escalate", target: {}, safetyClass: "safe", reason: "Blocked by an unexpected dialog." }) } }]
    }), { status: 200 }));
    vi.stubGlobal("fetch", escalateMock);
    const escalateDecision = await planner.decide(observation);
    expect(escalateDecision).toMatchObject({ action: "escalate", reason: "Blocked by an unexpected dialog." });
  });
});

describe("OpenAIPlanner", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("calls the OpenAI Responses API with strict structured output and parses the decision", async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      output_text: JSON.stringify({
        action: "click",
        target: { url: null, locators: [{ strategy: "role", value: "Lookup", robustness: "Visible submit button." }] },
        value: null,
        safetyClass: "safe",
        reason: "Submit the lookup form."
      })
    }), { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenAIPlanner("oa-test-key", "gpt-4.1-mini");
    const decision = await planner.decide(observation);

    expect(decision).toMatchObject({ action: "click", safetyClass: "safe" });
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, { headers: Record<string, string>; body: string }];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(init.headers.Authorization).toBe("Bearer oa-test-key");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("gpt-4.1-mini");
    expect(body.text.format).toMatchObject({ type: "json_schema", name: "planner_decision", strict: true });
  });

  it("short-circuits to initial navigation on about:blank without spending an API call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const planner = new OpenAIPlanner("oa-test-key", "gpt-4.1-mini");
    const decision = await planner.decide({ ...observation, url: "about:blank", text: "" });

    expect(decision).toMatchObject({ action: "navigate", target: { url: "/" }, safetyClass: "safe" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("throws when OPENAI_API_KEY is not provided", async () => {
    const planner = new OpenAIPlanner(undefined, "gpt-4.1-mini");
    await expect(planner.decide(observation)).rejects.toThrow("OPENAI_API_KEY is required");
  });
});

describe("createPlanner", () => {
  it("selects OpenAI, then OpenRouter, then scripted for auto mode", () => {
    expect(createPlanner("auto", { OPENAI_API_KEY: "oa-key", OPENROUTER_API_KEY: "or-key" }).name).toBe("openai-planner");
    expect(createPlanner("auto", { OPENROUTER_API_KEY: "or-key" }).name).toBe("openrouter-planner");
    expect(createPlanner("auto", {}).name).toBe("scripted-planner");
  });
});
