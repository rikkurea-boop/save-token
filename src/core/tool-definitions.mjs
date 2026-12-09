import { DEFAULT_MAX_OUTPUT_CHARS } from "./runtime-state.mjs";

export const TOOL_DEFINITIONS = [
  {
    name: "save_token_exec",
    description:
      "Batched JS REPL (merge 3+ files/commands, >15KB data, or 10-300s runs into ONE script; skip for 1-2 small reads/edits or 1 short hooked command): `state`, ``await $`...`.compact()``, `tools.outline`/`readSymbol`/`repoMap`/`toToon`/`fetchText`/`compactOutput`/`detectClis`/`saveMemory`/`loadMemory`, FTS5+Trigram.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Async JS body (`await`, `return`, `state`, `$`, `tools`, `console`)." },
        cwd: { type: "string", description: "Working dir for relative paths & commands." },
        mode: {
          type: "string",
          enum: ["readonly", "write"],
          default: "readonly",
          description:
            "Capability lock ('readonly': local read/search only; 'write': edits, shell/$, spawnBg, fetchText, saveMemory, index). Runs in node:vm with capability-gated tools, not a hostile-code sandbox.",
        },
        intent: { type: "string", description: "BM25 filter for large outputs." },
        timeoutMs: { type: "number", default: 30000, description: "Timeout ms (1000..300000)." },
        maxOutputChars: { type: "number", default: DEFAULT_MAX_OUTPUT_CHARS, description: "Output cap (500..32000)." },
        resetState: { type: "boolean", default: false, description: "Clear `state` before run." },
      },
      required: ["code"],
    },
  },
  {
    name: "save_token_poll",
    description:
      "Monitor, wait for, or kill background jobs from `tools.spawnBg(cmd)` with optional RTK `compact` & FTS5 `intent`.",
    inputSchema: {
      type: "object",
      properties: {
        jobId: { type: "string", description: "Job ID from `tools.spawnBg`." },
        waitMs: { type: "number", default: 0, description: "Wait up to N ms (0..30000)." },
        kill: { type: "boolean", default: false, description: "Kill background process tree." },
        compact: { type: "boolean", default: false, description: "Apply RTK compaction." },
        intent: { type: "string", description: "BM25 filter for large outputs." },
        maxOutputChars: { type: "number", default: DEFAULT_MAX_OUTPUT_CHARS, description: "Output cap (500..32000)." },
      },
      required: ["jobId"],
    },
  },
  {
    name: "save_token_search",
    description:
      "Search SQLite FTS5 (BM25 + Trigram) indexed outputs, strictly scoped by `branch` and `tags`.",
    inputSchema: {
      type: "object",
      properties: {
        queries: { type: "array", items: { type: "string" }, description: "Search queries." },
        source: { type: "string", description: "Source label filter (e.g. 'exec:1', 'handoff:...')." },
        branch: { type: "string", description: "Restrict search to context branch." },
        tags: { type: "array", items: { type: "string" }, description: "Required tag labels." },
        limit: { type: "number", default: 5, description: "Max chunks/query (1..20)." },
        maxOutputChars: { type: "number", default: DEFAULT_MAX_OUTPUT_CHARS, description: "Output cap (500..32000)." },
      },
      required: ["queries"],
    },
  },
  {
    name: "save_token_handoff",
    description:
      "0-LLM context handoff by `branch`/`tags`: distills transcript into SQLite, `.md`, and live `progress/<branch>.md`.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title (optional with conversationId/transcriptPath)." },
        conversationId: { type: "string", description: "Session ID (UUID, 6+ prefix, or 'latest') to distill." },
        transcriptPath: { type: "string", description: "Explicit transcript_full.jsonl path." },
        project: { type: "string", description: "Project name or path." },
        branch: { type: "string", description: "Context branch (0-LLM auto-inferred if omitted)." },
        tags: { type: "array", items: { type: "string" }, description: "Topic tags (auto-inferred if omitted)." },
        goal: { type: "string", description: "Primary goal." },
        decisions: { type: "array", items: { type: "string" }, description: "Key decisions." },
        nextSteps: { type: "array", items: { type: "string" }, description: "Remaining steps." },
        nextFocus: { type: "string", description: "What the next session will focus on (tailors summary)." },
        suggestedSkills: { type: "array", items: { type: "string" }, description: "Skills the next session should invoke." },
        outOfScope: { type: "array", items: { type: "string" }, description: "Rejected approaches or out-of-scope items not to revisit." },
        openRisks: { type: "array", items: { type: "string" }, description: "Open risks/caveats." },
        saveStateKeys: { type: "array", items: { type: "string" }, description: "`state` keys to persist in kv_memory." },
        maxChars: { type: "number", default: 3800, description: "Max chars (800..8000)." },
        force: { type: "boolean", default: false, description: "Rebuild ignoring source cache." },
      },
      required: [],
    },
  },
  {
    name: "save_token_resume",
    description:
      "3-layer 0-LLM resume: empty for branch/handoff index; `branch` (+`tags`) for live progress; `handoffId` or `conversationId`.",
    inputSchema: {
      type: "object",
      properties: {
        handoffId: { type: "string", description: "'latest' or handoffId (omit for list)." },
        branch: { type: "string", description: "Load handoff, progress/<branch>.md & scoped memory." },
        tags: { type: "array", items: { type: "string" }, description: "Filter tags when resuming by branch." },
        conversationId: { type: "string", description: "Session ID (UUID, 6+ prefix, or 'latest') for cached 0-LLM distill." },
        maxChars: { type: "number", default: 3800, description: "Max chars (800..8000)." },
      },
    },
  },
  {
    name: "save_token_stats",
    description:
      "Report token stats: calls, raw vs returned bytes, % saved, `state`, `kv_memory`, FTS5 sources, jobs.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
];
