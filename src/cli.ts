import { Command } from "commander";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { readdir, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { runDiscovery } from "./agent/discovery.js";
import { createOpenSubAccountArtifact } from "./agent/fixtures.js";
import { createPlanner, ScriptedPlanner, type PlannerProvider } from "./agent/planner.js";
import { readInterventionRequest, recordControlPhase, recordOperatorAction, writeResumeSignal } from "./handoff/handoff.js";
import { startMockBankApp } from "./mock-app/server.js";
import { writeJsonEvidence } from "./observability/evidence.js";
import { replayArtifact } from "./replay/replay.js";
import { LocatorResolutionError, attachToLiveSession, performStep, saveScreenshot } from "./surface/playwrightSurface.js";

const program = new Command();

program.name("computer-use-automation").description("Computer-use automation take-home project");

program.command("app")
  .description("Start the local mock legacy banking app")
  .option("-p, --port <port>", "Port", "4317")
  .action(async (options) => {
    const app = await startMockBankApp(Number(options.port));
    console.log(`Mock banking app running at ${app.baseUrl}`);
    process.on("SIGINT", async () => {
      await app.close();
      process.exit(0);
    });
  });

program.command("discover")
  .description("Run the observe-decide-act discovery loop and save an artifact")
  .option("--base-url <url>", "Target base URL")
  .option("--member-id <id>", "Member id", "12345")
  .option("--provider <provider>", "scripted, openai, openrouter, or auto", "auto")
  .option("--evidence-dir <dir>", "Evidence directory", "evidence/discovery")
  .action(async (options) => {
    const app = options.baseUrl ? undefined : await startMockBankApp(0);
    try {
      const baseUrl = options.baseUrl ?? app?.baseUrl;
      if (!baseUrl) throw new Error("Missing base URL");
      const planner = createPlanner(parseProvider(options.provider));
      const artifact = await runDiscovery({
        baseUrl,
        goal: `Look up member ${options.memberId} and read their current savings balance.`,
        planner,
        params: { memberId: options.memberId },
        evidenceDir: options.evidenceDir
      });
      console.log(`Saved artifact: ${path.join(options.evidenceDir, "artifact.json")}`);
      console.log(`Recorded ${artifact.steps.length} steps: ${artifact.provenance.bootstrapStepCount ?? 0} bootstrap + ${artifact.provenance.plannerDecisionCount ?? 0} genuine ${planner.name} decisions.`);
    } finally {
      await app?.close();
    }
  });

program.command("replay")
  .description("Replay a saved artifact without LLM decisions")
  .option("--artifact <path>", "Artifact path", "evidence/discovery/artifact.json")
  .option("--base-url <url>", "Override artifact target base URL")
  .option("--member-id <id>", "Member id", "12345")
  .option("--evidence-dir <dir>", "Evidence directory", "evidence/replay-success")
  .option("--operator-timeout <ms>", "How long to block waiting for an external resume signal", "120000")
  .option("--async-intervention", "Return intervention_required immediately instead of blocking for resume", false)
  .action(async (options) => {
    const artifact = JSON.parse(await readFile(options.artifact, "utf8"));
    if (options.baseUrl) {
      artifact.target.baseUrlPattern = options.baseUrl;
    }
    const result = await replayArtifact({
      artifact,
      params: { memberId: options.memberId },
      evidenceDir: options.evidenceDir,
      operatorTimeoutMs: Number(options.operatorTimeout),
      blockForResume: !options.asyncIntervention
    });
    await writeJsonEvidence(options.evidenceDir, "result.json", result);
    console.log(JSON.stringify(result, null, 2));
  });

program.command("operator")
  .description("Attach to the SAME live browser session a paused replay is using and perform the blocked action")
  .requiredOption("--request <path>", "Path to the intervention request JSON written by replay")
  .option("--operator-id <id>", "Operator identifier recorded in evidence", "demo-operator")
  .action(async (options) => {
    const request = await readInterventionRequest(options.request);
    await recordControlPhase(request.controlLogPath, "HUMAN_CONTROL", { operatorId: options.operatorId });

    const { browser, page } = await attachToLiveSession(request.cdpEndpoint);
    try {
      const requestDir = path.dirname(options.request);
      const viewScreenshot = path.join(requestDir, `${request.runId}-${request.stepId}-operator-view.png`);
      await saveScreenshot(page, viewScreenshot);
      console.log(`Operator attached to live session at ${request.cdpEndpoint}`);
      console.log(`Current page: ${page.url()}`);
      console.log(`Operator view saved: ${viewScreenshot}`);

      if (!request.humanActionHint) {
        await recordOperatorAction(request.actionsLogPath, {
          action: "review",
          outcome: "success",
          detail: "No automated action was blocked; operator reviewed the live session only."
        });
        console.log("No pending action hint on this request; recorded a review-only operator action.");
        return;
      }

      const hint = request.humanActionHint;
      const stepLike = {
        id: `${request.stepId}-operator-action`,
        action: hint.action,
        safetyClass: "risky" as const,
        target: hint.target,
        value: hint.value,
        expected: []
      };

      try {
        await performStep(page, "", stepLike, {});
        await recordOperatorAction(request.actionsLogPath, {
          action: hint.action,
          target: describeTarget(hint.target),
          outcome: "success",
          detail: `Operator performed the ${hint.action} action automation was blocked from taking, on the live session.`
        });
        console.log(`Operator performed blocked action "${hint.action}" on the live session.`);
      } catch (error) {
        const detail = error instanceof LocatorResolutionError
          ? `Locator resolution failed: tried ${error.attempts.length} candidate(s).`
          : error instanceof Error ? error.message : String(error);
        await recordOperatorAction(request.actionsLogPath, {
          action: hint.action,
          target: describeTarget(hint.target),
          outcome: "failed",
          detail
        });
        throw error;
      }
    } finally {
      // Disconnects this client only; the automation process that owns the
      // session is still running and the browser keeps going.
      await browser.close();
    }
  });

program.command("resume")
  .description("Signal a paused replay to resume after an operator has acted on the live session")
  .requiredOption("--request <path>", "Path to the intervention request JSON written by replay")
  .option("--decision <decision>", "resume or abort", "resume")
  .option("--operator-id <id>", "Operator identifier recorded in evidence", "demo-operator")
  .option("--notes <notes>", "Notes describing what the operator did/decided", "Reviewed the live session and approved resuming automation.")
  .action(async (options) => {
    if (options.decision !== "resume" && options.decision !== "abort") {
      throw new Error(`--decision must be "resume" or "abort", got "${options.decision}"`);
    }
    const request = await readInterventionRequest(options.request);
    await recordControlPhase(request.controlLogPath, "RESUME_REQUESTED", { operatorId: options.operatorId, decision: options.decision });
    await writeResumeSignal(request.resumeSignalPath, {
      operatorId: options.operatorId,
      decision: options.decision,
      notes: options.notes
    });
    console.log(`Resume signal written: ${request.resumeSignalPath} (decision: ${options.decision})`);
  });

program.command("demo")
  .description("Run discovery, success replay, not-found replay, and a real multi-process handoff")
  .action(async () => {
    const app = await startMockBankApp(0);
    try {
      const artifact = await runDiscovery({
        baseUrl: app.baseUrl,
        goal: "Look up member 12345 and read their current savings balance.",
        planner: new ScriptedPlanner(),
        params: { memberId: "12345" },
        evidenceDir: "evidence/discovery"
      });
      await writeJsonEvidence("evidence/discovery", "artifact.json", artifact);

      const success = await replayArtifact({ artifact, params: { memberId: "12345" }, evidenceDir: "evidence/replay-success" });
      await writeJsonEvidence("evidence/replay-success", "result.json", success);

      const notFound = await replayArtifact({ artifact, params: { memberId: "00000" }, evidenceDir: "evidence/replay-not-found" });
      await writeJsonEvidence("evidence/replay-not-found", "result.json", notFound);

      console.log("Discovery + replay evidence written under evidence/discovery, evidence/replay-success, evidence/replay-not-found.");
      console.log(`Replay success: ${success.status}`);
      console.log(`Replay not-found: ${notFound.status}`);

      console.log("Running the real handoff scenario (separate replay / operator / resume processes)...");
      const handoffResult = await runHandoffDemo(app.baseUrl);
      console.log(`Handoff replay final result: ${handoffResult.status}`);

      console.log("Demo complete. Evidence written under evidence/.");
    } finally {
      await app.close();
    }
  });

/**
 * Orchestrates the multi-process handoff lifecycle so `npm run demo`
 * produces the full evidence chain in one command:
 *
 *   1. Spawn `replay` as its own OS process against a risky capability. It
 *      launches its own browser and blocks the moment it hits the risky
 *      confirmation step.
 *   2. Poll for the intervention request file that process writes.
 *   3. Spawn `operator` as a separate OS process. It attaches to the same
 *      live browser via CDP (not a new browser) and performs the blocked
 *      click.
 *   4. Spawn `resume` as a third OS process to signal resume.
 *   5. Wait for the original `replay` process to notice the signal, resume,
 *      verify the checkpoint, and exit with the final structured result.
 *
 * Nothing here lets replay create or satisfy its own resume signal.
 */
async function runHandoffDemo(baseUrl: string) {
  const evidenceDir = "evidence/handoff";
  // Every demo run produces its own fresh evidence -- clear stale
  // intervention files from a previous run so we never accidentally match
  // one instead of the request this run is about to create.
  await rm(evidenceDir, { recursive: true, force: true });
  const artifactPath = path.join(evidenceDir, "artifact.json");
  const artifact = createOpenSubAccountArtifact({ baseUrl, evidenceRunId: "handoff-demo-fixture" });
  await writeJsonEvidence(evidenceDir, "artifact.json", artifact);

  const replayProcess = spawnCli([
    "replay",
    "--artifact", artifactPath,
    "--base-url", baseUrl,
    "--member-id", "12345",
    "--evidence-dir", evidenceDir,
    "--operator-timeout", "30000"
  ]);

  const interventionsDir = path.join(evidenceDir, "interventions");
  const requestPath = await waitForInterventionRequest(interventionsDir, "submit-final-account-creation", 15_000);

  const operatorProcess = await spawnCli(["operator", "--request", requestPath, "--operator-id", "demo-operator"]).result;
  if (operatorProcess.code !== 0) {
    throw new Error(`operator command failed:\n${operatorProcess.stdout}\n${operatorProcess.stderr}`);
  }
  console.log(operatorProcess.stdout.trim());

  const resumeProcess = await spawnCli([
    "resume",
    "--request", requestPath,
    "--decision", "resume",
    "--operator-id", "demo-operator",
    "--notes", "Reviewed the live confirmation screen and approved the new sub-account."
  ]).result;
  if (resumeProcess.code !== 0) {
    throw new Error(`resume command failed:\n${resumeProcess.stdout}\n${resumeProcess.stderr}`);
  }
  console.log(resumeProcess.stdout.trim());

  const replayOutcome = await replayProcess.result;
  if (replayOutcome.code !== 0) {
    throw new Error(`replay process failed:\n${replayOutcome.stdout}\n${replayOutcome.stderr}`);
  }
  const resultPath = path.join(evidenceDir, "result.json");
  return JSON.parse(await readFile(resultPath, "utf8"));
}

function spawnCli(args: string[]): { result: Promise<{ code: number; stdout: string; stderr: string }> } {
  const tsxBin = path.join(process.cwd(), "node_modules", ".bin", "tsx");
  const child = spawn(tsxBin, ["src/cli.ts", ...args], { cwd: process.cwd() });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  const result = new Promise<{ code: number; stdout: string; stderr: string }>((resolve) => {
    child.on("close", (code) => resolve({ code: code ?? 1, stdout, stderr }));
  });
  return { result };
}

async function waitForInterventionRequest(interventionsDir: string, stepId: string, timeoutMs: number): Promise<string> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (existsSync(interventionsDir)) {
      const files = await readdir(interventionsDir);
      const match = files.find((file) => file.endsWith(`-${stepId}.json`));
      if (match) return path.join(interventionsDir, match);
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`Timed out waiting for an intervention request for step "${stepId}" in ${interventionsDir}`);
}

function describeTarget(target: { url?: string; locators?: Array<{ strategy: string; value: string }> }): string {
  if (target.url) return target.url;
  const first = target.locators?.[0];
  return first ? `${first.strategy}:${first.value}` : "unknown";
}

await program.parseAsync(process.argv);

function parseProvider(value: string): PlannerProvider {
  if (value === "scripted" || value === "openai" || value === "openrouter" || value === "auto") {
    return value;
  }
  throw new Error(`Unsupported provider "${value}". Use scripted, openai, openrouter, or auto.`);
}
