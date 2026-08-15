# Computer-Use Automation System

A take-home implementation of a computer-use automation system. It uses a local legacy-style banking mock app as the target surface, records a discovery run as a typed capability artifact, and replays that artifact deterministically without an LLM in the decision loop.

## Architecture, at a glance

`goal -> discovery (LLM decides, browser acts) -> typed capability artifact (JSON) -> deterministic replay (no LLM) -> structured result`. A `PlaywrightSurface` module is the only thing that touches the browser; discovery and replay both go through it, so the artifact records portable action intent (locator candidates, checkpoints, safety class) rather than raw Playwright code. Full detail, trade-offs, and the artifact schema are in [REPORT.md](./REPORT.md).

## Prerequisites

- Node.js >= 20 (developed on Node 24; see `engines` in `package.json`).
- No API key needed to run tests, the build, or `npm run demo` — the scripted planner covers the full local demo path with no external calls. A key is only needed to run live LLM discovery yourself; the repo already includes evidence from a real OpenRouter run (`evidence/discovery-openrouter/`).

## Setup

```bash
npm install
npx playwright install chromium
```

Optional live LLM discovery:

```bash
export OPENAI_API_KEY=...
export OPENAI_MODEL=gpt-4.1-mini
```

OpenRouter fallback:

```bash
export OPENROUTER_API_KEY=...
export OPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free
export OPENROUTER_TIMEOUT_MS=45000
```

Provider selection defaults to `--provider auto`: OpenAI first, then OpenRouter, then scripted. The scripted planner implements the same observe → decide → act contract as the LLM planners and keeps the project runnable locally without a key. Free OpenRouter models are hit or miss for structured tool-use — if a given free model loops or mislabels safety classes, swap `OPENROUTER_MODEL` for another `:free` model from `GET https://openrouter.ai/api/v1/models`.

## Demo Path

```bash
npm run demo
```

This runs, writing evidence at each step:

1. Discovery against the mock app with the scripted planner → `evidence/discovery/artifact.json`, `evidence/discovery/run-log.json`.
2. Deterministic replay of that artifact for a valid member → `evidence/replay-success/result.json`.
3. Deterministic replay for a missing member, returning a `business_outcome` rather than a crash → `evidence/replay-not-found/result.json`.
4. A same-session human handoff against a hand-authored risky capability (`member.open-sub-account`) → `evidence/handoff/`. This spawns three OS processes: `replay` (pauses at the risky confirmation step), `operator` (attaches to that live browser session over CDP and performs the blocked click), and `resume` (signals replay to continue). Replay doesn't create or satisfy its own resume signal — it waits on one written by a separate process.

To run discovery and replay as separate commands against a stable app URL:

```bash
npm run app
```

In another terminal:

```bash
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider auto --evidence-dir evidence/discovery
npm run replay -- --artifact evidence/discovery/artifact.json --base-url http://127.0.0.1:4317 --member-id 12345 --evidence-dir evidence/replay-success
npm run replay -- --artifact evidence/discovery/artifact.json --base-url http://127.0.0.1:4317 --member-id 00000 --evidence-dir evidence/replay-not-found
```

For a live model discovery run:

```bash
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider openai --evidence-dir evidence/discovery-openai
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider openrouter --evidence-dir evidence/discovery-openrouter
```

`evidence/discovery-openrouter/` was generated against `OPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free`. Its three logged decisions (`fill` → `click` → `complete`) each took 10-25 seconds — normal round-trip latency for a hosted model call. The harness performs one bootstrap navigation to the target URL before the planner is consulted at all; that's logged separately as `bootstrap_action`, not `planner_decision`. `evidence/replay-openrouter-success/` and `evidence/replay-openrouter-not-found/` replay that discovered artifact deterministically.

Free-tier OpenRouter models took a few tries to get a clean run out of — rate limits, a `fill` decision with no locator attached, one model mislabeling a plain form fill as `safetyClass: "risky"`, and a looping bug where a model kept re-filling the same field because the page's visible text doesn't change when a form input is filled. That last one was a real gap in the observation step (`observePage` now also reports current form field values, e.g. `[Form field values currently entered: Member ID="12345"]`, so the planner can tell a fill already happened).

### Handoff, manually, in three terminals

`npm run demo` automates this; to drive it by hand:

```bash
# terminal 1
npm run app

# terminal 2 -- pauses at the risky confirmation step and blocks here
npm run replay -- --artifact evidence/handoff/artifact.json --base-url http://127.0.0.1:4317 --member-id 12345 --evidence-dir evidence/handoff

# terminal 3, once terminal 2 goes quiet -- find the request file it wrote,
# then act on the same live browser:
npm run operator -- --request evidence/handoff/interventions/<run-id>-submit-final-account-creation.json

# terminal 3, after the operator command finishes:
npm run resume -- --request evidence/handoff/interventions/<run-id>-submit-final-account-creation.json --decision resume
```

Terminal 2 resumes on its own once `resume` runs, verifies the checkpoint, and prints the final result.

## Verification

```bash
npm test
npm run test:ui
npm run build
```

## What The System Does

The mock banking app supports:

- member lookup
- account summary extraction
- member-not-found outcome
- validation error outcome
- permission-denied outcome
- slow member detail load
- a risky sub-account confirmation screen with a real POST endpoint and a post-confirmation success page (used for the handoff demo)

The automation system supports:

- An LLM-driven observe → decide → act discovery loop. The planner chooses from `navigate | click | fill | read | wait | complete | escalate` on every turn — nothing auto-converts one action into another (no auto-click after a fill), and the only step the harness performs without asking the planner is the initial navigation to the target, logged as `bootstrap_action`.
- A typed, versioned JSON capability artifact (Zod schema) with inputs, outputs, checkpoint, error handlers, safety policy, and provenance tracking how many steps were planner-decided vs. bootstrap.
- Deterministic replay with an ordered locator-fallback chain — candidates are tried in priority order and only accepted once they resolve to an actionable element, with every attempt recorded in evidence.
- Guardrails for origins, routes, and action types. A bare `/` route prefix means only the literal root path, not a wildcard; unrestricted routes need the explicit `"*"` prefix.
- Redacted structured evidence.
- A same-live-session handoff: `replay` pauses and blocks on an external resume signal; a separate `operator` process attaches to the paused browser via its CDP endpoint (not a new browser) to perform the blocked action; a separate `resume` process signals control back. The full lifecycle (`AUTOMATION_RUNNING → INTERVENTION_REQUIRED → AUTOMATION_PAUSED → HUMAN_CONTROL → RESUME_REQUESTED → AUTOMATION_RUNNING`) is recorded in a per-intervention control log.

## Limitations

Route allowlisting is prefix-based, not full router-aware policy. Risky/safe classification is self-reported by the artifact author (or, during discovery, by the planner) and trusted by the guardrail — there's no independent risk classifier yet. Redaction is key-name- and pattern-based, not value-aware, so a sensitive value can still show up in evidence inside free text or a URL if it isn't under a matching key; see REPORT.md § Safety. No desktop or legacy-non-web surface is implemented (design-only, see REPORT.md § Heterogeneity & multi-tenant). No operator browser console — `operator`/`resume` are CLI commands, which the assignment explicitly allows mocking. Full cut list: [REPORT.md § Cuts](./REPORT.md#cuts).
