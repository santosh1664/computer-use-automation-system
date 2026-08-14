import path from "node:path";
import type { CapabilityArtifact, RunResult } from "../artifact/schema.js";
import { appendLog, createRunId, ensureEvidenceDir, writeRunLog, type EvidenceEvent } from "../observability/evidence.js";
import { checkActionAllowed } from "../safety/guardrails.js";
import { checkErrorHandlers, createSurface, extractOutputs, observePage, performStep, saveScreenshot, verifyCheckpoint } from "../surface/playwrightSurface.js";

export async function replayArtifact(input: {
  artifact: CapabilityArtifact;
  params: Record<string, unknown>;
  evidenceDir: string;
}): Promise<RunResult> {
  const runId = createRunId("replay");
  const events: EvidenceEvent[] = [];
  await ensureEvidenceDir(input.evidenceDir);
  const surface = await createSurface(true);
  const evidence: string[] = [];

  try {
    for (const artifactInput of input.artifact.inputs) {
      if (artifactInput.required && input.params[artifactInput.name] === undefined) {
        return failure(runId, "input-validation", `required input ${artifactInput.name}`, "missing", evidence);
      }
    }

    for (const step of input.artifact.steps) {
      const targetUrl = step.action === "navigate"
        ? new URL(step.target.url ?? "/", input.artifact.target.baseUrlPattern).toString()
        : surface.page.url() === "about:blank" ? input.artifact.target.baseUrlPattern : surface.page.url();
      const allowed = checkActionAllowed({ safety: input.artifact.safety, url: targetUrl, action: step.action, safetyClass: step.safetyClass });
      if (!allowed.allowed) {
        const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, `${step.id}-guardrail.png`)).catch(() => "");
        if (screenshotPath) evidence.push(screenshotPath);
        await writeRunLog(input.evidenceDir, events);
        return {
          status: allowed.reason === "risky_action_requires_handoff" ? "intervention_required" : "failure",
          runId,
          stepId: step.id,
          ...(allowed.reason === "risky_action_requires_handoff"
            ? { requestPath: "", screenshotPath }
            : { expected: "guardrail allow", observed: allowed.reason, evidence })
        } as RunResult;
      }

      await appendLog(events, { level: "info", event: "replay_step", data: { stepId: step.id, action: step.action } });
      await performStep(surface.page, input.artifact.target.baseUrlPattern, step, input.params);

      const handler = await checkErrorHandlers(surface.page, input.artifact.errorHandlers);
      if (handler) {
        const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, `${handler.outcome}.png`));
        evidence.push(screenshotPath);
        await appendLog(events, { level: "info", event: "known_outcome", data: handler });
        await writeRunLog(input.evidenceDir, events);
        if (handler.classification === "business_outcome") {
          return { status: "business_outcome", runId, outcome: handler.outcome, stepId: step.id, evidence };
        }
      }
    }

    const checkpointPassed = await verifyCheckpoint(surface.page, input.artifact.checkpoint);
    if (!checkpointPassed) {
      const observed = await observePage(surface.page);
      const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, "checkpoint-failed.png"));
      evidence.push(screenshotPath);
      await writeRunLog(input.evidenceDir, events);
      return failure(runId, "checkpoint", input.artifact.checkpoint.value, observed.text, evidence);
    }

    const outputs = await extractOutputs(surface.page, input.artifact.outputs);
    const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, "replay-success.png"));
    evidence.push(screenshotPath);
    await appendLog(events, { level: "info", event: "replay_success", data: { outputs } });
    await writeRunLog(input.evidenceDir, events);
    return { status: "success", runId, outputs, evidence };
  } finally {
    await surface.close();
  }
}

function failure(runId: string, stepId: string, expected: string, observed: string, evidence: string[]): RunResult {
  return { status: "failure", runId, stepId, expected, observed, evidence };
}
