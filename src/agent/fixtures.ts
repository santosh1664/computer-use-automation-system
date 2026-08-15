import { CapabilityArtifactSchema, type CapabilityArtifact } from "../artifact/schema.js";

/**
 * Hand-authored capability used to exercise the risky-action / handoff path.
 * Not a discovery-run output -- provenance is marked "handcrafted-fixture"
 * so it isn't mistaken for one. Uses the same schema, replay engine, and
 * guardrail model as the discovered `member.lookup-savings-balance` capability.
 */
export function createOpenSubAccountArtifact(input: { baseUrl: string; evidenceRunId: string }): CapabilityArtifact {
  return CapabilityArtifactSchema.parse({
    schemaVersion: "1.0",
    capabilityId: "member.open-sub-account",
    name: "Open a new member sub-account",
    description: "Navigate to a member's sub-account confirmation screen and submit the final, irreversible account-creation action.",
    target: {
      appFamily: "mock-legacy-bank",
      baseUrlPattern: input.baseUrl,
      tenantCompatibility: ["demo-credit-union"],
      allowedRoutes: ["/member/*"]
    },
    inputs: [{ name: "memberId", type: "string", required: true, sensitive: true }],
    outputs: [
      { name: "subAccountId", type: "string", selector: "[data-field='sub-account-id']" }
    ],
    steps: [
      {
        id: "open-confirmation-screen",
        action: "navigate",
        safetyClass: "safe",
        target: { url: "/member/{{memberId}}/open-sub-account" },
        expected: ["Confirm new sub-account"]
      },
      {
        id: "submit-final-account-creation",
        action: "click",
        safetyClass: "risky",
        target: {
          locators: [
            { strategy: "role", value: "Submit final account creation", role: "button", robustness: "Visible confirmation button with explicit, unambiguous business copy." }
          ]
        },
        expected: ["Sub-account created"]
      }
    ],
    checkpoint: { type: "text", value: "Sub-account created", timeoutMs: 5000 },
    errorHandlers: [
      { outcome: "member_not_found", whenTextPresent: "No member found", classification: "business_outcome" }
    ],
    safety: {
      allowedOrigins: ["http://127.0.0.1"],
      allowedRoutePrefixes: ["/member"],
      allowedActions: ["navigate", "fill", "click", "waitFor", "extract", "checkpoint"],
      riskyActionPolicy: "require_handoff"
    },
    provenance: {
      recordedBy: "handcrafted-fixture",
      recordedAt: new Date().toISOString(),
      evidenceRunId: input.evidenceRunId,
      discoveryMethod: "handcrafted-fixture"
    }
  });
}
