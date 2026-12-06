import path from "node:path";
import os from "node:os";
import { resolveDataDir, resolveDbPath } from "../../scripts/storage-paths.mjs";

export const DEFAULT_IGNORES = new Set([
  "node_modules", ".git", ".next", "dist", "build", "__pycache__", ".venv",
]);
export const SERVER_INFO = { name: "save-token", version: "1.3.0" };
export const DEFAULT_CHUNK_BYTES = 1500;
export const DEFAULT_MAX_OUTPUT_CHARS = 4000;
export const MAX_BG_STREAM_BYTES = 4 * 1024 * 1024;
export const STRIPPED_ENV_KEYS = new Set([
  "NODE_OPTIONS", "NODE_REPL_EXTERNAL_MODULE", "NODE_V8_COVERAGE", "BUN_OPTIONS", "DENO_OPTIONS",
]);

export const DB_PATH = resolveDbPath(process.env);
export const DATA_DIR = resolveDataDir(process.env);
export const HANDOFF_DIR = path.join(DATA_DIR, "handoffs");
export const PROGRESS_DIR = path.join(DATA_DIR, "progress");
export const ANTIGRAVITY_BRAIN_DIR =
  process.env.ANTIGRAVITY_BRAIN_DIR || path.join(os.homedir(), ".gemini", "antigravity", "brain");

export const runtime = {
  sessionState: Object.create(null),
  execSeq: 0,
  jobSeq: 0,
  metrics: {
    calls: { exec: 0, poll: 0, search: 0, handoff: 0, resume: 0 },
    rawBytes: 0,
    returnedBytes: 0,
  },
  jobs: new Map(),
};
