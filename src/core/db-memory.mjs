import { normalizeBranch, normalizeTags } from "../../scripts/context-meta.mjs";
import { db } from "./db.mjs";
import { parseTagsJson, utf8Bytes } from "./utils.mjs";

export function saveMemory(key, value, opts = {}) {
  const cleanKey = String(key);
  const workspace = String(opts.workspace ?? opts.project ?? "");
  const branch = normalizeBranch(opts.branch);
  const tagsJson = JSON.stringify(normalizeTags(opts.tags));
  const json = JSON.stringify(value);
  const bytes = utf8Bytes(json);
  db.prepare(
    `INSERT INTO kv_memory(workspace, branch, key, value_json, bytes, updated_at, tags_json)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(workspace, branch, key) DO UPDATE SET
       value_json = excluded.value_json,
       bytes = excluded.bytes,
       updated_at = excluded.updated_at,
       tags_json = excluded.tags_json`
  ).run(workspace, branch, cleanKey, json, bytes, Date.now(), tagsJson);
  return { key: cleanKey, workspace, project: workspace, branch, tags: parseTagsJson(tagsJson), bytes };
}

export function loadMemory(key, opts = {}) {
  const cleanKey = String(key);
  const workspace = opts.workspace ?? opts.project;
  const branch = typeof opts.branch === "string" && opts.branch.trim() ? normalizeBranch(opts.branch) : null;
  let row;
  if (workspace !== undefined) {
    const ws = String(workspace);
    if (branch) {
      row = db.prepare("SELECT value_json FROM kv_memory WHERE workspace = ? AND branch = ? AND key = ?").get(ws, branch, cleanKey);
      if (!row && ws !== "" && opts.fallbackGlobal !== false) {
        row = db.prepare("SELECT value_json FROM kv_memory WHERE workspace = '' AND branch = ? AND key = ?").get(branch, cleanKey);
      }
    } else {
      row = db.prepare("SELECT value_json FROM kv_memory WHERE workspace = ? AND key = ? ORDER BY updated_at DESC LIMIT 1").get(ws, cleanKey);
      if (!row && ws !== "" && opts.fallbackGlobal !== false) {
        row = db.prepare("SELECT value_json FROM kv_memory WHERE workspace = '' AND key = ? ORDER BY updated_at DESC LIMIT 1").get(cleanKey);
      }
    }
  } else if (branch) {
    row = db.prepare("SELECT value_json FROM kv_memory WHERE branch = ? AND key = ? ORDER BY updated_at DESC LIMIT 1").get(branch, cleanKey);
  } else {
    row = db.prepare("SELECT value_json FROM kv_memory WHERE key = ? ORDER BY updated_at DESC LIMIT 1").get(cleanKey);
  }
  if (!row) return undefined;
  return JSON.parse(row.value_json);
}

export function listMemory(projectOrOpts) {
  const opts =
    projectOrOpts && typeof projectOrOpts === "object"
      ? projectOrOpts
      : { project: projectOrOpts };
  const ws = opts.workspace ?? opts.project;
  const p = ws !== undefined && ws !== null && String(ws) !== "" ? String(ws) : null;
  const b = typeof opts.branch === "string" && opts.branch.trim() ? normalizeBranch(opts.branch) : null;
  const reqTags = normalizeTags(opts.tags);
  const rows = db
    .prepare(
      `SELECT key, workspace, branch, tags_json, bytes, updated_at FROM kv_memory
       WHERE (? IS NULL OR workspace = ?)
         AND (? IS NULL OR branch = ?)
       ORDER BY updated_at DESC`
    )
    .all(p, p, b, b);
  return rows
    .map((r) => ({
      key: r.key,
      workspace: r.workspace,
      project: r.workspace,
      branch: r.branch || "main",
      tags: parseTagsJson(r.tags_json),
      bytes: r.bytes,
      updated_at: r.updated_at,
    }))
    .filter((r) => reqTags.length === 0 || reqTags.every((t) => r.tags.includes(t)));
}

// ── Glob & Sandbox Tools ─────────────────────────────────────────────
