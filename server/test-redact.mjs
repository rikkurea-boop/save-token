import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { redactSecrets, redactSecretsDetailed, redactObject } from "../src/core/redact.mjs";
import { createHandoffStore } from "../scripts/handoff-store.mjs";
import { distillTranscriptFile } from "../scripts/distill-chat.mjs";

const api = `sk-${"a".repeat(24)}`;
const cases = [
  ["-----BEGIN RSA PRIVATE KEY-----\nsecret\n-----END RSA PRIVATE KEY-----", "PEM_KEY"],
  [api, "API_KEY"],
  [`sk-proj-${"a".repeat(24)}`, "API_KEY"],
  [`sk-ant-${"a".repeat(24)}`, "API_KEY"],
  ...["ghp", "gho", "ghu", "ghs", "ghr"].map(p => [`${p}_${"a".repeat(24)}`, "GITHUB_TOKEN"]),
  [`github_pat_${"a_".repeat(20)}`, "GITHUB_TOKEN"],
  ...["AKIA", "ASIA"].map(p => [p + "A".repeat(16), "AWS_KEY"]),
  [`AIza${"a".repeat(35)}`, "GOOGLE_KEY"],
  ...["b", "a", "p", "r", "s"].map(p => [`xox${p}-${"a".repeat(15)}`, "SLACK_TOKEN"]),
  ...["s", "r"].map(p => [`${p}k_live_${"a".repeat(20)}`, "STRIPE_KEY"]),
  ["eyJabcdefghijk.eyJabcdefghijk.abcdefghijk", "JWT"],
];
for (const [secret, type] of cases) {
  assert.deepEqual(redactSecretsDetailed(secret), { text: `[REDACTED:${type}]`, redactions: 1, types: [type] });
}
for (const scheme of ["Bearer", "Basic"]) {
  assert.equal(redactSecrets(`Authorization: ${scheme} abcdefghijklmnopqrst`), `Authorization: ${scheme} [REDACTED:AUTH]`);
}
assert.equal(redactSecrets("Bearer abcdefghijklmnopqrst"), "Bearer [REDACTED:AUTH]");
for (const protocol of ["http", "https", "postgres", "postgresql", "mysql", "mongodb", "mongodb+srv", "redis", "amqp"]) {
  assert.equal(redactSecrets(`${protocol}://user:password123@host/db`), `${protocol}://user:[REDACTED:URL_PASS]@host/db`);
}
for (const name of ["API_KEY", "API_SECRET", "SECRET_KEY", "ACCESS_TOKEN", "AUTH_TOKEN", "PRIVATE_KEY", "DB_PASSWORD", "DATABASE_URL", "CSRF_TOKEN", "PASSWORD", "PASSWD", "ANTIGRAVITY_CSRF_TOKEN"]) {
  assert.equal(redactSecrets(`${name}="abcdefghijk"`), `${name}="[REDACTED:SECRET]"`);
}
assert.equal(redactSecrets("DATABASE_URL=postgres://user:password123@host/db"), "DATABASE_URL=[REDACTED:SECRET]");
const unchanged = [
  "32ed9a3d-3ef2-405d-a72f-803c0a28c0ad", "f04d343", "ANTIGRAVITY_CSRF_TOKEN", "save_token_resume",
  "${API_KEY}", "<your-secret>", "/home/user/project/file.mjs", "C:\\Users\\Admin\\project\\file.mjs",
  ...["${ENV_VAR}", "$VARIABLE", "<your-secret>", "**********", "changeme", "[REDACTED:SECRET]"].map(v => `API_KEY=${v}`),
  "Authorization: Bearer [REDACTED:AUTH]", "https://user:[REDACTED:URL_PASS]@host",
];
for (const value of unchanged) assert.equal(redactSecrets(value), value);
assert.equal(redactSecrets(null), "");
assert.equal(redactSecrets(undefined), "");
assert.equal(redactSecrets(42), "42");
assert.equal(redactSecrets(Symbol("test")), "Symbol(test)");
const combined = cases.map(([s]) => s).join("\n");
const detailed = redactSecretsDetailed(combined);
assert.equal(detailed.redactions, cases.length);
assert.deepEqual(detailed.types, [...new Set(cases.map(([, t]) => t))].sort());
assert.equal(redactSecretsDetailed(detailed.text).redactions, 0);
assert.equal(redactSecrets(`Authorization: Bearer ${api}`), "Authorization: Bearer [REDACTED:API_KEY]");
const original = { nested: [{ key: api }, null, 42] };
original.self = original;
const cloned = redactObject(original);
assert.notEqual(cloned, original);
assert.equal(cloned.self, cloned);
assert.equal(cloned.nested[0].key, "[REDACTED:API_KEY]");
assert.equal(original.nested[0].key, api);
assert.equal(cloned.nested[1], null);
assert.equal(cloned.nested[2], 42);
assert.equal(redactObject(null), null);
assert.equal(redactObject(false), false);
assert.equal(Object.hasOwn(redactObject(JSON.parse('{"__proto__":"safe"}')), "__proto__"), true);

