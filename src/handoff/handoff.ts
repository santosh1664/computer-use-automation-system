import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import type { ArtifactStep } from "../artifact/schema.js";

/**
 * The control-transfer lifecycle a replay run moves through when it hits a
 * condition it can't safely finish on its own:
 *
 *   AUTOMATION_RUNNING -> INTERVENTION_REQUIRED -> AUTOMATION_PAUSED
 *     -> HUMAN_CONTROL -> RESUME_REQUESTED -> AUTOMATION_RUNNING
 *     -> COMPLETED | FAILED
 *
 * Every transition is appended to a control-log file so the full lifecycle
 * of a single intervention is reconstructable from evidence alone.
 */
export type ControlPhase =
  | "AUTOMATION_RUNNING"
  | "INTERVENTION_REQUIRED"
  | "AUTOMATION_PAUSED"
  | "HUMAN_CONTROL"
  | "RESUME_REQUESTED"
  | "COMPLETED"
  | "FAILED";

export type HumanActionHint = {
  action: ArtifactStep["action"];
  target: ArtifactStep["target"];
  value?: string;
};

export type InterventionInput = {
  evidenceDir: string;
  runId: string;
  capabilityId: string;
  stepId: string;
  reason: string;
  currentUrl: string;
  screenshotPath: string;
  /** CDP endpoint of the exact live browser the automation is using. */
  cdpEndpoint: string;
  /** What the automation was blocked from doing, so the operator command can act on the same target without a human having to guess it. */
  humanActionHint?: HumanActionHint;
};

export type InterventionRequest = {
  requestPath: string;
  resumeSignalPath: string;
  controlLogPath: string;
  actionsLogPath: string;
};

export type ResumeSignal = {
  operatorId: string;
  decision: "resume" | "abort";
  notes: string;
};

export type OperatorAction = {
  timestamp: string;
  action: string;
  target?: string;
  outcome: "success" | "failed";
  detail?: string;
};

function requestBasePath(evidenceDir: string, runId: string, stepId: string): string {
  return path.join(evidenceDir, "interventions", `${runId}-${stepId}`);
}

export async function createInterventionRequest(input: InterventionInput): Promise<InterventionRequest> {
  const dir = path.join(input.evidenceDir, "interventions");
  await mkdir(dir, { recursive: true });
  const base = requestBasePath(input.evidenceDir, input.runId, input.stepId);
  const requestPath = `${base}.json`;
  const resumeSignalPath = `${base}.resume.json`;
  const controlLogPath = `${base}.control-log.json`;
  const actionsLogPath = `${base}.operator-actions.json`;

  await writeFile(requestPath, `${JSON.stringify({
    runId: input.runId,
    capabilityId: input.capabilityId,
    stepId: input.stepId,
    reason: input.reason,
    currentUrl: input.currentUrl,
    screenshotPath: input.screenshotPath,
    cdpEndpoint: input.cdpEndpoint,
    humanActionHint: input.humanActionHint,
    resumeSignalPath,
    controlLogPath,
    actionsLogPath,
    control: {
      owner: "human_operator",
      phase: "INTERVENTION_REQUIRED" satisfies ControlPhase,
      session: "same_live_browser_session"
    },
    createdAt: new Date().toISOString()
  }, null, 2)}\n`);
  await writeFile(controlLogPath, "[]\n");
  await writeFile(actionsLogPath, "[]\n");

  return { requestPath, resumeSignalPath, controlLogPath, actionsLogPath };
}

export async function recordControlPhase(controlLogPath: string, phase: ControlPhase, detail?: Record<string, unknown>): Promise<void> {
  const existing = existsSync(controlLogPath) ? JSON.parse(await readFile(controlLogPath, "utf8")) : [];
  existing.push({ timestamp: new Date().toISOString(), phase, ...(detail ? { detail } : {}) });
  await writeFile(controlLogPath, `${JSON.stringify(existing, null, 2)}\n`);
}

export async function recordOperatorAction(actionsLogPath: string, action: Omit<OperatorAction, "timestamp">): Promise<void> {
  const existing = existsSync(actionsLogPath) ? JSON.parse(await readFile(actionsLogPath, "utf8")) : [];
  existing.push({ timestamp: new Date().toISOString(), ...action });
  await writeFile(actionsLogPath, `${JSON.stringify(existing, null, 2)}\n`);
}

export async function readOperatorActions(actionsLogPath: string): Promise<OperatorAction[]> {
  if (!existsSync(actionsLogPath)) return [];
  return JSON.parse(await readFile(actionsLogPath, "utf8")) as OperatorAction[];
}

export async function readInterventionRequest(requestPath: string): Promise<{
  runId: string;
  capabilityId: string;
  stepId: string;
  reason: string;
  currentUrl: string;
  cdpEndpoint: string;
  humanActionHint?: HumanActionHint;
  resumeSignalPath: string;
  controlLogPath: string;
  actionsLogPath: string;
}> {
  return JSON.parse(await readFile(requestPath, "utf8"));
}

/**
 * Blocks the calling process until an external process writes a resume
 * signal file (see the `resume` CLI command). Nothing in this module
 * writes its own resume signal.
 */
export async function waitForResumeSignal(resumeSignalPath: string, timeoutMs: number): Promise<ResumeSignal> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(resumeSignalPath)) {
      return JSON.parse(await readFile(resumeSignalPath, "utf8")) as ResumeSignal;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for an external resume signal at ${resumeSignalPath}`);
}

export async function writeResumeSignal(resumeSignalPath: string, signal: ResumeSignal): Promise<void> {
  await writeFile(resumeSignalPath, `${JSON.stringify(signal, null, 2)}\n`);
}
