import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createTranslator, resolveLanguage } from "../src/core/i18n.mjs";
import { migrateKvMemory, withImmediateTransaction } from "../scripts/sqlite-store.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

// 1. Verify all src/core/** modules and server/save-token-mcp.mjs are < 20 KB
function walkJs(dir) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkJs(p));
    else if (e.name.endsWith(".mjs")) out.push(p);
  }
  return out;
}

for (const file of [...walkJs(path.join(ROOT, "src/core")), path.join(ROOT, "server/save-token-mcp.mjs"), path.join(ROOT, "scripts/compact-engine.mjs")]) {
  const bytes = fs.statSync(file).size;
  assert.ok(bytes < 20480, `Module ${path.relative(ROOT, file)} exceeds 20KB (${bytes}B)`);
}

// 2. Verify i18n EN default, VI override, and safe path traversal rejection
assert.equal(resolveLanguage({ env: {}, argv: [] }), "en");
assert.equal(resolveLanguage({ env: { SAVE_TOKEN_LANG: "vi-VN" }, argv: [] }), "vi");
assert.equal(resolveLanguage({ env: { SAVE_TOKEN_LANG: "vi" }, argv: ["--lang", "en"] }), "en");
assert.equal(resolveLanguage({ env: {}, argv: ["--lang", "../../etc/passwd"] }), "en");

const enT = createTranslator({ env: {}, argv: [] }).t;
const viT = createTranslator({ env: { SAVE_TOKEN_LANG: "vi" }, argv: [] }).t;
assert.match(enT("hook.guard.transcript", { name: "transcript.jsonl" }), /Blocked raw transcript/);
assert.match(viT("hook.guard.transcript", { name: "transcript.jsonl" }), /Đã chặn đọc thô/);

// 3. Verify legacy kv_memory migration + composite (workspace, branch, key) + rollback
const memDb = new DatabaseSync(":memory:");
memDb.exec(`
  CREATE TABLE kv_memory (
    key TEXT PRIMARY KEY,
    project TEXT NOT NULL DEFAULT '',
    value_json TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  INSERT INTO kv_memory(key, project, value_json, bytes, updated_at) VALUES ('k1', 'projA', '{"v":1}', 7, 100);
`);
const mig = migrateKvMemory(memDb);
assert.equal(mig.migrated, true);
assert.equal(mig.rows, 1);

memDb.prepare("INSERT INTO kv_memory(workspace, branch, key, value_json, bytes, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run("projB", "main", "k1", '{"v":2}', 7, 200);
memDb.prepare("INSERT INTO kv_memory(workspace, branch, key, value_json, bytes, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run("projA", "feat", "k1", '{"v":3}', 7, 300);
assert.equal(JSON.parse(memDb.prepare("SELECT value_json FROM kv_memory WHERE workspace='projA' AND branch='main' AND key='k1'").get().value_json).v, 1);
assert.equal(JSON.parse(memDb.prepare("SELECT value_json FROM kv_memory WHERE workspace='projB' AND branch='main' AND key='k1'").get().value_json).v, 2);
assert.equal(JSON.parse(memDb.prepare("SELECT value_json FROM kv_memory WHERE workspace='projA' AND branch='feat' AND key='k1'").get().value_json).v, 3);

assert.throws(() => {
  withImmediateTransaction(memDb, () => {
    memDb.prepare("INSERT INTO kv_memory(workspace, branch, key, value_json, bytes, updated_at) VALUES ('tx', 'main', 'k', '1', 1, 1)").run();
    throw new Error("boom");
  });
}, /boom/);
assert.equal(memDb.prepare("SELECT 1 FROM kv_memory WHERE workspace='tx'").get(), undefined);
memDb.close();

console.log("ALL I18N, MODULE SIZE (<20KB) & SQLITE MIGRATION TESTS PASSED");