const temp = mkdtempSync(join(tmpdir(), "save-token-redact-"));
const oldEnv = { SAVE_TOKEN_DB_PATH: process.env.SAVE_TOKEN_DB_PATH, SAVE_TOKEN_DATA_DIR: process.env.SAVE_TOKEN_DATA_DIR };
let coreDb, handoffs, inspector;
try {
  process.env.SAVE_TOKEN_DB_PATH = join(temp, "core.db");
  process.env.SAVE_TOKEN_DATA_DIR = temp;
  const { indexIntoStore } = await import("../src/core/db-search.mjs");
  coreDb = (await import("../src/core/db.mjs")).db;
  const input = `# ${api}\nPASSWORD=abcdefghijk\n${"x".repeat(250)} ${api}`;
  const indexed = indexIntoStore("safe", input, 256);
  assert.equal(indexed.bytesTotal, Buffer.byteLength(redactSecrets(input)));
  for (const table of ["chunks", "chunks_tri"]) {
    const rows = coreDb.prepare(`SELECT title, body FROM ${table} WHERE source_id = ? ORDER BY ord`).all(indexed.sourceId);
    assert.ok(rows.length > 0);
    assert.ok(!JSON.stringify(rows).includes(api));
    assert.ok(!JSON.stringify(rows).includes("abcdefghijk"));
  }
  const raw = indexIntoStore("raw", api, undefined, { redact: false });
  for (const table of ["chunks", "chunks_tri"]) {
    assert.equal(coreDb.prepare(`SELECT body FROM ${table} WHERE source_id = ?`).get(raw.sourceId).body, api);
  }
  handoffs = createHandoffStore({ dbPath: join(temp, "handoffs.db") });
  const saved = handoffs.saveHandoff({ title: api, summaryMd: `# ${api}\nPASSWORD=abcdefghijk`, branch: "test" });
  assert.equal(saved.title, "[REDACTED:API_KEY]");
  assert.ok(saved.summaryMd.startsWith("# [REDACTED:API_KEY]\n> Historical snapshot ("));
  assert.ok(saved.summaryMd.includes("\nPASSWORD=[REDACTED:SECRET]"));
  for (const file of [saved.filePath, saved.progressPath]) {
    const content = readFileSync(file, "utf8");
    assert.ok(content.includes("[REDACTED:"));
    assert.ok(!content.includes(api) && !content.includes("abcdefghijk"));
  }
  inspector = new DatabaseSync(handoffs.dbPath);
  for (const table of ["handoffs", "chunks", "chunks_tri"]) {
    const rows = inspector.prepare(`SELECT * FROM ${table}`).all();
    assert.ok(rows.length > 0);
    assert.ok(!JSON.stringify(rows).includes(api) && !JSON.stringify(rows).includes("abcdefghijk"));
  }
  const live = handoffs.syncLiveProgress({ title: api, summaryMd: `PASSWORD=abcdefghijk ${api}`, branch: "live" });
  assert.ok(!readFileSync(live.progressPath, "utf8").includes(api));
  assert.ok(!readFileSync(live.progressPath, "utf8").includes("abcdefghijk"));
  const logs = join(temp, "brain", "session-test", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript.jsonl");
  writeFileSync(transcript, JSON.stringify({ type: "USER_INPUT", content: `Remember ${api} PASSWORD=abcdefghijk`, step_index: 0 }) + "\n");
  const cacheDir = join(temp, "distilled");
  const details = await distillTranscriptFile(transcript, { conversationId: "session-test", cacheDir });
  for (const output of [JSON.stringify(details), readFileSync(join(cacheDir, "session-test.md"), "utf8"), readFileSync(join(cacheDir, "session-test.anchor.json"), "utf8")]) {
    assert.ok(output.includes("[REDACTED:"));
    assert.ok(!output.includes(api) && !output.includes("abcdefghijk"));
  }
  const incremental = await distillTranscriptFile(transcript, { conversationId: "session-test", cacheDir });
  assert.equal(incremental.anchored.deltaSteps, 0);
  assert.ok(!JSON.stringify(incremental).includes(api));
  const pem = `-----BEGIN PRIVATE KEY-----\n${"private-material".repeat(80)}\n-----END PRIVATE KEY-----`;
  writeFileSync(transcript, JSON.stringify({ type: "USER_INPUT", content: `Remember ${pem}`, step_index: 0 }) + "\n");
  const clipped = await distillTranscriptFile(transcript, { conversationId: "long-secret", cacheDir, noCache: true });
  assert.ok(clipped.summaryMd.includes("[REDACTED:PEM_KEY]"));
  assert.ok(!clipped.summaryMd.includes("private-material"));
  console.log("PASS: secret patterns, guards, counts, cycles, isolated SQLite, handoffs, progress, distillation, cache and pre-clipping redaction");
} finally {
  inspector?.close();
  handoffs?.close();
  coreDb?.close();
  for (const [key, value] of Object.entries(oldEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(temp, { recursive: true, force: true });
}
