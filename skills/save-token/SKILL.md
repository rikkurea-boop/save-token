---
name: save-token
description: "Token-saving toolkit: batched JS sandbox, FTS5 search, zero-LLM handoff/resume, stats. Use for 3+ files/commands or >15KB data; use native tools for small operations."
---

# Save Token (`save-token`)

| Tool | Purpose |
| :--- | :--- |
| `save_token_exec` | Persistent JS REPL (`state`, ``await $`...`.compact()``, `tools.*`); durable SQLite FTS5+Trigram indexing and `intent` BM25 filtering. |
| `save_token_poll` | Check, wait for, or kill `tools.spawnBg(cmd)` jobs; optional `compact` and `intent`. |
| `save_token_search` | Search current/prior sessions: `chunks` Porter BM25 and `chunks_tri` Trigram. |
| `save_token_handoff` | Zero-LLM extraction of prompts, conclusions, plan/checkpoint, touched files and errors from `conversationId` or `transcriptPath`; infers `branch`/`tags`, saves selected state to `kv_memory`, writes a compact `.md` snapshot. |
| `save_token_resume` | `()` lists handoffs; `({ handoffId: "latest" })` loads a summary; `({ conversationId: "<id|prefix|latest>" })` auto-distills and caches that chat's transcript. |
| `save_token_stats` | Raw/returned bytes, percentage saved, `state`, `kv_memory`, FTS5 sources and jobs. |

## 1. Universal Data, Code & CLI Rules

- Use native `read_file`/`edit_file`/`write_file`/`run_command` for 1-2 small files, slices <=150 lines, normal edits, or one short hooked command (`git`, `npm test`, `pytest`, `tsc`, `eslint`, `gh`). `PreToolUse` deduplicates unchanged reads, clamps >35KB raw reads, applies 8-stage CLI filters, and saves full failure logs to `tee/` on non-zero exits.
- Use one `save_token_exec` script for 3+ files/commands, large-codebase inspection (`tools.repoMap`, `tools.outline`/`readSymbol`, `tools.stripComments`), >15KB logs/JSON/CSV/API/DOM (`tools.compactData`, `tools.fetchText`), or synchronous 10-300s commands via ``await $`...`.compact()``. Merge related lookups; return <2-4KB summaries.
- Store bulky data in `state.<key>` for this session or `tools.saveMemory(key, val)` for cross-session SQLite `kv_memory`; return counts/samples. Supply `intent` above `maxOutputChars` (default `4000`) to select matching FTS5 chunks.
- Default to `mode: "readonly"`; preview edits with `dryRun: true` before `mode: "write"`.

## 2. External Tools -> CLI-First

Prefer local CLIs (`gh`, `git`, `psql`, `ffmpeg`, `uvx mcp2cli`, `agent-browser`) or field-filtered API scripts over verbose MCP schemas. Apply Section 1's batching thresholds; see `references/cli-first-guide.md` for patterns.

## 3. Browser & Frontend-Direct Scoping

For static pages, API scraping and frontend debugging, follow `references/browser-playbook.md`: `tools.fetchText`/`search_web` (Tier 0) -> `agent-browser` CLI (`open`, `snapshot -i`, `react`, `network`, `close`) in `save_token_exec` (Tier 1) -> DevTools `take_snapshot`/`evaluate_script`/`list_network_requests` without screenshots (Tier 2) -> fast visual browser subagent with <2KB output (Tier 3).

## 4. Zero-LLM Context Handoff & Fresh Session

- Keep unbroken thinking inside the **Smart Zone** (~150k tokens; lower this threshold when the model's context limit requires it).
- At a phase boundary choose **Continue / Clear / Fork Handoff / Subagent / Compact**; finish the phase before compaction.
- Pass `nextFocus`, `suggestedSkills`, `outOfScope` to `save_token_handoff` as context pointers, rather than duplicated artifact bodies.
- Include `title`, `goal`, `decisions`, `nextSteps`, `saveStateKeys`, and `conversationId` or `transcriptPath` when creating the handoff.

On Antigravity, optionally run `scripts/handoff-new-chat.mjs --handoff "<filePath>" --title "<title>"`; elsewhere start a fresh session with the `handoffId` or `.md` summary. Restore with `save_token_resume` (forms above), then retrieve details through `save_token_search` / `tools.loadMemory`.

Antigravity's `Stop` hook (`save-token-idle-snapshot`) performs anchored delta distillation (0-LLM) when `fullyIdle: true`; `SessionStart` loads the fresh snapshot. The HUD tracks KV-cache warmth and offers handoff/new-chat controls. `/save-token-terse` enables opt-in ultra-concise replies.
