import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createOpenSubAccountArtifact } from "../src/agent/fixtures.js";
import {
  createInterventionRequest,
  readOperatorActions,
  recordOperatorAction,
  waitForResumeSignal,
  writeResumeSignal
} from "../src/handoff/handoff.js";
import { startMockBankApp } from "../src/mock-app/server.js";
import { replayArtifact } from "../src/replay/replay.js";
import { attachToLiveSession, performStep } from "../src/surface/playwrightSurface.js";

describe("handoff request/resume file mechanics", () => {
  it("writes an intervention request and control/actions logs, and blocks until an external resume signal is written", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "handoff-"));
    const request = await createInterventionRequest({
      evidenceDir: dir,
      runId: "run-1",
      capabilityId: "capability",
      stepId: "submit-final",
      reason: "risky_action_requires_handoff",
      currentUrl: "http://127.0.0.1/member/12345/open-sub-account",
      screenshotPath: `${dir}/screenshot.png`,
      cdpEndpoint: "http://127.0.0.1:9999"
    });

    const requestBody = JSON.parse(await readFile(request.requestPath, "utf8"));
    expect(requestBody.control.owner).toBe("human_operator");
    expect(requestBody.cdpEndpoint).toBe("http://127.0.0.1:9999");
    expect(existsSync(request.controlLogPath)).toBe(true);
    expect(existsSync(request.actionsLogPath)).toBe(true);

    // The resume signal genuinely has not been written yet -- waiting for it
    // with a short timeout must fail, proving nothing here resolves itself.
    await expect(waitForResumeSignal(request.resumeSignalPath, 200)).rejects.toThrow(/Timed out/);

    await recordOperatorAction(request.actionsLogPath, { action: "click", target: "role:Confirm", outcome: "success" });
    const actions = await readOperatorActions(request.actionsLogPath);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ action: "click", outcome: "success" });

    // Only once an external write happens does the wait resolve.
    await writeResumeSignal(request.resumeSignalPath, { operatorId: "operator-7", decision: "resume", notes: "Reviewed confirmation screen." });
    const signal = await waitForResumeSignal(request.resumeSignalPath, 1000);
    expect(signal.operatorId).toBe("operator-7");
  });
});

describe("same-live-session control transfer", () => {
  let app: Awaited<ReturnType<typeof startMockBankApp>>;

  beforeEach(async () => {
    app = await startMockBankApp(0);
  });

  afterEach(async () => {
    await app.close();
  });

  it("lets a second client attached via CDP see and act on the exact page a paused replay is using, then resumes to completion after an external signal", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "handoff-live-"));
    const artifact = createOpenSubAccountArtifact({ baseUrl: app.baseUrl, evidenceRunId: "test-run" });

    const replayPromise = replayArtifact({
      artifact,
      params: { memberId: "12345" },
      evidenceDir,
      operatorTimeoutMs: 10_000
    });

    // Poll for the intervention request replay itself must create -- this
    // is the same infra replay.ts uses internally, exercised end-to-end
    // rather than stubbed.
    const requestPath = path.join(evidenceDir, "interventions", `${await firstRunId(evidenceDir)}-submit-final-account-creation.json`);
    await waitForFile(requestPath, 5000);
    const request = JSON.parse(await readFile(requestPath, "utf8"));

    expect(request.control.phase).toBe("INTERVENTION_REQUIRED");
    expect(request.cdpEndpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(request.humanActionHint).toMatchObject({ action: "click" });

    // Attach as a second, independent Playwright client -- simulating the
    // separate `operator` process -- to the SAME live session, not a fresh
    // browser.
    const { browser: operatorBrowser, page: operatorPage } = await attachToLiveSession(request.cdpEndpoint);
    expect(operatorPage.url()).toBe(request.currentUrl);

    await performStep(operatorPage, "", {
      id: "operator-action",
      action: request.humanActionHint.action,
      safetyClass: "risky",
      target: request.humanActionHint.target,
      value: request.humanActionHint.value,
      expected: []
    }, {});
    await recordOperatorAction(request.actionsLogPath, { action: "click", target: "role:Submit final account creation", outcome: "success" });
    await operatorBrowser.close();

    // Nothing but this external write can unblock the paused replay.
    await writeResumeSignal(request.resumeSignalPath, { operatorId: "test-operator", decision: "resume", notes: "approved" });

    const result = await replayPromise;
    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.outputs.subAccountId).toMatch(/^SUB-\d+$/);
    }

    const controlLog = JSON.parse(await readFile(request.controlLogPath, "utf8"));
    const phases = controlLog.map((entry: { phase: string }) => entry.phase);
    expect(phases).toEqual(["INTERVENTION_REQUIRED", "AUTOMATION_PAUSED", "AUTOMATION_RUNNING"]);

    const actions = await readOperatorActions(request.actionsLogPath);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({ action: "click", outcome: "success" });
  });

  it("fails cleanly when no external process ever resumes a paused replay", async () => {
    const evidenceDir = await mkdtemp(path.join(tmpdir(), "handoff-timeout-"));
    const artifact = createOpenSubAccountArtifact({ baseUrl: app.baseUrl, evidenceRunId: "test-run-timeout" });

    const result = await replayArtifact({
      artifact,
      params: { memberId: "12345" },
      evidenceDir,
      operatorTimeoutMs: 300
    });

    expect(result.status).toBe("failure");
    if (result.status === "failure") {
      expect(result.observed).toMatch(/no resume signal/);
    }
  });
});

async function firstRunId(evidenceDir: string): Promise<string> {
  const started = Date.now();
  const interventionsDir = path.join(evidenceDir, "interventions");
  while (Date.now() - started < 5000) {
    if (existsSync(interventionsDir)) {
      const files = await readdir(interventionsDir);
      const match = files.find((file) => file.endsWith("-submit-final-account-creation.json"));
      if (match) return match.replace(/-submit-final-account-creation\.json$/, "");
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error("Timed out waiting for intervention request run id");
}

async function waitForFile(filePath: string, timeoutMs: number): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(filePath)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out waiting for ${filePath}`);
}
