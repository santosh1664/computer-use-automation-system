import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDiscovery } from "../src/agent/discovery.js";
import { ScriptedPlanner } from "../src/agent/planner.js";
import type { Planner } from "../src/agent/planner.js";
import { startMockBankApp } from "../src/mock-app/server.js";

let app: Awaited<ReturnType<typeof startMockBankApp>>;

beforeEach(async () => {
  app = await startMockBankApp(0);
});

afterEach(async () => {
  await app.close();
});

describe("runDiscovery", () => {
  it("records a reusable artifact after completing the member lookup goal", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-"));
    const artifact = await runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: new ScriptedPlanner(),
      params: { memberId: "12345" },
      evidenceDir
    });

    expect(artifact.steps.map((step) => step.action)).toEqual(["navigate", "fill", "click"]);
    expect(artifact.provenance.recordedBy).toBe("scripted-planner");
  });

  it("does not save a success artifact when the checkpoint is never reached", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-fail-"));
    const badPlanner: Planner = {
      name: "bad-planner",
      async decide() {
        return {
          action: "navigate",
          target: { url: "/missing-route" },
          safetyClass: "safe",
          reason: "Bad route."
        };
      }
    };

    await expect(runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: badPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 1
    })).rejects.toThrow("Discovery did not reach checkpoint");
  });

  it("keeps every recorded step needed to reach the checkpoint", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-four-"));
    const actions = [
      { action: "navigate" as const, target: { url: "/member-lookup" }, safetyClass: "safe" as const, reason: "Try wrong route." },
      { action: "navigate" as const, target: { url: "/" }, safetyClass: "safe" as const, reason: "Go home." },
      {
        action: "fill" as const,
        target: { locators: [{ strategy: "css" as const, value: "input#member-id", robustness: "Stable id." }] },
        value: "{{memberId}}",
        safetyClass: "safe" as const,
        reason: "Fill member id."
      },
      {
        action: "click" as const,
        target: { locators: [{ strategy: "text" as const, value: "Lookup", robustness: "Visible button text." }] },
        safetyClass: "safe" as const,
        reason: "Submit lookup."
      }
    ];
    const fourStepPlanner: Planner = {
      name: "four-step-planner",
      async decide(observation) {
        return actions[observation.stepIndex] ?? actions[3];
      }
    };

    const artifact = await runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: fourStepPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 5
    });

    expect(artifact.steps.map((step) => step.id)).toEqual([
      "discovered-1",
      "discovered-2",
      "discovered-3",
      "discovered-4"
    ]);
  });

  it("repairs repeated fill decisions by advancing to the Lookup button", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-repeat-fill-"));
    const repeatFillPlanner: Planner = {
      name: "repeat-fill-planner",
      async decide(observation) {
        if (observation.stepIndex === 0) {
          return { action: "navigate", target: { url: "/" }, safetyClass: "safe", reason: "Open home." };
        }
        return {
          action: "fill",
          target: { locators: [{ strategy: "label", value: "Member ID", robustness: "Visible label." }] },
          value: "{{memberId}}",
          safetyClass: "safe",
          reason: "Repeated fill."
        };
      }
    };

    const artifact = await runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: repeatFillPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 4
    });

    expect(artifact.steps.map((step) => step.action)).toEqual(["navigate", "fill", "click"]);
  });
});
