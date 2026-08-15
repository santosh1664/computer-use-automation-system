# Architecture

A TypeScript CLI built around a local legacy-style banking mock app (table layouts, sparse semantic structure) and a Playwright surface adapter. Flow: `goal -> discovery -> artifact -> deterministic replay -> structured result`.

Discovery uses a planner interface: `OpenAIPlanner` (Responses API), `OpenRouterPlanner` (chat completions), and `ScriptedPlanner` (same observe-decide-act contract, no network calls, used for offline tests and local evidence). `auto` tries OpenAI, then OpenRouter, then scripted.

The discovery loop asks the planner for a decision on every actionable turn — there's no auto-click-after-fill or any other action the harness invents on its behalf. The one exception is a single bootstrap navigation to the caller-supplied target before the planner is consulted at all; that's logged as `bootstrap_action`, separate from `planner_decision`, and provenance records `bootstrapStepCount` and `plannerDecisionCount` separately so it's clear how much of a discovered flow the model actually decided. The planner's vocabulary is `navigate | click | fill | read | wait | complete | escalate` — `complete` is the model declaring the goal met (the harness still verifies the checkpoint independently), and `escalate` routes to the same intervention infrastructure replay uses when stuck.

The replay path never calls the planner: it validates inputs, enforces guardrails before every action, executes recorded steps through an ordered locator-fallback chain, checks known exceptional states, verifies the checkpoint, extracts outputs, and writes evidence. A step guarded as risky doesn't just report and stop — it creates an intervention request and blocks on an external resume (see Escalation & handoff).

`PlaywrightSurface` is the only module that touches the browser; the artifact records action intent and locator candidates rather than raw Playwright code, which keeps the capability reviewable and leaves a seam for accessibility-tree or desktop adapters later. It also owns the handoff mechanism's infrastructure: every browser launches with a CDP debugging port, so a second OS process can attach to the same live browser/context/page via `chromium.connectOverCDP` — this works across separate processes, not just separate in-process handles, which is what the handoff design depends on.

One perception detail took some debugging once the planner was making every decision for real: `page.innerText()` doesn't reflect typed form values, so after a `fill` the next observation looked unchanged and a couple of free models looped re-filling the same field. `observePage` now also reports current form field values (e.g. `Member ID="12345"`), which is what turned a live OpenRouter run from looping into a clean `fill -> click -> complete`.

# Artifact schema

