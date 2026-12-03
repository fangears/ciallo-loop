# Ciallo output loop

Optimizes every turn's final text answer, and runs a small scenario-based optimization loop on it before the loop sees anything.

## How it works

The plugin is active as soon as it is enabled, for **every model**: a `llm/stream` waterfall listener wraps each model call's chunk stream. Requests themselves are untouched — the same provider, credentials, and model catalog as without the plugin.

For a turn's **final text output** (terminal `stop` finish, no tool calls) the listener buffers the response and runs an optimization loop of at most three auxiliary calls on the same model:

1. **Classify** — picks a scenario from the registry and returns `{"scenario":"<id>"}`. Unmatched requests fall to `generic`.
2. **Critique** — judges the draft against the scenario's optimization criteria, format contract, and progressive-disclosure rules, returning `{"pass":bool,"issues":[...]}`. A passing draft skips step 3.
3. **Revise** — rewrites the draft with the issue list while preserving its language and all facts (commands, code, numbers). A deterministic guard rejects an unusable rewrite.

The optimized text replaces the last text block in the stream, so the durable assistant message and later derived history contain only the optimized output. A separate local diagnostic journal retains the original text and stage results. Tool-call steps, error and aborted streams, and drafts shorter than `minChars` (default 60) skip the loop; short outputs pass through unchanged.

All three auxiliary stages receive the available conversational context and original image/file references in order, including earlier images referenced by a follow-up. Human requests are identified by `source.kind=user`, not merely their user role; runtime, time and skill reminders are excluded. Context is not silently truncated: more than 64 Ki characters of conversational data or eight images, a missing human request or unsupported input skips optimization.

## Scenarios

The built-in default contains only `generic` (通用), a fallback for all tasks. Existing saved scenarios are preserved when the plugin is updated.

## Costs, limits, and safety

- Each optimized final output adds up to three auxiliary model calls on the same model (classify + critique + optional revise); the aggregate token usage is reported on the emitted stream.
- The full response is buffered before re-emission, so the first visible token arrives after the loop completes.
- Every auxiliary failure, abort (user stop), or parse miss degrades to the plain draft — the main conversation never breaks.
- A replay envelope is dropped only on modified outputs because the block content changes. Passing, skipped or failed revisions retain the original blocks and replay envelope.
- Auxiliary calls must finish with `stop`, no tool calls and valid non-empty output; truncated or malformed responses are never published as revisions.
- Diagnostics are enabled by default (`diagnostics: false` disables them). On macOS, journals live under `~/Library/Application Support/deepseek-harness/plugins-data/ciallo-loop/traces/`, not in the source or profile. Each session gets a SHA-256-named JSONL journal with run IDs, an original-first `start`, auxiliary requests/results and a `complete` outcome. A start without completion is unfinished. Each journal is limited to 5 MiB plus one rotation backup; sessions are not automatically deleted.
- Journals may contain private requests, tool results and reply text. They exclude host system prompts, raw image bytes, configuration credentials, reasoning, replay state and raw transport errors; common Bearer/sk- secrets, explicit password/token assignments and inline images are redacted on a best-effort basis and marked `redacted`. This cannot detect every secret: inspect logs before sharing, or disable diagnostics. Directory/file permissions are 0700/0600. If an enabled journal cannot be written, the original reply is retained rather than publishing an untraceable revision. Disabling the plugin does not delete existing journals.

## Managing scenarios

The scenario registry is local to the active DSH profile. Workspaces and sessions using that profile share its scenarios; copying or synchronizing the profile also copies them. The built-in default is a template, not a shared editable registry.

- **Management page**: click「说人话」in the left sidebar. Manually edit scenario fields and items, or review and confirm AI proposals. Use the「+」tab to create a scenario.
- **AI proposals**: in any DSH session, type `@说人话` and describe a scenario. The assistant can read scenarios with `scenario_list` and propose one with `scenario_draft`. The proposal does not take effect until you review and confirm it on the management page. Direct full-list AI save and reset are disabled.
- **Share**: copy a scenario from the management page and send the text to an assistant in another DSH installation. The recipient reviews the resulting local proposal before applying it. Check the content for sensitive information before sharing.

Built-in scenario: `generic` (通用). Deleting a custom scenario removes it from the classifier catalog.

## Data flow

Requests go to the same model with the same credentials; the plugin adds only the auxiliary optimization calls described above (which are marked so the listener never intercepts itself). Removing the plugin restores plain output immediately; past messages keep their recorded text.
