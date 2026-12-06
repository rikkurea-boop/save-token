#!/usr/bin/env node
import { existsSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { resolveDbPath } from "./storage-paths.mjs";
import { normalizeBranch, readGitBranch } from "./context-meta.mjs";
import { readTailRecords, inspectTranscriptTail } from "./context-tail.mjs";

const WARN_RATIO = 0.8;
const LANG = {
  en: { saved: "saved", branch: "branch", context: "ctx", DB_MISSING: "DB missing", DB_ERROR: "DB error", SQLITE_UNAVAILABLE: "SQLite readonly unavailable", CONTEXT_NEAR: "context near limit" },
  vi: { saved: "tiết kiệm", branch: "nhánh", context: "ctx", DB_MISSING: "thiếu DB", DB_ERROR: "lỗi DB", SQLITE_UNAVAILABLE: "SQLite readonly không hỗ trợ", CONTEXT_NEAR: "sắp hết context" },
};

function tokenCount(value, positive = false) {
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (!/^\d+$/.test(String(value).trim())) return null;
  const n = Number(value);
  return Number.isSafeInteger(n) && n >= (positive ? 1 : 0) ? n : null;
}

function supportsReadonly() {
  const [major, minor] = process.versions.node.split(".").map(Number);
  // Older releases may silently ignore an unknown readOnly option.
  return major >= 24 || (major === 23 && minor >= 5) || (major === 22 && minor >= 12);
}

function latestPlannerTokens(env, conversationId) {
  if (!conversationId) return null;
  const home = env.SAVE_TOKEN_HOME?.trim() || homedir();
  const app = env.ANTIGRAVITY_APP_DATA_DIR?.trim() || join(home, ".gemini", "antigravity");
  const logs = join(app, "brain", conversationId, ".system_generated", "logs");
  for (const name of ["transcript_full.jsonl", "transcript.jsonl"]) {
    try {
      const file = join(logs, name);
      if (!existsSync(file)) continue;
      const info = inspectTranscriptTail(readTailRecords(file));
      if (info?.hasTrailingCheckpoint) return null;
      if (info) return tokenCount(info.ctxTokens);
    } catch { return null; }
  }
  return null;
}

async function collect(env, values) {
  const warnings = [];
  const candidate = values["conversation-id"] ?? env.ANTIGRAVITY_CONVERSATION_ID ?? "";
  const conversationId = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(candidate) ? candidate : "";
  const explicitBranch = env.SAVE_TOKEN_BRANCH?.trim();
  let branch = explicitBranch ? normalizeBranch(explicitBranch, "") || null : null;
  let branchSource = branch ? "explicit" : null;
  let savedPct = null, savedKB = null, events = null;
  let db;
  try {
    const dbPath = resolveDbPath(env);
    if (!statSync(dbPath).isFile()) throw new Error("not a file");
    if (!supportsReadonly()) warnings.push("SQLITE_UNAVAILABLE");
    else {
      let sqlite;
      try { sqlite = await import("node:sqlite"); }
      catch { warnings.push("SQLITE_UNAVAILABLE"); }
      if (sqlite) {
        db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
        db.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=100;");
        const row = db.prepare(
          "SELECT COUNT(*) AS events, TOTAL(raw_bytes) AS raw, TOTAL(saved_bytes) AS saved FROM metrics_events"
        ).get();
        if (![row.events, row.raw, row.saved].every(n => Number.isFinite(n) && n >= 0)) throw new Error("invalid metrics");
        events = row.events;
        savedPct = row.raw > 0 ? Number((row.saved / row.raw * 100).toFixed(1)) : 0;
        savedKB = Number((row.saved / 1000).toFixed(1));
        if (!branch && conversationId && db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='handoffs'").get()) {
          const handoff = db.prepare(
            "SELECT branch FROM handoffs WHERE conversation_id = ? ORDER BY created_at DESC, id DESC LIMIT 1"
          ).get(conversationId);
          branch = normalizeBranch(handoff?.branch, "") || null;
          if (branch) branchSource = "handoff";
        }
      }
    }
  } catch (err) {
    warnings.push(err?.code === "ENOENT" ? "DB_MISSING" : "DB_ERROR");
  } finally {
    try { db?.close(); } catch { if (!warnings.includes("DB_ERROR")) warnings.push("DB_ERROR"); }
  }
  if (!branch) {
    branch = readGitBranch(process.cwd(), { includeDefault: true }) || null;
    if (branch) branchSource = "git";
  }

  const supplied = values["context-used"] ?? env.SAVE_TOKEN_CONTEXT_USED;
  const limit = tokenCount(values["context-limit"] ?? env.SAVE_TOKEN_CONTEXT_LIMIT, true);
  const used = supplied !== undefined ? tokenCount(supplied) : latestPlannerTokens(env, conversationId);
  const contextPct = used !== null && limit !== null ? Number((used / limit * 100).toFixed(1)) : null;
  if (used !== null && limit !== null && used / limit >= WARN_RATIO) warnings.push("CONTEXT_NEAR");
  return {
    savedPct, savedKB, events, scope: "lifetime-gross-bytes", branch, branchSource,
    contextUsed: used, contextLimit: limit, contextPct,
    contextSource: used === null ? null : supplied !== undefined ? "explicit" : "planner-tail",
    warnings,
  };
}

function render(data, lang) {
  const t = LANG[lang];
  const savings = data.savedPct === null ? "?" : data.savedPct.toFixed(1) + "% " + data.savedKB.toFixed(1) + "KB";
  const ctx = data.contextPct === null ? "?" : (data.contextSource === "planner-tail" ? "~" : "") + data.contextPct.toFixed(1) + "%";
  const base = "ST " + t.saved + " " + savings + " | " + t.branch + ":" + (data.branch ?? "?") + " | " + t.context + ":" + ctx;
  return data.warnings.length ? base + " | ! " + data.warnings.map(w => t[w]).join("; ") : base;
}

async function main() {
  let values;
  try {
    ({ values } = parseArgs({ options: {
      json: { type: "boolean" }, lang: { type: "string", default: "en" },
      "conversation-id": { type: "string" }, "context-used": { type: "string" },
      "context-limit": { type: "string" }, help: { type: "boolean", short: "h" },
    }, strict: true, allowPositionals: false }));
    if (!Object.hasOwn(LANG, values.lang)) throw new Error("lang");
    if (values["conversation-id"] !== undefined && !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(values["conversation-id"])) throw new Error("conversation-id");
    for (const key of ["context-used", "context-limit"]) {
      if (values[key] !== undefined && tokenCount(values[key], key === "context-limit") === null) throw new Error(key);
    }
  } catch {
    process.stderr.write("Usage: statusline.mjs [--json] [--lang en|vi] [--conversation-id ID] [--context-used N] [--context-limit N]\n");
    process.exitCode = 2;
    return;
  }
  if (values.help) {
    process.stdout.write("Usage: statusline.mjs [--json] [--lang en|vi] [--conversation-id ID] [--context-used N] [--context-limit N]\n");
    return;
  }
  const data = await collect(process.env, values);
  process.stdout.write((values.json ? JSON.stringify(data) : render(data, values.lang)) + "\n");
}

await main();
