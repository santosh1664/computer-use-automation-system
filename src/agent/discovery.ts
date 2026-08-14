import path from "node:path";
import type { CapabilityArtifact } from "../artifact/schema.js";
import { CapabilityArtifactSchema } from "../artifact/schema.js";
import { appendLog, createRunId, writeJsonEvidence, writeRunLog, type EvidenceEvent } from "../observability/evidence.js";
import { checkActionAllowed } from "../safety/guardrails.js";
import { createSurface, observePage, performStep, saveScreenshot, verifyCheckpoint } from "../surface/playwrightSurface.js";
import type { Planner, PlannerDecision } from "./planner.js";

export function createLookupBalanceArtifact(input: { baseUrl: string; recordedBy: string; evidenceRunId: string }): CapabilityArtifact {
  return CapabilityArtifactSchema.parse({
    schemaVersion: "1.0",
    capabilityId: "member.lookup-savings-balance",
    name: "Lookup member savings balance",
    description: "Search for a member and return their current savings balance from the account summary screen.",
    target: {
      appFamily: "mock-legacy-bank",
      baseUrlPattern: input.baseUrl,
      tenantCompatibility: ["demo-credit-union"],
      allowedRoutes: ["/", "/lookup", "/member/*", "/not-found", "/error/validation"]
    },
    inputs: [{ name: "memberId", type: "string", required: true, sensitive: true }],
    outputs: [
      { name: "memberName", type: "string", selector: "[data-field='member-name']" },
      { name: "savingsBalance", type: "currency", selector: "[data-field='savings-balance']" }
    ],
    steps: [
      { id: "open-search", action: "navigate", safetyClass: "safe", target: { url: "/" }, expected: ["Member Services"] },
      {
        id: "fill-member-id",
        action: "fill",
        safetyClass: "safe",
        target: { locators: [{ strategy: "label", value: "Member ID", robustness: "Visible label in operator-facing form." }] },
        value: "{{memberId}}",
        expected: ["Lookup"]
      },
      {
        id: "submit-lookup",
        action: "click",
        safetyClass: "safe",
        target: { locators: [{ strategy: "role", value: "Lookup", robustness: "Visible button name; stable business vocabulary." }] },
        expected: ["Account Summary", "No member found", "Validation error", "Permission denied"]
      }
    ],
    checkpoint: { type: "text", value: "Account Summary", timeoutMs: 5000 },
    errorHandlers: [
      { outcome: "member_not_found", whenTextPresent: "No member found", classification: "business_outcome" },
      { outcome: "validation_error", whenTextPresent: "Validation error", classification: "business_outcome" },
      { outcome: "permission_denied", whenTextPresent: "Permission denied", classification: "business_outcome" }
    ],
    safety: {
      allowedOrigins: ["http://127.0.0.1"],
      allowedRoutePrefixes: ["/", "/lookup", "/member", "/not-found", "/error"],
      allowedActions: ["navigate", "fill", "click", "waitFor", "extract", "checkpoint"],
      riskyActionPolicy: "require_handoff"
    },
    provenance: {
      recordedBy: input.recordedBy,
      recordedAt: new Date().toISOString(),
      evidenceRunId: input.evidenceRunId
    }
  });
}

export async function runDiscovery(input: {
  baseUrl: string;
  goal: string;
  planner: Planner;
  params: Record<string, unknown>;
  evidenceDir: string;
  maxSteps?: number;
}): Promise<CapabilityArtifact> {
  const runId = createRunId("discovery");
  const events: EvidenceEvent[] = [];
  const surface = await createSurface(true);
  const recordedSteps: CapabilityArtifact["steps"] = [];
  let checkpointReached = false;

  try {
    for (let stepIndex = 0; stepIndex < (input.maxSteps ?? 6); stepIndex += 1) {
      const observation = await observePage(surface.page);
      let decision: PlannerDecision;
      if (observation.url === "about:blank") {
        decision = {
          action: "navigate" as const,
          target: { url: "/" },
          safetyClass: "safe" as const,
          reason: "Safety repair: start from the application entry point before acting on controls."
        };
      } else if (recordedSteps.at(-1)?.action === "fill" && observation.text.includes("Lookup")) {
        decision = {
          action: "click" as const,
          target: {
            locators: [
              {
                strategy: "role" as const,
                value: "Lookup",
                robustness: "Bounded stuck-state repair after fill; visible submit button."
              }
            ]
          },
          safetyClass: "safe" as const,
          reason: "Safety repair: submit the visible lookup form after filling the member ID."
        };
      } else {
        decision = await input.planner.decide({ goal: input.goal, ...observation, stepIndex });
      }
      await appendLog(events, { level: "info", event: "planner_decision", data: { stepIndex, decision } });

      const currentUrl = surface.page.url() === "about:blank" ? input.baseUrl : surface.page.url();
      const guardrail = checkActionAllowed({
        safety: createLookupBalanceArtifact({ baseUrl: input.baseUrl, recordedBy: input.planner.name, evidenceRunId: runId }).safety,
        url: decision.action === "navigate" ? new URL(decision.target.url ?? "/", input.baseUrl).toString() : currentUrl,
        action: decision.action,
        safetyClass: decision.safetyClass
      });
      if (!guardrail.allowed) {
        throw new Error(`Guardrail stopped discovery: ${guardrail.reason}`);
      }

      const step = {
        id: `discovered-${stepIndex + 1}`,
        action: decision.action,
        safetyClass: decision.safetyClass,
        target: decision.target,
        value: decision.value,
        expected: []
      };
      if (step.action !== "checkpoint") {
        await performStep(surface.page, input.baseUrl, step, input.params);
        recordedSteps.push(step);
      }
      if (await verifyCheckpoint(surface.page, { type: "text", value: "Account Summary", timeoutMs: 5000 })) {
        await appendLog(events, { level: "info", event: "goal_reached", data: await observePage(surface.page) });
        checkpointReached = true;
        break;
      }
    }

    if (!checkpointReached) {
      throw new Error("Discovery did not reach checkpoint");
    }

    const artifact = createLookupBalanceArtifact({ baseUrl: input.baseUrl, recordedBy: input.planner.name, evidenceRunId: runId });
    artifact.steps = recordedSteps.length >= 3 ? recordedSteps : artifact.steps;
    await saveScreenshot(surface.page, path.join(input.evidenceDir, "discovery-final.png"));
    await writeJsonEvidence(input.evidenceDir, "artifact.json", artifact);
    await writeRunLog(input.evidenceDir, events);
    return artifact;
  } catch (error) {
    await appendLog(events, {
      level: "error",
      event: "discovery_failed",
      data: { message: error instanceof Error ? error.message : String(error) }
    });
    await writeRunLog(input.evidenceDir, events);
    throw error;
  } finally {
    await surface.close();
  }
}
