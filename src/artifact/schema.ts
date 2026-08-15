import { z } from "zod";

export const ActionTypeSchema = z.enum(["navigate", "click", "fill", "waitFor", "extract", "checkpoint"]);
export type ActionType = z.infer<typeof ActionTypeSchema>;

export const SafetyClassSchema = z.enum(["safe", "reversible", "risky"]);
export type SafetyClass = z.infer<typeof SafetyClassSchema>;

export const LocatorSchema = z.object({
  strategy: z.enum(["role", "label", "text", "css", "xpath"]),
  value: z.string().min(1),
  robustness: z.string().min(1),
  /** Accessible role name, used only when strategy is "role" (defaults to "button"). */
  role: z.string().optional()
});
export type Locator = z.infer<typeof LocatorSchema>;

const StepTargetSchema = z.object({
  url: z.string().optional(),
  locators: z.array(LocatorSchema).optional()
}).refine((target) => Boolean(target.url || (target.locators && target.locators.length > 0)), {
  message: "step target requires either url or locators"
});

export const StepSchema = z.object({
  id: z.string().min(1),
  action: ActionTypeSchema,
  safetyClass: SafetyClassSchema,
  target: StepTargetSchema,
  value: z.string().optional(),
  outputName: z.string().optional(),
  expected: z.array(z.string()).default([])
});
export type ArtifactStep = z.infer<typeof StepSchema>;

export const InputSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["string", "number", "boolean"]),
  required: z.boolean(),
  sensitive: z.boolean().default(false)
});
export type ArtifactInput = z.infer<typeof InputSchema>;

export const OutputSchema = z.object({
  name: z.string().min(1),
  type: z.enum(["string", "number", "currency", "boolean"]),
  selector: z.string().min(1)
});
export type ArtifactOutput = z.infer<typeof OutputSchema>;

export const CheckpointSchema = z.object({
  type: z.enum(["text", "url", "selector"]),
  value: z.string().min(1),
  timeoutMs: z.number().int().positive().default(5000)
});
export type Checkpoint = z.infer<typeof CheckpointSchema>;

export const ErrorHandlerSchema = z.object({
  outcome: z.string().min(1),
  whenTextPresent: z.string().min(1),
  classification: z.enum(["business_outcome", "recoverable", "failure"])
});
export type ErrorHandler = z.infer<typeof ErrorHandlerSchema>;

export const SafetyPolicySchema = z.object({
  allowedOrigins: z.array(z.string().min(1)),
  allowedRoutePrefixes: z.array(z.string().min(1)),
  allowedActions: z.array(ActionTypeSchema),
  riskyActionPolicy: z.enum(["block", "require_handoff", "allow_with_flag"])
});
export type SafetyPolicy = z.infer<typeof SafetyPolicySchema>;

export const CapabilityArtifactSchema = z.object({
  schemaVersion: z.literal("1.0"),
  capabilityId: z.string().min(1),
  name: z.string().min(1),
  description: z.string().min(1),
  target: z.object({
    appFamily: z.string().min(1),
    baseUrlPattern: z.string().min(1),
    tenantCompatibility: z.array(z.string().min(1)),
    allowedRoutes: z.array(z.string().min(1))
  }),
  inputs: z.array(InputSchema),
  outputs: z.array(OutputSchema),
  steps: z.array(StepSchema).min(1),
  checkpoint: CheckpointSchema,
  errorHandlers: z.array(ErrorHandlerSchema).default([]),
  safety: SafetyPolicySchema,
  provenance: z.object({
    recordedBy: z.string().min(1),
    recordedAt: z.string().datetime(),
    evidenceRunId: z.string().min(1),
    /** How the flow was produced -- llm-discovered, scripted, or hand-authored. */
    discoveryMethod: z.enum(["llm-discovery", "scripted-discovery", "handcrafted-fixture"]).optional(),
    /** Steps chosen by the planner, vs. system/bootstrap steps recorded without asking it. */
    plannerDecisionCount: z.number().int().nonnegative().optional(),
    bootstrapStepCount: z.number().int().nonnegative().optional()
  })
});
export type CapabilityArtifact = z.infer<typeof CapabilityArtifactSchema>;

export const RunResultSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("success"),
    runId: z.string(),
    outputs: z.record(z.unknown()),
    evidence: z.array(z.string())
  }),
  z.object({
    status: z.literal("business_outcome"),
    runId: z.string(),
    outcome: z.string(),
    stepId: z.string(),
    evidence: z.array(z.string())
  }),
  z.object({
    status: z.literal("recoverable"),
    runId: z.string(),
    outcome: z.string(),
    stepId: z.string(),
    recovered: z.boolean(),
    evidence: z.array(z.string())
  }),
  z.object({
    status: z.literal("failure"),
    runId: z.string(),
    stepId: z.string(),
    expected: z.string(),
    observed: z.string(),
    evidence: z.array(z.string())
  }),
  z.object({
    status: z.literal("intervention_required"),
    runId: z.string(),
    stepId: z.string(),
    requestPath: z.string(),
    screenshotPath: z.string()
  })
]);
export type RunResult = z.infer<typeof RunResultSchema>;

export function substituteParams(value: string | undefined, params: Record<string, unknown>): string | undefined {
  if (!value) return value;
  return value.replace(/\{\{([a-zA-Z0-9_]+)\}\}/g, (_, key: string) => {
    const replacement = params[key];
    return replacement === undefined || replacement === null ? "" : String(replacement);
  });
}
