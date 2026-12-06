---
name: save-token
description: Token-saving toolkit: batched JS sandbox (save_token_exec, save_token_poll), FTS5 search (save_token_search), 0-LLM handoff/resume, stats. Batch 3+ files/commands or >15KB data into ONE call; skip for single small reads/edits/short hooked commands.
---

# Save Token (`save-token`)

| Tool | Purpose |
| :--- | :--- |
| `save_token_exec` | Persistent JS REPL (`state`, ``await $`...`.compact()``, `tools.outline`/`readSymbol`, `tools.*`) with durable SQLite FTS5+Trigram indexing & `intent` BM25 filtering. |
| `save_token_poll` | Check, wait for, or kill background jobs from `tools.spawnBg(cmd)` with optional `compact` & `intent`. |
| `save_token_search` | Query indexed sources across **current and prior sessions** (`chunks` Porter BM25 + `chunks_tri` Trigram). |
| `save_token_handoff` | Zero-LLM handoff builder: extracts prompts, conclusions, plan/checkpoint, touched files & errors from transcript (`conversationId` or `transcriptPath`), auto-infers `branch`/`tags` with 0 LLM tokens, saves `state` keys into `kv_memory`, and writes a compact `.md` snapshot. |
| `save_token_resume` | 3-layer resume: `()` lists recent handoffs; `({ handoffId: "latest" })` loads summary; `({ conversationId: "<id|prefix|latest>" })` auto-runs 0-LLM `save_token_handoff` on that chat's transcript (cached) and returns its `.md` summary. |
| `save_token_stats` | Reports raw bytes processed vs returned to context, `%` saved, `state`, `kv_memory`, FTS5 sources, and jobs. |

## 1. Universal Data, Code & CLI Rules

- **Native tools first for small/single ops:** For **1–2 small files**, targeted slices (`<= 150` lines), normal edits, or **1 short hooked command** (`git`, `npm test`, `pytest`, `tsc`, `eslint`, `gh`), use native `read_file`/`edit_file`/`write_file`/`run_command` directly (`PreToolUse` hook enforces Read-Dedup on unchanged slices, auto-clamps `>35KB` raw reads, compacts noisy CLI commands via 8-stage filter rules, and writes full failure logs to `tee/` on non-zero exits).
- **Batch into `save_token_exec` (no micro-calls):** Use `save_token_exec` ONLY when batching **3+ files or commands into ONE script**, inspecting large codebases (`tools.repoMap`, `tools.outline`/`readSymbol`, `tools.stripComments`), filtering `>15KB` logs/JSON/CSV/API/DOM (`tools.compactData`, `tools.fetchText`) down to a compact (`<2–4KB`) summary, or running `10–300s` commands synchronously via ``await $`...`.compact()``. **Never chain 3+ tiny `save_token_exec` calls in a row** — merge related lookups into one script.
- Keep bulky datasets in `state.<key>` (same session) or `tools.saveMemory(key, val)` (cross-session SQLite `kv_memory`), returning only counts/samples to chat, and pass `intent` when output may exceed `maxOutputChars` (default `4000`) so SQLite FTS5 returns only matching chunks.
- Keep `mode: "readonly"` by default; verify edits with `dryRun: true` before `mode: "write"`.

## 2. External Tools -> CLI-First

Prefer local CLIs (`gh`, `git`, `psql`, `ffmpeg`, `uvx mcp2cli`, `agent-browser`) or direct API scripts with field filtering over verbose external MCP schemas. Use `run_command` for a single short command; batch multi-step/noisy CLIs inside one `save_token_exec` call via ``await $`...`.compact()``. Read `references/cli-first-guide.md` for patterns.

## 3. Browser & Frontend-Direct Scoping

**Never** send a visual browser agent blindly for static pages, API scraping, or frontend debugging. Follow the 4-tier ladder in `references/browser-playbook.md`: `tools.fetchText`/`search_web` (Tier 0) -> `agent-browser` CLI (`open`, `snapshot -i`, `react`, `network`, `close`) inside `save_token_exec` (Tier 1) -> DevTools `take_snapshot`/`evaluate_script`/`list_network_requests` without screenshots (Tier 2) -> fast visual browser subagent with `<2KB` output cap (Tier 3).

## 4. Zero-LLM Context Handoff & Fresh Session

When context grows long (~60–80k+ tokens) or you want to switch to a fresh chat without losing state:
1. Call `save_token_handoff({ title, goal, decisions, nextSteps, saveStateKeys, conversationId?, transcriptPath? })` (0 LLM tokens).
2. On Antigravity, optionally run `scripts/handoff-new-chat.mjs --handoff "<filePath>" --title "<title>"` via shell to spawn the next conversation automatically; on other harnesses, start a fresh session and pass the `handoffId` or `.md` summary.
3. In the new session, call `save_token_resume({ handoffId: "latest" })` (or `save_token_resume({ conversationId: "<id|prefix|latest>" })` if no handoff was saved yet — it auto-distills the old transcript into `.md` and reads it back), and use `save_token_search` / `tools.loadMemory` on demand. On Antigravity, the `Stop` hook (`save-token-idle-snapshot`) uses anchored delta distillation (0-LLM) when `fullyIdle: true`, `SessionStart` auto-loads the fresh snapshot, the HUD tracks KV-cache warmth + 0-LLM handoff/new-chat controls, and `/save-token-terse` enables opt-in ultra-concise replies.
