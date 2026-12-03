# Ciallo output loop

Optimizes every turn's final text answer, and runs a small scenario-based optimization loop on it before the loop sees anything.

## How it works

The plugin registers a wrapper adapter on a **new provider route** (default `ciallo-zai`) that delegates every request to the inner route (default `zai-coding-cn`) through `ctx.llm.stream()`. Credentials, retry policy, model catalog, and model metadata all come from the inner route.

For a turn's **final text output** (terminal `stop` finish, no tool calls) the adapter buffers the response and runs an optimization loop of at most three auxiliary calls on the inner route:

1. **Classify** — picks a scenario from the registry and returns `{"scenario":"<id>"}`. Unmatched requests fall to `generic`.
2. **Critique** — judges the draft against the scenario's optimization criteria, format contract, and progressive-disclosure rules, returning `{"pass":bool,"issues":[...]}`. A passing draft skips step 3.
3. **Revise** — rewrites the draft with the issue list while preserving its language and all facts (commands, code, numbers). A deterministic guard rejects an unusable rewrite.

The optimized text replaces the last text block in the stream, so the durable assistant message and later derived history contain only the optimized output. Tool-call steps, error and aborted streams, and drafts shorter than `minChars` (default 60) skip the loop; short outputs pass through unchanged.

## Scenarios

The built-in default contains only `generic` (通用), a fallback for all tasks. Existing saved scenarios are preserved when the plugin is updated.

## Costs, limits, and safety

- Each optimized final output adds up to three auxiliary model calls on the inner route (classify + critique + optional revise); the aggregate token usage is reported on the emitted stream.
- The full response is buffered before re-emission, so the first visible token arrives after the loop completes.
- Every auxiliary failure, abort (user stop), or parse miss degrades to the plain draft plus suffix — the main conversation never breaks.
- A replay envelope is dropped on modified outputs because the block content changes; the suffix itself is not counted in token usage.

## Managing scenarios

The scenario registry is the plugin's `scenarios` configuration field. Both management surfaces write it through the settings channel, which persists with the active profile — edits apply to later turns immediately and survive restarts:

- **Management page**: click the「说人话」entry in the left sidebar's icon rail. Edit each scenario's fields and extension items; changes save automatically. Use the「+」tab to create a scenario, and the recommended item button to add a positive example.
- **Agent tools**: `scenario_list`, `scenario_save` (full-list replace), `scenario_reset` (restore built-ins) — just ask the session assistant.

Built-in scenario: `generic` (通用). Deleting a custom scenario removes it from the classifier catalog.

## Data flow

Requests go to the same inner provider with the same credentials; the plugin adds only the auxiliary optimization calls described above. Removing the plugin unregisters the route immediately; past messages keep their recorded text.
