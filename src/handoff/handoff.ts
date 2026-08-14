import { mkdir, readFile, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";

export type InterventionInput = {
  evidenceDir: string;
  runId: string;
  capabilityId: string;
  stepId: string;
  reason: string;
  currentUrl: string;
  screenshotPath: string;
};

export type InterventionRequest = {
  requestPath: string;
  resumeSignalPath: string;
};

export type ResumeSignal = {
  operatorId: string;
  decision: "resume" | "abort";
  notes: string;
};

export async function createInterventionRequest(input: InterventionInput): Promise<InterventionRequest> {
  const dir = path.join(input.evidenceDir, "interventions");
  await mkdir(dir, { recursive: true });
  const requestPath = path.join(dir, `${input.runId}-${input.stepId}.json`);
  const resumeSignalPath = path.join(dir, `${input.runId}-${input.stepId}.resume.json`);
  await writeFile(requestPath, `${JSON.stringify({
    runId: input.runId,
    capabilityId: input.capabilityId,
    stepId: input.stepId,
    reason: input.reason,
    currentUrl: input.currentUrl,
    screenshotPath: input.screenshotPath,
    resumeSignalPath,
    control: {
      owner: "human_operator",
      automationState: "paused",
      session: "same_playwright_page"
    },
    createdAt: new Date().toISOString()
  }, null, 2)}\n`);
  return { requestPath, resumeSignalPath };
}

export async function waitForResumeSignal(resumeSignalPath: string, timeoutMs: number): Promise<ResumeSignal> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(resumeSignalPath)) {
      return JSON.parse(await readFile(resumeSignalPath, "utf8")) as ResumeSignal;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for resume signal at ${resumeSignalPath}`);
}