Versioned JSON: `schemaVersion`, `capabilityId`, target metadata, typed inputs/outputs, ordered steps, checkpoint, error handlers, safety policy, provenance. Two capabilities exist: `member.lookup-savings-balance` (produced by an LLM discovery run, see `evidence/discovery-openrouter/`) and `member.open-sub-account` (hand-authored, used to exercise the risky/handoff path; `provenance.recordedBy`/`discoveryMethod` both say `"handcrafted-fixture"` so it isn't mistaken for a discovered flow).

Each step declares action type, safety class, target, optional value, and expected observations. Targets use a route or an ordered array of locator candidates, tried in priority order at replay time; a candidate is accepted only once it resolves to a visible, actionable element. Locators carry strategy, value, an optional accessible-role hint, and a short robustness rationale. Inputs support sensitivity flags; the member ID is parameterized as `{{memberId}}`, never stored raw in the reusable flow.

Provenance also records `discoveryMethod` (`llm-discovery` | `scripted-discovery` | `handcrafted-fixture`), `plannerDecisionCount`, and `bootstrapStepCount`, so a capability's origin is part of the schema instead of something you have to take on faith. Implemented with Zod, covered by tests including the locator-fallback array and provenance fields.

# Determinism & error handling

Replay never asks an LLM what to do: it substitutes typed parameters, resolves each step's locators in priority order (logging every attempt — candidate, success/failure, why), waits for explicit states, checks error handlers, and verifies the checkpoint before returning success. If every locator candidate fails, replay returns a structured `failure` naming the step and summarizing every attempt, rather than silently using whichever candidate was listed first.

Result contract:

- `success`: outputs extracted after checkpoint verification.
- `business_outcome`: expected domain states (`member_not_found`, `validation_error`, `permission_denied`).
- `recoverable`: a declared handler matched a known transient state; returned with `recovered: false` since there's no bounded auto-recovery (retry/dismiss) implemented yet. The status exists to distinguish "known transient condition, not self-healed" from a hard failure.
- `failure`: hard stop with step id, expected/observed state, evidence — covers guardrail violations, locator exhaustion, checkpoint mismatches, a handler explicitly classified `failure`, and an operator never resuming in time.
- `intervention_required`: returned immediately with a request path and screenshot when a caller opts out of blocking (`blockForResume: false`).

Included evidence: one successful replay, one not-found replay (`business_outcome`, not a crash), and a handoff run ending in `success` after an external resume.

# Heterogeneity & multi-tenant

The implemented surface is web, but the artifact avoids depending on raw DOM transcripts. A desktop or hostile legacy-web adapter would implement the same operations — observe, resolve a locator strategy (already a chain, not a single guess), act, extract, screenshot, report known states — with desktop locator strategies mapping to accessibility names, OCR regions, or coordinate anchors under the same artifact-level contract.

For multi-tenant reuse, artifacts should be keyed by app family and vendor version, with tenant compatibility metadata and per-tenant overrides for routes, copy, or locator preferences. Drift detection would compare checkpoint failures and locator fallback frequency (a candidate that used to resolve at index 0 and now consistently falls back to index 2 is an early signal) across tenants. Stable base artifacts stay shared; tenant differences become small override layers, not separate recordings.

# Escalation & handoff

Explicit lifecycle, appended to a per-intervention control log: `AUTOMATION_RUNNING -> INTERVENTION_REQUIRED -> AUTOMATION_PAUSED -> HUMAN_CONTROL -> RESUME_REQUESTED -> AUTOMATION_RUNNING -> COMPLETED | FAILED`.

When replay hits a risky action, it creates an intervention request (capability id, run id, step id, reason, URL, screenshot, and its own browser's CDP endpoint), transitions to `AUTOMATION_PAUSED`, and blocks — polling the filesystem for a resume signal it never writes itself. A separate `operator` CLI process reads that request, attaches to the same live browser/context/page over CDP instead of launching a new one, performs the blocked action, and logs it to an operator-actions file. A separate `resume` process writes the resume signal. Only then does the paused `replay` process wake up, re-observe the changed page, and continue to the checkpoint and final result. `npm run demo` runs all three as separate child processes; the manual three-terminal version is documented in the README.

There's an integration test that attaches a second Playwright client to a paused replay's live session mid-run and checks that the paused promise only resolves after that client acts and an external resume-signal file is written.

The operator surface itself is a CLI command rather than a browser console, which the assignment explicitly allows mocking. The part that isn't mocked is the control-transfer mechanism: same live session, an externally-triggered resume, and a paused run that actually continues afterward rather than a function pausing and immediately un-pausing itself.

# Safety

Guardrails enforce allowed origins, route prefixes, and action types, plus a risky-action policy. A bare `"/"` route prefix means only the literal root path, not "every route" — unrestricted access requires the explicit `"*"` prefix. (Earlier drafts had `"/"` combined with a `startsWith` check, which silently allowed any path on an allowed origin — worth calling out since it's an easy mistake to make with prefix matching.)

Redaction (`redactSensitive`) runs on every object before it's written to evidence: key-name-based (`password|secret|token|authorization|credential|memberId|accountNumber|ssn` keys are replaced outright) and pattern-based (`Bearer <token>`/`sk-`-shaped strings, and any standalone 8+ digit number). This catches the member ID wherever it sits under a `memberId`-named key, but not where it's embedded in free text — this repo's own evidence has the raw member ID inside page URLs and inside a model's own `reason` string. The synthetic 5-digit demo IDs used here fall below the 8-digit pattern threshold, and lowering that threshold would over-redact ordinary evidence like ports and dollar amounts. A real deployment on regulated data would need value-aware redaction (scrub any occurrence of a `sensitive: true` input's actual value), not just key-aware.

The bigger limitation: risky/safe classification is self-reported. The guardrail trusts whatever `safetyClass` an artifact step carries, which for a discovered flow means trusting the planner's own claim about its own action. That's asymmetric — a model mislabeling a benign `fill` as `"risky"` just causes an unnecessary handoff, but a model mislabeling a genuinely risky action as `"safe"` wouldn't be caught by anything here. The right production follow-up is a deterministic policy engine that classifies risk independently from action type, route, capability metadata, target control, tenant policy, and transaction semantics, rather than trusting the planner to classify its own action.

The system stores no credentials or full regulated data in artifacts; the local app uses synthetic data only.

# Cuts

No full real-time operator console, artifact approval workflow, distributed queue, desktop adapter, or cross-tenant canonicalization engine. OpenRouter evidence is included; no direct OpenAI evidence because I didn't have a key on hand — `OpenAIPlanner` is implemented and unit-tested the same way `OpenRouterPlanner` is, just not exercised live.

With more time, next in line would be: artifact approval states, multi-run stability scoring, bounded LLM recovery for a single failed replay step, route/value canonicalization for tenant variants, a browser-based operator console instead of the CLI, independent risk classification instead of trusting `safetyClass`, value-aware redaction, and retry-with-backoff around planner calls — free OpenRouter models were rate-limited or slow often enough while I was generating evidence that this would matter in practice.
