import path from "node:path";
import type { ArtifactStep, CapabilityArtifact, RunResult } from "../artifact/schema.js";
import {
  createInterventionRequest,
  readOperatorActions,
  recordControlPhase,
  waitForResumeSignal,
  type ResumeSignal
} from "../handoff/handoff.js";
import { appendLog, createRunId, ensureEvidenceDir, writeRunLog, type EvidenceEvent } from "../observability/evidence.js";
import { checkActionAllowed } from "../safety/guardrails.js";
import {
  LocatorResolutionError,
  checkErrorHandlers,
  createSurface,
  extractOutputs,
  observePage,
  performStep,
  saveScreenshot,
  verifyCheckpoint,
  type SurfaceHandle
} from "../surface/playwrightSurface.js";

export async function replayArtifact(input: {
  artifact: CapabilityArtifact;
  params: Record<string, unknown>;
  evidenceDir: string;
  /** How long to block waiting for an external operator to resume a paused run. Defaults to 2 minutes. */
  operatorTimeoutMs?: number;
  /**
   * Default (true): replay pauses in place and blocks until an external
   * `resume` command signals it, then continues to completion in this same
   * call -- this is the full pause/cede/resume seam described in the
   * assignment. Set to false for a caller that would rather get an
   * immediate `intervention_required` result (with a real, non-empty
   * request path) and resume out-of-band later.
   */
  blockForResume?: boolean;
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

    const steps = input.artifact.steps;
    for (let i = 0; i < steps.length; i += 1) {
      const step = steps[i];
      const targetUrl = step.action === "navigate"
        ? new URL(step.target.url ?? "/", input.artifact.target.baseUrlPattern).toString()
        : surface.page.url() === "about:blank" ? input.artifact.target.baseUrlPattern : surface.page.url();
      const allowed = checkActionAllowed({ safety: input.artifact.safety, url: targetUrl, action: step.action, safetyClass: step.safetyClass });

      if (!allowed.allowed && allowed.reason === "risky_action_requires_handoff") {
        const outcome = await handleIntervention({
          surface,
          runId,
          artifact: input.artifact,
          step,
          evidenceDir: input.evidenceDir,
          events,
          evidence,
          operatorTimeoutMs: input.operatorTimeoutMs,
          blockForResume: input.blockForResume ?? true
        });
        if (outcome.type !== "resumed") {
          return outcome.result;
        }
        // The human performed this step's action directly on the live
        // session while automation was paused -- do not re-perform it.
        // Re-observe and check for known outcomes before moving on.
        const postResult = await handlePostAction({ surface, artifact: input.artifact, step, runId, evidenceDir: input.evidenceDir, events, evidence });
        if (postResult) return postResult;
        continue;
      }

      if (!allowed.allowed) {
        const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, `${step.id}-guardrail.png`)).catch(() => "");
        if (screenshotPath) evidence.push(screenshotPath);
        await writeRunLog(input.evidenceDir, events);
        return { status: "failure", runId, stepId: step.id, expected: "guardrail allow", observed: allowed.reason, evidence };
      }

      await appendLog(events, { level: "info", event: "replay_step", data: { stepId: step.id, action: step.action } });

      try {
        const stepResult = await performStep(surface.page, input.artifact.target.baseUrlPattern, step, input.params);
        if (stepResult.attempts) {
          await appendLog(events, { level: "info", event: "locator_resolved", data: { stepId: step.id, attempts: stepResult.attempts } });
        }
      } catch (error) {
        if (error instanceof LocatorResolutionError) {
          await appendLog(events, { level: "error", event: "locator_resolution_failed", data: { stepId: step.id, attempts: error.attempts } });
          const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, `${step.id}-locator-failed.png`)).catch(() => "");
          if (screenshotPath) evidence.push(screenshotPath);
          await writeRunLog(input.evidenceDir, events);
          return failure(runId, step.id, "at least one locator candidate to resolve", summarizeAttempts(error.attempts), evidence);
        }
        throw error;
      }

      const postResult = await handlePostAction({ surface, artifact: input.artifact, step, runId, evidenceDir: input.evidenceDir, events, evidence });
      if (postResult) return postResult;
    }

    const checkpointPassed = await verifyCheckpoint(surface.page, input.artifact.checkpoint);
    if (!checkpointPassed) {
      const observed = await observePage(surface.page);
      const screenshotPath = await saveScreenshot(surface.page, path.join(input.evidenceDir, "checkpoint-failed.png"));
      evidence.push(screenshotPath);
      await appendLog(events, { level: "error", event: "checkpoint_failed", data: { expected: input.artifact.checkpoint, observed: observed.text } });
      await writeRunLog(input.evidenceDir, events);
      return failure(runId, "checkpoint", input.artifact.checkpoint.value, observed.text, evidence);
    }
    await appendLog(events, { level: "info", event: "checkpoint_verified", data: { checkpoint: input.artifact.checkpoint } });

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

