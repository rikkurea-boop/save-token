import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";

const home = mkdtempSync(join(tmpdir(), "save-token-status-"));
const script = fileURLToPath(new URL("../scripts/statusline.mjs", import.meta.url));
const dbPath = join(home, "store.db");
const env = { ...process.env, SAVE_TOKEN_DB_PATH: dbPath, SAVE_TOKEN_HOME: home, ANTIGRAVITY_APP_DATA_DIR: join(home, "agy"), ANTIGRAVITY_CONVERSATION_ID: "", SAVE_TOKEN_BRANCH: "", SAVE_TOKEN_CONTEXT_USED: "", SAVE_TOKEN_CONTEXT_LIMIT: "" };
delete env.SAVE_TOKEN_CONTEXT_USED;
delete env.SAVE_TOKEN_CONTEXT_LIMIT;
function run(args = [], extra = {}) {
  const r = spawnSync(process.execPath, ["--no-warnings=ExperimentalWarning", script, ...args], {
    cwd: home, env: { ...env, ...extra }, encoding: "utf8", timeout: 5000,
  });
  assert.ifError(r.error);
  return r;
}
function json(args = [], extra = {}) {
  const r = run(["--json", ...args], extra);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trimEnd().split("\n").length, 1);
  return JSON.parse(r.stdout);
}
try {
  assert.deepEqual(json().warnings, ["DB_MISSING"]);
  assert.equal(existsSync(dbPath), false);
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("CREATE TABLE metrics_events(raw_bytes INTEGER, returned_bytes INTEGER, saved_bytes INTEGER); CREATE TABLE handoffs(id TEXT, conversation_id TEXT, branch TEXT, created_at INTEGER);");
    assert.equal(json().savedPct, 0);
    db.exec("INSERT INTO metrics_events VALUES (2000, 500, 1500), (1000, 1300, 0); INSERT INTO handoffs VALUES ('a','c1','feature-a',1), ('b','c2','unrelated',2);");
  } finally { db.close(); }
  const before = readFileSync(dbPath);
  const got = json(["--conversation-id", "c1", "--context-used", "16000", "--context-limit", "20000"]);
  assert.equal(got.savedPct, 50);
  assert.equal(got.savedKB, 1.5);
  assert.equal(got.branch, "feature-a");
  assert.equal(got.contextPct, 80);
  assert.deepEqual(got.warnings, ["CONTEXT_NEAR"]);
  assert.equal(json(["--conversation-id", "missing"]).branch, null);
  assert.equal(json(["--context-used", "15999", "--context-limit", "20000"]).warnings.length, 0);
  assert.equal(json(["--context-used", "25000", "--context-limit", "20000"]).contextPct, 125);
  assert.equal(json().contextPct, null);
  assert.match(run(["--lang", "vi"]).stdout, /tiết kiệm 50\.0% 1\.5KB/);
  assert.equal(run(["--lang", "xx"]).status, 2);
  assert.equal(run(["--context-limit", "0"]).status, 2);
  assert.deepEqual(readFileSync(dbPath), before);
  const logs = join(home, "agy", "brain", "c1", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript_full.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "PLANNER_RESPONSE", input_tokens: 10000, cache_read_tokens: 6000 }) + "\n");
  const tail = json(["--conversation-id", "c1", "--context-limit", "20000"]);
  assert.equal(tail.contextSource, "planner-tail");
  assert.equal(tail.contextPct, 80);
  writeFileSync(transcript, readFileSync(transcript, "utf8") + '{"type":"CHECKPOINT"}\n');
  assert.equal(json(["--conversation-id", "c1", "--context-limit", "20000"]).contextPct, null);
  const broken = join(home, "broken.db");
  writeFileSync(broken, "not sqlite");
  assert.deepEqual(json([], { SAVE_TOKEN_DB_PATH: broken }).warnings, ["DB_ERROR"]);
  console.log("PASS statusline: readonly, missing/corrupt DB, metrics, branch, context, language and CLI");
} finally { rmSync(home, { recursive: true, force: true }); }
