# Architecture

The system is a TypeScript CLI built around a local legacy-style banking mock app and a Playwright surface adapter. The target app is intentionally plain: table layouts, sparse semantic structure, and runtime states that matter more than visual drift. The key flow is `goal -> discovery -> artifact -> deterministic replay -> structured result`.

Discovery uses a planner interface. `OpenAIPlanner` can call a live LLM through the Responses API when `OPENAI_API_KEY` is set; `OpenRouterPlanner` can call OpenRouter chat completions when `OPENROUTER_API_KEY` is set and defaults to the free `openrouter/free` router; `ScriptedPlanner` follows the same observe-decide-act contract for offline testing and local evidence generation. The default `auto` provider tries OpenAI, then OpenRouter, then scripted. The replay path never calls the planner. It loads a saved artifact, validates inputs, enforces guardrails before every action, executes the recorded steps, checks known exceptional states, verifies the final checkpoint, extracts outputs, and writes evidence.

The most important boundary is `PlaywrightSurface`. It owns browser-specific perception and actions. The artifact records stable action intent, locator candidates, checkpoints, inputs, and outputs rather than raw Playwright code. That keeps the capability contract reviewable and gives a natural seam for future accessibility-tree or desktop adapters.

# Artifact schema

The artifact is versioned JSON with `schemaVersion`, `capabilityId`, target metadata, typed inputs, typed outputs, ordered steps, checkpoint, error handlers, safety policy, and provenance. The example capability is `member.lookup-savings-balance`.

Each step declares an action type, safety class, target, optional parameterized value, and expected observations. Targets can use a route or locator candidates. Locators include strategy, value, and a short robustness rationale so a reviewer can understand why the selector should survive ordinary UI maintenance. Inputs support sensitivity flags; the member ID is parameterized as `{{memberId}}`, not stored as a raw discovery value in the reusable flow.

Outputs are declared by name, type, and selector. For this vertical slice the artifact returns `memberName` and `savingsBalance`. The schema is implemented with Zod and covered by tests.

# Determinism & error handling

Replay is deterministic because it does not ask an LLM what to do. It substitutes typed parameters into recorded steps, resolves locator candidates in priority order, waits for explicit browser states, checks error handlers after each action, and verifies the final checkpoint before returning success.

The result contract separates outcomes:

- `success`: outputs extracted after checkpoint verification.
- `business_outcome`: expected domain states such as `member_not_found`, `validation_error`, and `permission_denied`.
- `recoverable`: reserved for known transient states such as dismissed dialogs or retryable slow loads.
- `failure`: hard stop with step id, expected state, observed state, and evidence.
- `intervention_required`: automation paused for human control.

The demo includes one successful replay and one not-found replay, proving that `member_not_found` is not treated as a crash.

# Heterogeneity & multi-tenant

The implemented surface is web, but the artifact deliberately avoids depending on raw DOM transcripts. A future desktop or hostile legacy-web adapter would implement the same operations: observe state, resolve a locator strategy, act, extract output, screenshot, and report known states. For desktop apps, locator strategies could map to accessibility names, OCR regions, or coordinate anchors while preserving the same artifact-level action contract.

For multi-tenant reuse, artifacts should be keyed by app family and vendor product version, with tenant compatibility metadata and per-tenant overrides for route patterns, copy differences, or locator preferences. Drift detection would compare checkpoint failures, locator fallback frequency, and output extraction failures across tenants. Stable base artifacts would remain shared; tenant-specific differences would be small override layers rather than separate recordings.

# Escalation & handoff

The handoff implementation is intentionally minimal but real. On a risky or blocked state, the system writes an intervention request under `evidence/handoff/interventions/`, captures a screenshot, marks control ownership as `human_operator`, and waits for a resume signal file. The demo writes a resume signal to show the control-transfer contract and records a handoff audit event.

In production, the request file would be replaced by an operator queue and browser-sharing console. The important seam is already present: automation pauses on the same Playwright page, a human acts on that live session, and automation resumes or aborts based on an explicit signal.

# Safety

Guardrails enforce allowed origins, route prefixes, action types, and a risky-action policy. The demo policy allows read-only lookup actions and requires handoff for risky actions such as final account creation. Redaction is applied before evidence is written, covering secret-like keys, tokens, authorization headers, account-like numbers, and sensitive input fields.

The system does not store credentials, tokens, or full regulated data in artifacts. The local app uses synthetic data only.

# Cuts

The project does not include a full real-time operator console, artifact approval workflow, distributed queue, desktop adapter, or cross-tenant canonicalization engine. Live OpenRouter evidence is included under `evidence/discovery-openrouter/` using the free `nvidia/nemotron-3.5-lightning:free` model; direct OpenAI evidence is not included because no direct OpenAI key was available.

With more time, I would add artifact approval states, multi-run stability scoring, bounded LLM recovery for one failed replay step, route/value canonicalization for tenant variants, and a small browser-based operator console.
