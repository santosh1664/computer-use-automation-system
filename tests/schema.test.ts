import { describe, expect, it } from "vitest";
import { CapabilityArtifactSchema } from "../src/artifact/schema.js";

const artifact = {
  schemaVersion: "1.0",
  capabilityId: "member.lookup-savings-balance",
  name: "Lookup member savings balance",
  description: "Find a member and return their current savings balance.",
  target: {
    appFamily: "mock-legacy-bank",
    baseUrlPattern: "http://127.0.0.1:*",
    tenantCompatibility: ["demo-credit-union"],
    allowedRoutes: ["/", "/member/*"]
  },
  inputs: [
    { name: "memberId", type: "string", required: true, sensitive: true }
  ],
  outputs: [
    { name: "memberName", type: "string", selector: "[data-field='member-name']" },
    { name: "savingsBalance", type: "currency", selector: "[data-field='savings-balance']" }
  ],
  steps: [
    {
      id: "open-search",
      action: "navigate",
      safetyClass: "safe",
      target: { url: "/" },
      expected: ["Member Services"]
    },
    {
      id: "fill-member-id",
      action: "fill",
      safetyClass: "safe",
      target: {
        locators: [
          { strategy: "label", value: "Member ID", robustness: "Visible label survives table layout changes." }
        ]
      },
      value: "{{memberId}}",
      expected: ["Lookup"]
    }
  ],
  checkpoint: {
    type: "text",
    value: "Account Summary",
    timeoutMs: 5000
  },
  errorHandlers: [
    { outcome: "member_not_found", whenTextPresent: "No member found", classification: "business_outcome" }
  ],
  safety: {
    allowedOrigins: ["http://127.0.0.1"],
    allowedRoutePrefixes: ["/", "/member"],
    allowedActions: ["navigate", "fill", "click", "waitFor", "extract", "checkpoint"],
    riskyActionPolicy: "require_handoff"
  },
  provenance: {
    recordedBy: "scripted-planner",
    recordedAt: "2026-08-14T20:00:00.000Z",
    evidenceRunId: "discovery-demo"
  }
};

describe("CapabilityArtifactSchema", () => {
  it("accepts a versioned reviewable capability artifact", () => {
    expect(CapabilityArtifactSchema.parse(artifact).capabilityId).toBe("member.lookup-savings-balance");
  });

  it("rejects steps without locator or url targets", () => {
    const invalid = structuredClone(artifact);
    (invalid.steps[1] as { target: unknown }).target = {};

    expect(() => CapabilityArtifactSchema.parse(invalid)).toThrow();
  });

  it("accepts multiple ordered locator candidates with an optional role hint, and the extended provenance fields", () => {
    const withFallbackAndProvenance = structuredClone(artifact);
    (withFallbackAndProvenance.steps[1] as { target: { locators: unknown[] } }).target.locators = [
      { strategy: "label", value: "Member ID", robustness: "primary: accessible label" },
      { strategy: "role", value: "Member ID", role: "textbox", robustness: "fallback: accessible role" },
      { strategy: "css", value: "[data-testid='member-id']", robustness: "last resort: stable data attribute" }
    ];
    (withFallbackAndProvenance as { provenance: Record<string, unknown> }).provenance = {
      ...withFallbackAndProvenance.provenance,
      discoveryMethod: "llm-discovery",
      plannerDecisionCount: 3,
      bootstrapStepCount: 1
    };

    const parsed = CapabilityArtifactSchema.parse(withFallbackAndProvenance);
    expect(parsed.steps[1].target.locators).toHaveLength(3);
    expect(parsed.provenance.discoveryMethod).toBe("llm-discovery");
  });
});
