import path from "node:path";
import type { ArtifactStep, CapabilityArtifact } from "../artifact/schema.js";
import { CapabilityArtifactSchema } from "../artifact/schema.js";
import { createInterventionRequest, recordControlPhase } from "../handoff/handoff.js";
import { appendLog, createRunId, writeJsonEvidence, writeRunLog, type EvidenceEvent } from "../observability/evidence.js";
import { checkActionAllowed } from "../safety/guardrails.js";
import { LocatorResolutionError, createSurface, observePage, performStep, saveScreenshot, verifyCheckpoint } from "../surface/playwrightSurface.js";
import type { Planner, PlannerActionType, PlannerDecision } from "./planner.js";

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

function mapPlannerAction(action: PlannerActionType): ArtifactStep["action"] {
  if (action === "read") return "extract";
  if (action === "wait") return "waitFor";
  if (action === "navigate" || action === "click" || action === "fill") return action;
  throw new Error(`"${action}" is a control-flow signal and cannot be recorded as a step`);
}

function targetForSchema(mappedAction: ArtifactStep["action"], decision: PlannerDecision): ArtifactStep["target"] {
  if (decision.target?.url || (decision.target?.locators && decision.target.locators.length > 0)) {
    return decision.target as ArtifactStep["target"];
  }
  return {
    locators: [{
      strategy: "text",
      value: decision.value || decision.reason || mappedAction,
      robustness: "Planner did not supply an explicit target; synthesized from its own stated value/reason."
    }]
  };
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
  let plannerDecisionCount = 0;
  const maxSteps = input.maxSteps ?? 6;

  try {
    // System bootstrap: load the target's given entry point. This is driven
    // by the caller-supplied target, not a model choice, so it is logged as
    // a distinct "bootstrap_action" event -- never as a "planner_decision" --
    // and it is not counted toward plannerDecisionCount.
    await surface.page.goto(input.baseUrl);
    const bootstrapStep: CapabilityArtifact["steps"][number] = {
      id: "bootstrap-open-entry-point",
      action: "navigate",
      safetyClass: "safe",
      target: { url: "/" },
      expected: []
    };
    recordedSteps.push(bootstrapStep);
    await appendLog(events, {
      level: "info",
      event: "bootstrap_action",
      data: { action: "navigate", target: "/", note: "System bootstrap to the caller-supplied target entry point; not a planner decision." }
    });

    for (let stepIndex = 0; stepIndex < maxSteps; stepIndex += 1) {
      const observation = await observePage(surface.page);
      const decision = await input.planner.decide({ goal: input.goal, ...observation, stepIndex });
      plannerDecisionCount += 1;
      await appendLog(events, { level: "info", event: "planner_decision", data: { stepIndex, decision } });

      if (decision.action === "escalate") {
        const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, "escalation.png")).catch(() => "");
        const request = await createInterventionRequest({
          evidenceDir: input.evidenceDir,
          runId,
          capabilityId: "discovery-in-progress",
          stepId: `discovery-step-${stepIndex}`,
          reason: decision.reason || "planner_escalated",
          currentUrl: surface.page.url(),
          screenshotPath,
          cdpEndpoint: surface.cdpEndpoint
        });
        await recordControlPhase(request.controlLogPath, "INTERVENTION_REQUIRED", { stepId: `discovery-step-${stepIndex}`, reason: decision.reason });
        await appendLog(events, { level: "warn", event: "discovery_escalated", data: { requestPath: request.requestPath, reason: decision.reason } });
        await writeRunLog(input.evidenceDir, events);
        throw new Error(`Discovery escalated to a human operator: ${decision.reason}. See ${request.requestPath}`);
      }

      if (decision.action === "complete") {
        checkpointReached = await verifyCheckpoint(surface.page, { type: "text", value: "Account Summary", timeoutMs: 5000 });
        await appendLog(events, { level: "info", event: "planner_marked_complete", data: { checkpointReached } });
        if (checkpointReached) {
          await appendLog(events, { level: "info", event: "goal_reached", data: await observePage(surface.page) });
        }
        break;
      }

      const mappedAction = mapPlannerAction(decision.action);
      const currentUrl = surface.page.url() === "about:blank" ? input.baseUrl : surface.page.url();
      const guardrail = checkActionAllowed({
        safety: createLookupBalanceArtifact({ baseUrl: input.baseUrl, recordedBy: input.planner.name, evidenceRunId: runId }).safety,
        url: mappedAction === "navigate" ? new URL(decision.target.url ?? "/", input.baseUrl).toString() : currentUrl,
        action: mappedAction,
        safetyClass: decision.safetyClass
      });
      if (!guardrail.allowed) {
        await appendLog(events, { level: "error", event: "guardrail_blocked", data: { stepIndex, reason: guardrail.reason, decision } });
        await writeRunLog(input.evidenceDir, events);
        throw new Error(`Guardrail stopped discovery: ${guardrail.reason}`);
      }

      const step: CapabilityArtifact["steps"][number] = {
        id: `discovered-${stepIndex + 1}`,
        action: mappedAction,
        safetyClass: decision.safetyClass,
        target: targetForSchema(mappedAction, decision),
        value: decision.value,
        expected: mappedAction === "waitFor" && decision.value ? [decision.value] : []
      };

      try {
        const result = await performStep(surface.page, input.baseUrl, step, input.params);
        if (result.attempts) {
          await appendLog(events, { level: "info", event: "locator_resolved", data: { stepId: step.id, attempts: result.attempts } });
        }
      } catch (error) {
        if (error instanceof LocatorResolutionError) {
          await appendLog(events, { level: "error", event: "discovery_locator_failed", data: { stepId: step.id, attempts: error.attempts } });
          await writeRunLog(input.evidenceDir, events);
        }
        throw error;
      }
      recordedSteps.push(step);
    }

    if (!checkpointReached) {
      throw new Error("Discovery did not reach checkpoint");
    }

    const artifact = createLookupBalanceArtifact({ baseUrl: input.baseUrl, recordedBy: input.planner.name, evidenceRunId: runId });
    artifact.steps = recordedSteps.length >= 3 ? recordedSteps : artifact.steps;
    artifact.provenance.discoveryMethod = input.planner.name === "scripted-planner" ? "scripted-discovery" : "llm-discovery";
    artifact.provenance.plannerDecisionCount = plannerDecisionCount;
    artifact.provenance.bootstrapStepCount = 1;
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
