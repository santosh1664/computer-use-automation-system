import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runDiscovery } from "../src/agent/discovery.js";
import { ScriptedPlanner } from "../src/agent/planner.js";
import type { Planner, PlannerDecision, PlannerObservation } from "../src/agent/planner.js";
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
    expect(artifact.provenance.discoveryMethod).toBe("scripted-discovery");
    // Bootstrap navigate + 2 genuine planner turns (fill, click) that made
    // it into the recorded flow, plus the "complete" turn once the account
    // summary is observed.
    expect(artifact.provenance.bootstrapStepCount).toBe(1);
    expect(artifact.provenance.plannerDecisionCount).toBe(3);
  });

  it("calls the planner for every actionable decision and logs the bootstrap navigation separately", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-log-"));
    const observations: PlannerObservation[] = [];
    const recordingPlanner: Planner = {
      name: "recording-planner",
      async decide(observation) {
        observations.push(observation);
        return new ScriptedPlanner().decide(observation);
      }
    };

    await runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: recordingPlanner,
      params: { memberId: "12345" },
      evidenceDir
    });

    // fill, click, complete -- three genuine turns; the bootstrap
    // navigation happened before the planner was ever consulted, so it is
    // not among these observations at all.
    expect(observations).toHaveLength(3);
    expect(observations[0].url).not.toBe("about:blank");
    expect(observations[0].text).toContain("Member Services");

    const runLog = JSON.parse(await readFile(path.join(evidenceDir, "run-log.json"), "utf8")) as Array<{ event: string; data?: unknown }>;
    const bootstrapEvents = runLog.filter((entry) => entry.event === "bootstrap_action");
    const plannerEvents = runLog.filter((entry) => entry.event === "planner_decision");
    expect(bootstrapEvents).toHaveLength(1);
    expect(plannerEvents).toHaveLength(3);
    // The bootstrap event must never be logged as though it were a planner decision.
    for (const entry of bootstrapEvents) {
      expect(entry.event).not.toBe("planner_decision");
    }
  });

  it("stops discovery as soon as the planner emits complete, and verifies the checkpoint before trusting it", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-complete-"));
    let calls = 0;
    const completingPlanner: Planner = {
      name: "completing-planner",
      async decide(observation): Promise<PlannerDecision> {
        calls += 1;
        if (observation.text.includes("Account Summary")) {
          return { action: "complete", target: {}, safetyClass: "safe", reason: "Balance is visible." };
        }
        return new ScriptedPlanner().decide(observation);
      }
    };

    const artifact = await runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: completingPlanner,
      params: { memberId: "12345" },
      evidenceDir
    });

    expect(artifact.steps.map((step) => step.action)).toEqual(["navigate", "fill", "click"]);
    expect(calls).toBe(3);
  });

  it("does not save a success artifact when the planner never reports completion (dead end / max steps)", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-dead-end-"));
    const stuckPlanner: Planner = {
      name: "stuck-planner",
      async decide() {
        // Keeps re-filling the same in-policy field forever and never clicks
        // or declares completion -- a genuine dead end, not a guardrail trip.
        return {
          action: "fill",
          target: { locators: [{ strategy: "label", value: "Member ID", robustness: "Visible label." }] },
          value: "{{memberId}}",
          safetyClass: "safe",
          reason: "Re-entering the member id."
        };
      }
    };

    await expect(runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: stuckPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 3
    })).rejects.toThrow("Discovery did not reach checkpoint");
  });

  it("escalates to a human operator when the planner is stuck", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-escalate-"));
    const escalatingPlanner: Planner = {
      name: "escalating-planner",
      async decide() {
        return { action: "escalate", target: {}, safetyClass: "safe", reason: "Unexpected page state; needs a human to look." };
      }
    };

    await expect(runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: escalatingPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 2
    })).rejects.toThrow(/escalated to a human operator/);

    const interventionsDir = path.join(evidenceDir, "interventions");
    const [requestFile] = (await readdir(interventionsDir)).filter((file) => file.endsWith(".json") && !file.includes(".resume.") && !file.includes(".control-log.") && !file.includes(".operator-actions."));
    expect(requestFile).toBeDefined();
    const request = JSON.parse(await readFile(path.join(interventionsDir, requestFile), "utf8"));
    expect(request.reason).toContain("Unexpected page state");
  });

  it("blocks a guardrail-violating planner decision instead of silently letting it through", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "discovery-guardrail-"));
    const wanderingPlanner: Planner = {
      name: "wandering-planner",
      async decide() {
        return { action: "navigate", target: { url: "/admin/wire-transfer" }, safetyClass: "safe", reason: "Exploring." };
      }
    };

    await expect(runDiscovery({
      baseUrl: app.baseUrl,
      goal: "Look up member 12345 and read their savings balance.",
      planner: wanderingPlanner,
      params: { memberId: "12345" },
      evidenceDir,
      maxSteps: 2
    })).rejects.toThrow(/Guardrail stopped discovery: route_not_allowed/);
  });
});