async function handlePostAction(ctx: {
  surface: SurfaceHandle;
  artifact: CapabilityArtifact;
  step: ArtifactStep;
  runId: string;
  evidenceDir: string;
  events: EvidenceEvent[];
  evidence: string[];
}): Promise<RunResult | undefined> {
  const { surface, artifact, step, runId, evidenceDir, events, evidence } = ctx;
  const handler = await checkErrorHandlers(surface.page, artifact.errorHandlers);
  if (handler) {
    const screenshotPath = await saveScreenshot(surface.page, path.join(evidenceDir, `${handler.outcome}.png`));
    evidence.push(screenshotPath);
    await appendLog(events, { level: "info", event: "known_outcome", data: handler });
    await writeRunLog(evidenceDir, events);
    if (handler.classification === "business_outcome") {
      return { status: "business_outcome", runId, outcome: handler.outcome, stepId: step.id, evidence };
    }
    if (handler.classification === "recoverable") {
      // No bounded auto-recovery (dismiss/retry) is implemented yet, so this
      // always reports recovered: false rather than swallowing the condition.
      return { status: "recoverable", runId, outcome: handler.outcome, stepId: step.id, recovered: false, evidence };
    }
    if (handler.classification === "failure") {
      return failure(runId, step.id, "no declared hard-failure condition to be present", `${handler.outcome}: matched "${handler.whenTextPresent}"`, evidence);
    }
  }
  return undefined;
}

type InterventionOutcome =
  | { type: "resumed" }
  | { type: "aborted" | "failed" | "pending"; result: RunResult };

/**
 * Implements the real pause -> human control -> resume lifecycle:
 *
 *   AUTOMATION_RUNNING -> INTERVENTION_REQUIRED -> AUTOMATION_PAUSED
 *     -> (external operator + resume commands act on the SAME live session)
 *     -> RESUME_REQUESTED -> AUTOMATION_RUNNING | FAILED
 *
 * This function never writes its own resume signal. `waitForResumeSignal`
 * blocks on the filesystem until a separate `resume` CLI invocation writes
 * one -- if nothing ever does, this call times out and replay reports a
 * failure rather than silently continuing.
 */
async function handleIntervention(ctx: {
  surface: SurfaceHandle;
  runId: string;
  artifact: CapabilityArtifact;
  step: ArtifactStep;
  evidenceDir: string;
  events: EvidenceEvent[];
  evidence: string[];
  operatorTimeoutMs?: number;
  blockForResume: boolean;
}): Promise<InterventionOutcome> {
  const { surface, runId, artifact, step, evidenceDir, events, evidence, operatorTimeoutMs, blockForResume } = ctx;

  const screenshotPath = await saveScreenshot(surface.page, path.join(evidenceDir, `${step.id}-intervention.png`)).catch(() => "");
  if (screenshotPath) evidence.push(screenshotPath);

  const request = await createInterventionRequest({
    evidenceDir,
    runId,
    capabilityId: artifact.capabilityId,
    stepId: step.id,
    reason: "risky_action_requires_handoff",
    currentUrl: surface.page.url(),
    screenshotPath,
    cdpEndpoint: surface.cdpEndpoint,
    humanActionHint: { action: step.action, target: step.target, value: step.value }
  });

  await recordControlPhase(request.controlLogPath, "INTERVENTION_REQUIRED", { stepId: step.id, reason: "risky_action_requires_handoff" });
  await appendLog(events, { level: "info", event: "intervention_created", data: { requestPath: request.requestPath, stepId: step.id, cdpEndpoint: surface.cdpEndpoint } });
  await recordControlPhase(request.controlLogPath, "AUTOMATION_PAUSED");
  await appendLog(events, { level: "info", event: "automation_paused", data: { stepId: step.id } });
  await writeRunLog(evidenceDir, events);

  if (!blockForResume) {
    return {
      type: "pending",
      result: { status: "intervention_required", runId, stepId: step.id, requestPath: request.requestPath, screenshotPath }
    };
  }

  let signal: ResumeSignal;
  try {
    signal = await waitForResumeSignal(request.resumeSignalPath, operatorTimeoutMs ?? 120_000);
  } catch {
    await recordControlPhase(request.controlLogPath, "FAILED", { reason: "resume_timeout" });
    await appendLog(events, { level: "error", event: "resume_timeout", data: { stepId: step.id, resumeSignalPath: request.resumeSignalPath } });
    await writeRunLog(evidenceDir, events);
    return {
      type: "failed",
      result: failure(runId, step.id, "an external resume signal within the timeout", "no resume signal was written by an operator process", evidence)
    };
  }

  // The `resume` CLI command already appended the RESUME_REQUESTED control
  // phase at the moment the operator issued it; this just records, in
  // replay's own run-log, when the paused process actually observed it.
  await appendLog(events, { level: "info", event: "resume_signal_observed", data: signal });

  const humanActions = await readOperatorActions(request.actionsLogPath).catch(() => []);
  await appendLog(events, { level: "info", event: "human_actions_recorded", data: { stepId: step.id, actions: humanActions } });

  if (signal.decision === "abort") {
    await recordControlPhase(request.controlLogPath, "FAILED", { reason: "operator_aborted" });
    await writeRunLog(evidenceDir, events);
    return {
      type: "aborted",
      result: failure(runId, step.id, "operator decision: resume", `operator aborted: ${signal.notes}`, evidence)
    };
  }

  await recordControlPhase(request.controlLogPath, "AUTOMATION_RUNNING");
  await appendLog(events, { level: "info", event: "automation_resumed", data: { stepId: step.id, operatorId: signal.operatorId } });
  await writeRunLog(evidenceDir, events);

  return { type: "resumed" };
}

function summarizeAttempts(attempts: { strategy: string; value: string; outcome: string; reason?: string }[]): string {
  return attempts.map((attempt) => `${attempt.strategy}:"${attempt.value}" -> ${attempt.outcome}${attempt.reason ? ` (${attempt.reason})` : ""}`).join("; ");
}

function failure(runId: string, stepId: string, expected: string, observed: string, evidence: string[]): RunResult {
  return { status: "failure", runId, stepId, expected, observed, evidence };
}
