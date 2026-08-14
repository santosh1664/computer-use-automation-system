import { describe, expect, it } from "vitest";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterventionRequest, waitForResumeSignal } from "../src/handoff/handoff.js";

describe("handoff", () => {
  it("writes an intervention request and reads a resume signal", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "handoff-"));
    const request = await createInterventionRequest({
      evidenceDir: dir,
      runId: "run-1",
      capabilityId: "capability",
      stepId: "submit-final",
      reason: "risky_action_requires_handoff",
      currentUrl: "http://127.0.0.1/member/12345/open-sub-account",
      screenshotPath: `${dir}/screenshot.png`
    });

    const requestBody = JSON.parse(await readFile(request.requestPath, "utf8"));
    expect(requestBody.control.owner).toBe("human_operator");

    await writeFile(request.resumeSignalPath, JSON.stringify({
      operatorId: "operator-7",
      decision: "resume",
      notes: "Reviewed confirmation screen."
    }));

    const signal = await waitForResumeSignal(request.resumeSignalPath, 1000);
    expect(signal.operatorId).toBe("operator-7");
  });
});
