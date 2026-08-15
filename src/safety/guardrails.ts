import type { ActionType, SafetyClass, SafetyPolicy } from "../artifact/schema.js";

type GuardrailInput = {
  safety: SafetyPolicy;
  url: string;
  action: ActionType;
  safetyClass: SafetyClass;
};

export type GuardrailResult =
  | { allowed: true; flagged?: boolean }
  | {
      allowed: false;
      reason: "origin_not_allowed" | "route_not_allowed" | "action_not_allowed" | "risky_action_blocked" | "risky_action_requires_handoff";
    };

/**
 * "/" is treated as the literal root route, not a wildcard, so it can't
 * accidentally match every path. Policies that want every route on an
 * allowed origin have to say so explicitly with "*".
 */
export function isRouteAllowed(pathname: string, allowedRoutePrefixes: string[]): boolean {
  return allowedRoutePrefixes.some((prefix) => {
    if (prefix === "*") return true;
    if (prefix === "/") return pathname === "/";
    const normalized = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
    return pathname === normalized || pathname.startsWith(`${normalized}/`);
  });
}

export function checkActionAllowed(input: GuardrailInput): GuardrailResult {
  const parsed = new URL(input.url);
  if (!input.safety.allowedOrigins.some((origin) => parsed.origin === origin || parsed.origin.startsWith(`${origin}:`))) {
    return { allowed: false, reason: "origin_not_allowed" };
  }

  if (!isRouteAllowed(parsed.pathname, input.safety.allowedRoutePrefixes)) {
    return { allowed: false, reason: "route_not_allowed" };
  }

  if (!input.safety.allowedActions.includes(input.action)) {
    return { allowed: false, reason: "action_not_allowed" };
  }

  if (input.safetyClass === "risky") {
    if (input.safety.riskyActionPolicy === "block") {
      return { allowed: false, reason: "risky_action_blocked" };
    }
    if (input.safety.riskyActionPolicy === "require_handoff") {
      return { allowed: false, reason: "risky_action_requires_handoff" };
    }
    return { allowed: true, flagged: true };
  }

  return { allowed: true };
}
