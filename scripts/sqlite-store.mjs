import { randomUUID } from "node:crypto";

export function assertSqliteVersion(db) {
  try {
    const row = db.prepare("SELECT sqlite_version() AS ver").get();
    return String(row?.ver || "unknown");
  } catch {
    return "unknown";
  }
}

export function withImmediateTransaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    if (result && typeof result.then === "function") {
      throw new TypeError("SQLite transaction callback must be synchronous");
    }
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch (rollbackErr) {
      throw new AggregateError([err, rollbackErr], "SQLite transaction and rollback failed");
    }
    throw err;
  }
}

export function migrateKvMemory(db) {
  return withImmediateTransaction(db, () => {
    const exists = db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='kv_memory'")
      .get();
    if (!exists) {
      db.exec(`
        CREATE TABLE kv_memory (
          workspace TEXT NOT NULL,
          branch TEXT NOT NULL DEFAULT 'main',
          key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          bytes INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          tags_json TEXT NOT NULL DEFAULT '[]',
          PRIMARY KEY (workspace, branch, key)
        );
      `);
      return { migrated: false, rows: 0 };
    }

    const cols = db.prepare("PRAGMA table_info(kv_memory)").all().map((c) => c.name);
    if (cols.includes("workspace") && cols.includes("branch")) {
      return { migrated: false, rows: 0 };
    }

    const hasBranch = cols.includes("branch");
    const hasTags = cols.includes("tags_json");
    const hasProject = cols.includes("project");
    db.exec("ALTER TABLE kv_memory RENAME TO kv_memory_b1_legacy");
    db.exec(`
      CREATE TABLE kv_memory (
        workspace TEXT NOT NULL,
        branch TEXT NOT NULL DEFAULT 'main',
        key TEXT NOT NULL,
        value_json TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        tags_json TEXT NOT NULL DEFAULT '[]',
        PRIMARY KEY (workspace, branch, key)
      );
    `);
    const wsExpr = hasProject ? "COALESCE(project, '')" : "''";
    const brExpr = hasBranch ? "COALESCE(NULLIF(branch, ''), 'main')" : "'main'";
    const tagsExpr = hasTags ? "COALESCE(NULLIF(tags_json, ''), '[]')" : "'[]'";
    const info = db
      .prepare(
        `INSERT OR REPLACE INTO kv_memory (workspace, branch, key, value_json, bytes, updated_at, tags_json)
         SELECT ${wsExpr}, ${brExpr}, key, value_json, bytes, updated_at, ${tagsExpr}
         FROM kv_memory_b1_legacy`
      )
      .run();
    db.exec("DROP TABLE kv_memory_b1_legacy");
    return { migrated: true, rows: Number(info?.changes || 0) };
  });
}

export function indexShellOutput(db, rawText, { branch = "main", tags = ["cli"], maxChars = 12000 } = {}) {
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  const label = `shell:${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
  const snippet = rawText.slice(0, maxChars);
  const tagsJson = JSON.stringify(Array.isArray(tags) ? tags : ["cli"]);

  return withImmediateTransaction(db, () => {
    const row = db
      .prepare(
        "INSERT INTO sources(label, bytes_total, chunk_count, created_at, branch, tags_json) VALUES (?, ?, 1, ?, ?, ?) RETURNING id"
      )
      .get(label, rawBytes, Date.now(), String(branch || "main"), tagsJson);
    if (!row?.id) return "";
    const sid = Number(row.id);
    db.prepare("INSERT INTO chunks(source_id, ord, title, body) VALUES (?, 0, ?, ?)").run(sid, label, snippet);
    db.prepare("INSERT INTO chunks_tri(source_id, ord, title, body) VALUES (?, 0, ?, ?)").run(sid, label, snippet);
    return label;
  });
}
