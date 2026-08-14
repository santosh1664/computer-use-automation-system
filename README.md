# Computer-Use Automation System

This is a focused take-home implementation for a computer-use automation system. It uses a local legacy-style banking mock app as the target surface, records a discovery run as a typed capability artifact, and replays that artifact deterministically without an LLM in the decision loop.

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
export OPENROUTER_MODEL=openrouter/free
export OPENROUTER_TIMEOUT_MS=45000
```

Provider selection defaults to `--provider auto`: OpenAI first, then OpenRouter, then the scripted planner. `openrouter/free` routes across free models and avoids pinning the demo to a single upstream free-model pool. The scripted planner implements the same observe-decide-act contract and keeps the project runnable locally, but a final submitted repo should include evidence from either OpenAI or OpenRouter.

## Demo Path

Run the complete local demo:

```bash
npm run demo
```

This writes:

- `evidence/discovery/artifact.json`
- `evidence/discovery/run-log.json`
- `evidence/replay-success/result.json`
- `evidence/replay-not-found/result.json`
- `evidence/handoff/interventions/handoff-demo-submit-final-account-creation.json`

To run discovery and replay as separate commands against a stable app URL:

```bash
npm run app
```

In another terminal:

```bash
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider auto --evidence-dir evidence/discovery
npm run replay -- --artifact evidence/discovery/artifact.json --base-url http://127.0.0.1:4317 --member-id 12345 --evidence-dir evidence/replay-success
npm run replay -- --artifact evidence/discovery/artifact.json --base-url http://127.0.0.1:4317 --member-id 00000 --evidence-dir evidence/replay-not-found
npm run handoff -- --base-url http://127.0.0.1:4317 --evidence-dir evidence/handoff
```

For a live model discovery run:

```bash
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider openai --evidence-dir evidence/discovery-openai
npm run discover -- --base-url http://127.0.0.1:4317 --member-id 12345 --provider openrouter --evidence-dir evidence/discovery-openrouter
```

The included OpenRouter evidence was generated with:

```bash
OPENROUTER_MODEL=nvidia/nemotron-3.5-lightning:free
```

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
- risky account-opening confirmation screen

The automation system supports:

- LLM-compatible discovery loop
- typed JSON capability artifact
- deterministic replay
- guardrails for origins, routes, action types, and risky actions
- redacted structured evidence
- minimal same-session handoff request/resume workflow
