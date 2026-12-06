import fsSync from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { assertSqliteVersion, migrateKvMemory, withImmediateTransaction } from "../../scripts/sqlite-store.mjs";
import { DB_PATH, HANDOFF_DIR, PROGRESS_DIR } from "./runtime-state.mjs";
import { utf8Bytes } from "./utils.mjs";

function ensureColumn(conn, table, column, defSql) {
  const cols = conn.prepare(`PRAGMA table_info(${table})`).all();
  if (!cols.some((c) => c.name === column)) {
    conn.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${defSql}`);
  }
}

function initDb() {
  fsSync.mkdirSync(path.dirname(DB_PATH), { recursive: true });
  fsSync.mkdirSync(HANDOFF_DIR, { recursive: true });
  fsSync.mkdirSync(PROGRESS_DIR, { recursive: true });
  const conn = new DatabaseSync(DB_PATH);
  conn.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL;");
  withImmediateTransaction(conn, () => {
    conn.exec(`
      CREATE TABLE IF NOT EXISTS sources (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        label TEXT UNIQUE NOT NULL,
        bytes_total INTEGER NOT NULL,
        chunk_count INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks USING fts5(
        source_id UNINDEXED, ord UNINDEXED, title, body,
        tokenize = 'porter unicode61 remove_diacritics 2'
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_tri USING fts5(
        source_id UNINDEXED, ord UNINDEXED, title, body,
        tokenize = 'trigram'
      );
      CREATE TABLE IF NOT EXISTS kv_memory (
        workspace TEXT NOT NULL, branch TEXT NOT NULL DEFAULT 'main', key TEXT NOT NULL,
        value_json TEXT NOT NULL, bytes INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]', PRIMARY KEY (workspace, branch, key)
      );
      CREATE TABLE IF NOT EXISTS handoffs (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, project TEXT NOT NULL DEFAULT '',
        conversation_id TEXT NOT NULL DEFAULT '', file_path TEXT NOT NULL,
        summary_md TEXT NOT NULL, bytes INTEGER NOT NULL, created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS metrics_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, tool TEXT NOT NULL,
        raw_bytes INTEGER NOT NULL, returned_bytes INTEGER NOT NULL,
        saved_bytes INTEGER NOT NULL, project TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS idx_metrics_events_ts ON metrics_events(ts);
    `);
    ensureColumn(conn, "sources", "branch", "TEXT NOT NULL DEFAULT 'main'");
    ensureColumn(conn, "sources", "tags_json", "TEXT NOT NULL DEFAULT '[]'");
    ensureColumn(conn, "handoffs", "branch", "TEXT NOT NULL DEFAULT 'main'");
    ensureColumn(conn, "handoffs", "tags_json", "TEXT NOT NULL DEFAULT '[]'");
    conn.exec(`
      CREATE INDEX IF NOT EXISTS idx_sources_branch ON sources(branch);
      CREATE INDEX IF NOT EXISTS idx_handoffs_branch_ts ON handoffs(branch, created_at);
    `);
  });
  migrateKvMemory(conn);
  assertSqliteVersion(conn);
  return conn;
}

export const db = initDb();

export function closeDbQuietly() {
  try { db.close(); } catch {}
}

export function recordMetricEvent(tool, rawBytes, returnedBytes, project = "") {
  try {
    const raw = Math.max(0, Math.trunc(Number(rawBytes) || 0));
    const ret = Math.max(0, Math.trunc(Number(returnedBytes) || 0));
    const saved = Math.max(0, raw - ret);
    const proj = typeof project === "string" ? project.slice(0, 260) : "";
    db.prepare(
      "INSERT INTO metrics_events(ts, tool, raw_bytes, returned_bytes, saved_bytes, project) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(Date.now(), String(tool || "unknown"), raw, ret, saved, proj);
  } catch {}
}
