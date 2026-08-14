import { Command } from "commander";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { runDiscovery } from "./agent/discovery.js";
import { createPlanner, ScriptedPlanner, type PlannerProvider } from "./agent/planner.js";
import { createInterventionRequest, waitForResumeSignal } from "./handoff/handoff.js";
import { startMockBankApp } from "./mock-app/server.js";
import { writeJsonEvidence } from "./observability/evidence.js";
import { replayArtifact } from "./replay/replay.js";
import { createSurface, saveScreenshot } from "./surface/playwrightSurface.js";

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
      console.log(`Recorded ${artifact.steps.length} replayable steps with ${planner.name}`);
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
  .action(async (options) => {
    const artifact = JSON.parse(await readFile(options.artifact, "utf8"));
    if (options.baseUrl) {
      artifact.target.baseUrlPattern = options.baseUrl;
    }
    const result = await replayArtifact({
      artifact,
      params: { memberId: options.memberId },
      evidenceDir: options.evidenceDir
    });
    await writeJsonEvidence(options.evidenceDir, "result.json", result);
    console.log(JSON.stringify(result, null, 2));
  });

program.command("handoff")
  .description("Demonstrate same-session handoff for a risky confirmation step")
  .option("--base-url <url>", "Target base URL")
  .option("--evidence-dir <dir>", "Evidence directory", "evidence/handoff")
  .action(async (options) => {
    const app = options.baseUrl ? undefined : await startMockBankApp(0);
    try {
      const baseUrl = options.baseUrl ?? app?.baseUrl;
      if (!baseUrl) throw new Error("Missing base URL");
      const request = await demoHandoff(baseUrl, options.evidenceDir);
      console.log(`Intervention request: ${request.requestPath}`);
      console.log(`Resume signal: ${request.resumeSignalPath}`);
    } finally {
      await app?.close();
    }
  });

program.command("demo")
  .description("Run discovery, success replay, not-found replay, and handoff evidence")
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

      const handoff = await demoHandoff(app.baseUrl, "evidence/handoff");
      await writeJsonEvidence("evidence/handoff", "summary.json", handoff);

      console.log("Demo complete.");
      console.log("Evidence written under evidence/");
      console.log(`Replay success: ${success.status}`);
      console.log(`Replay not-found: ${notFound.status}`);
      console.log(`Handoff request: ${handoff.requestPath}`);
    } finally {
      await app.close();
    }
  });

async function demoHandoff(baseUrl: string, evidenceDir: string) {
  const surface = await createSurface(true);
  try {
    await surface.page.goto(new URL("/member/12345/open-sub-account", baseUrl).toString());
    const screenshotPath = await saveScreenshot(surface.page, path.join(evidenceDir, "risky-confirmation.png"));
    const request = await createInterventionRequest({
      evidenceDir,
      runId: "handoff-demo",
      capabilityId: "member.open-sub-account",
      stepId: "submit-final-account-creation",
      reason: "risky_action_requires_handoff",
      currentUrl: surface.page.url(),
      screenshotPath
    });
    await writeFile(request.resumeSignalPath, `${JSON.stringify({
      operatorId: "demo-operator",
      decision: "resume",
      notes: "Operator reviewed risky confirmation screen; demo resumes without submitting final action."
    }, null, 2)}\n`);
    const signal = await waitForResumeSignal(request.resumeSignalPath, 1000);
    await writeJsonEvidence(evidenceDir, "handoff-audit.json", {
      request,
      signal,
      control: { owner: "automation", automationState: "resumed", session: "same_playwright_page" }
    });
    return request;
  } finally {
    await surface.close();
  }
}

await program.parseAsync(process.argv);

function parseProvider(value: string): PlannerProvider {
  if (value === "scripted" || value === "openai" || value === "openrouter" || value === "auto") {
    return value;
  }
  throw new Error(`Unsupported provider "${value}". Use scripted, openai, openrouter, or auto.`);
}
