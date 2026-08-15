import { describe, expect, it } from "vitest";
import type { SafetyPolicy } from "../src/artifact/schema.js";
import { checkActionAllowed } from "../src/safety/guardrails.js";
import { redactSensitive } from "../src/observability/redaction.js";

const safety: SafetyPolicy = {
  allowedOrigins: ["http://127.0.0.1"],
  allowedRoutePrefixes: ["/", "/member"],
  allowedActions: ["navigate", "fill", "click", "waitFor", "extract", "checkpoint"],
  riskyActionPolicy: "require_handoff" as const
};

describe("guardrails", () => {
  it("allows safe configured actions on allowed routes", () => {
    const result = checkActionAllowed({
      safety,
      url: "http://127.0.0.1:4317/member/12345",
      action: "click",
      safetyClass: "safe"
    });

    expect(result.allowed).toBe(true);
  });

  it("blocks actions outside the allowed origin", () => {
    const result = checkActionAllowed({
      safety,
      url: "https://example.com/member/12345",
      action: "click",
      safetyClass: "safe"
    });

    expect(result).toMatchObject({ allowed: false, reason: "origin_not_allowed" });
  });

  it("blocks routes on an allowed origin that are not in the allowlist", () => {
    const result = checkActionAllowed({
      safety,
      url: "http://127.0.0.1:4317/admin/wire-transfer",
      action: "click",
      safetyClass: "safe"
    });

    expect(result).toMatchObject({ allowed: false, reason: "route_not_allowed" });
  });

  it("treats a bare \"/\" prefix as the literal root route, not a wildcard", () => {
    const result = checkActionAllowed({
      safety,
      url: "http://127.0.0.1:4317/settings",
      action: "click",
      safetyClass: "safe"
    });

    expect(result).toMatchObject({ allowed: false, reason: "route_not_allowed" });
  });

  it("allows every route only when the policy explicitly says so with \"*\"", () => {
    const wildcardSafety: SafetyPolicy = { ...safety, allowedRoutePrefixes: ["*"] };
    const result = checkActionAllowed({
      safety: wildcardSafety,
      url: "http://127.0.0.1:4317/anything/at/all",
      action: "click",
      safetyClass: "safe"
    });

    expect(result.allowed).toBe(true);
  });

  it("blocks action types outside the allowlist", () => {
    const restricted: SafetyPolicy = { ...safety, allowedActions: ["navigate"] };
    const result = checkActionAllowed({
      safety: restricted,
      url: "http://127.0.0.1:4317/member/12345",
      action: "click",
      safetyClass: "safe"
    });

    expect(result).toMatchObject({ allowed: false, reason: "action_not_allowed" });
  });

  it("requires handoff for risky actions under conservative policy", () => {
    const result = checkActionAllowed({
      safety,
      url: "http://127.0.0.1:4317/member/12345/open-sub-account",
      action: "click",
      safetyClass: "risky"
    });

    expect(result).toMatchObject({ allowed: false, reason: "risky_action_requires_handoff" });
  });
});

describe("redaction", () => {
  it("redacts secrets and account-like values", () => {
    const redacted = redactSensitive({
      memberId: "12345",
      accountNumber: "998877665544",
      authorization: "Bearer sk-secret-token",
      note: "lookup for member 12345"
    });

    expect(JSON.stringify(redacted)).not.toContain("998877665544");
    expect(JSON.stringify(redacted)).not.toContain("sk-secret-token");
    expect(redacted.memberId).toBe("[REDACTED:sensitive]");
  });
});
