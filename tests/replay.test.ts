import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startMockBankApp } from "../src/mock-app/server.js";
import { createLookupBalanceArtifact } from "../src/agent/discovery.js";
import { replayArtifact } from "../src/replay/replay.js";

let app: Awaited<ReturnType<typeof startMockBankApp>>;

beforeEach(async () => {
  app = await startMockBankApp(0);
});

afterEach(async () => {
  await app.close();
});

describe("replayArtifact", () => {
  it("replays a saved artifact and extracts declared outputs", async () => {
    const artifact = createLookupBalanceArtifact({
      baseUrl: app.baseUrl,
      recordedBy: "test",
      evidenceRunId: "test-discovery"
    });

    const result = await replayArtifact({
      artifact,
      params: { memberId: "12345" },
      evidenceDir: ".evidence-tmp/replay-success"
    });

    expect(result.status).toBe("success");
    if (result.status === "success") {
      expect(result.outputs).toEqual({
        memberName: "Avery Johnson",
        savingsBalance: "$4,210.44"
      });
    }
  });

  it("returns member_not_found as a business outcome rather than a crash", async () => {
    const artifact = createLookupBalanceArtifact({
      baseUrl: app.baseUrl,
      recordedBy: "test",
      evidenceRunId: "test-discovery"
    });

    const result = await replayArtifact({
      artifact,
      params: { memberId: "00000" },
      evidenceDir: ".evidence-tmp/replay-not-found"
    });

    expect(result).toMatchObject({
      status: "business_outcome",
      outcome: "member_not_found"
    });
  });
});
