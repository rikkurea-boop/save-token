import path from "node:path";
import vm from "node:vm";
import { compactOutput } from "../../scripts/compact-engine.mjs";
import { normalizeBranch, normalizeTags } from "../../scripts/context-meta.mjs";
import { DEFAULT_CHUNK_BYTES, DEFAULT_MAX_OUTPUT_CHARS, DATA_DIR, DB_PATH, SERVER_INFO, runtime } from "./runtime-state.mjs";
import { db, recordMetricEvent } from "./db.mjs";
import { indexIntoStore, queryStore, selectChunksForBudget } from "./db-search.mjs";
import { listMemory } from "./db-memory.mjs";
import { buildSandboxTools } from "./sandbox-tools.mjs";
import { createTranslator } from "./i18n.mjs";
import { clampNumber, formatLogArg, killTree, toPosix, truncateStructured, utf8Bytes } from "./utils.mjs";

const { t } = createTranslator();

export async function executeCodeMode(args = {}) {
  runtime.metrics.calls.exec += 1;
  const startMs = Date.now();
  const code = typeof args.code === "string" ? args.code : "";
  if (!code.trim()) {
    return { isError: true, text: "Invalid arguments: 'code' must be a non-empty string." };
  }
  if (args.resetState === true) {
    runtime.sessionState = Object.create(null);
  }

  const cwd = args.cwd ? path.resolve(String(args.cwd)) : process.cwd();
  const mode = args.mode === "write" ? "write" : "readonly";
  const intent = typeof args.intent === "string" ? args.intent.trim() : "";
  const timeoutMs = clampNumber(args.timeoutMs, 1000, 300000, 30000);
  const maxOutputChars = clampNumber(args.maxOutputChars, 500, 32000, DEFAULT_MAX_OUTPUT_CHARS);

  const logs = [];
  const captureLog =
    (prefix) =>
    (...items) => {
      logs.push((prefix ? `[${prefix}] ` : "") + items.map(formatLogArg).join(" "));
    };

  const byteTracker = { internalBytes: 0 };
  const abortController = new AbortController();
  const activePids = new Set();
  const { tools: sandboxTools, $ } = buildSandboxTools(
    cwd,
    mode,
    timeoutMs,
    byteTracker,
    abortController.signal,
    activePids
  );

  const context = vm.createContext({
    tools: sandboxTools,
    state: runtime.sessionState,
    $,
    console: {
      log: captureLog(""),
      warn: captureLog("WARN"),
      error: captureLog("ERROR"),
    },
    JSON,
    Math,
    Date,
    RegExp,
    Map,
    Set,
    Promise,
    URL,
    Buffer,
    TextEncoder,
    TextDecoder,
    Intl,
    setTimeout,
    clearTimeout,
  });

  const wrapped = `(async () => {\n${code}\n})()`;
  let timer;
  try {
    const executionPromise = vm.runInContext(wrapped, context, { timeout: timeoutMs });
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        abortController.abort();
        for (const pid of activePids) {
          killTree(pid);
        }
        activePids.clear();
        reject(new Error(`Execution timed out after ${timeoutMs}ms`));
      }, timeoutMs);
    });
    const result = await Promise.race([executionPromise, timeoutPromise]);

    const logSection = logs.length > 0 ? `--- logs ---\n${logs.join("\n")}\n` : "";
    const isStructured = result !== undefined && typeof result === "object" && result !== null;
    const rawResultStr =
      result === undefined ? (logs.length === 0 ? "undefined" : "") : typeof result === "string" ? result : JSON.stringify(result, null, 2);
    const fullBody = `${logSection}${rawResultStr}`.trimEnd();

    const elapsedMs = Date.now() - startMs;
    const rawOutputBytes = utf8Bytes(fullBody);
    const processedBytes = Math.max(byteTracker.internalBytes, rawOutputBytes);

    let outBody = fullBody;
    let indexedLabel = null;
    const reserve = 150;
    const bodyBudget = Math.max(250, maxOutputChars - reserve);

    if (fullBody.length > maxOutputChars || (intent && fullBody.length > 0)) {
      const label = `exec:${++runtime.execSeq}-${Date.now().toString(36)}`;
      const { sourceId } = indexIntoStore(label, fullBody, Math.min(DEFAULT_CHUNK_BYTES, Math.max(512, Math.floor(bodyBudget * 0.7))));
      indexedLabel = label;

      if (intent) {
        outBody = selectChunksForBudget(sourceId, intent, bodyBudget);
      } else if (isStructured && !logSection) {
        outBody = truncateStructured(result, bodyBudget).text;
      } else if (fullBody.length > maxOutputChars) {
        outBody = selectChunksForBudget(sourceId, "", bodyBudget);
      }
    }

    const outBytes = utf8Bytes(outBody);
    const indexTag = indexedLabel ? ` | INDEXED as "${indexedLabel}"` : "";
    const guardTag =
      outBytes >= 9000
        ? t("mcp.warning.spill")
        : indexedLabel && !intent
          ? ` | TIP: filter in JS or query via save_token_search(source="${indexedLabel}")`
          : "";
    const finalText = `${outBody}\n[save-token | ${elapsedMs}ms | mode=${mode} | raw=${processedBytes}B | returned=${outBytes}B${indexTag}${guardTag}]`;
    const finalBytes = utf8Bytes(finalText);
    runtime.metrics.rawBytes += processedBytes;
    runtime.metrics.returnedBytes += finalBytes;
    recordMetricEvent("exec", processedBytes, finalBytes, toPosix(cwd));
    return { isError: false, text: finalText };
  } catch (err) {
    const elapsedMs = Date.now() - startMs;
    const msg = err?.stack || err?.message || String(err);
    const logPrefix = logs.length > 0 ? `--- logs ---\n${logs.join("\n")}\n` : "";
    const rawErr = `${logPrefix}Error: ${msg}`;
    const errLimit = Math.max(250, maxOutputChars - 120);
    const errBody = rawErr.length > errLimit ? `${rawErr.slice(0, errLimit)}\n...[truncated]` : rawErr;
    const footer = `[save-token | ${elapsedMs}ms | mode=${mode} | failed]`;
    const text = `${errBody}\n${footer}`;
    const errRaw = Math.max(byteTracker.internalBytes, utf8Bytes(rawErr) + utf8Bytes(footer) + 1);
    const errRet = utf8Bytes(text);
    runtime.metrics.rawBytes += errRaw;
    runtime.metrics.returnedBytes += errRet;
    recordMetricEvent("exec_error", errRaw, errRet, toPosix(cwd));
    return { isError: true, text };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function executePoll(args = {}) {
  runtime.metrics.calls.poll += 1;
  const jobId = typeof args.jobId === "string" ? args.jobId : "";
  const rec = runtime.jobs.get(jobId);
  if (!rec) {
    return { isError: true, text: `Unknown jobId: "${jobId}"` };
  }

  if (args.kill === true) rec.kill();
  const waitMs = clampNumber(args.waitMs, 0, 30000, 0);
  if (waitMs > 0 && rec.status === "running") {
    await rec.wait(waitMs);
  }

  const intent = typeof args.intent === "string" ? args.intent.trim() : "";
  const maxOutputChars = clampNumber(args.maxOutputChars, 500, 32000, DEFAULT_MAX_OUTPUT_CHARS);
  const { stdout, stderr } = rec.getOutput();
  let combined = [stdout, stderr ? `--- stderr ---\n${stderr}` : ""].filter(Boolean).join("\n").trim();
  const rawBytes = utf8Bytes(combined);
  if (args.compact === true && combined) {
    combined = compactOutput(combined);
  }
  const elapsedMs = (rec.finishedAt ?? Date.now()) - rec.startedAt;

  let display = combined;
  let indexedLabel = null;
  if (combined.length > maxOutputChars || (intent && combined.length > 0)) {
    const label = `job:${jobId}`;
    const { sourceId } = indexIntoStore(label, combined, Math.min(DEFAULT_CHUNK_BYTES, Math.max(512, Math.floor((maxOutputChars - 160) * 0.7))));
    indexedLabel = label;
    display = selectChunksForBudget(sourceId, intent, Math.max(250, maxOutputChars - 160));
  }

  const header = `[poll ${jobId} | status=${rec.status} | exit=${rec.exitCode} | elapsed=${elapsedMs}ms${indexedLabel ? ` | INDEXED as "${indexedLabel}"` : ""}]`;
  const finalText = display ? `${header}\n${display}` : header;
  const pollRetBytes = utf8Bytes(finalText);
  runtime.metrics.rawBytes += rawBytes;
  runtime.metrics.returnedBytes += pollRetBytes;
  recordMetricEvent("poll", rawBytes, pollRetBytes, "");
  return { isError: false, text: finalText };
}

export function executeSearch(args = {}) {
  runtime.metrics.calls.search += 1;
  const queries = Array.isArray(args.queries) ? args.queries.map(String) : [];
  if (queries.length === 0) {
    return { isError: true, text: "Invalid arguments: 'queries' must be a non-empty string array." };
  }
  const source = typeof args.source === "string" && args.source.trim() ? args.source.trim() : undefined;
  const branch = typeof args.branch === "string" && args.branch.trim() ? normalizeBranch(args.branch) : undefined;
  const tags = normalizeTags(args.tags);
  const limit = clampNumber(args.limit, 1, 20, 5);
  const maxOutputChars = clampNumber(args.maxOutputChars, 500, 32000, DEFAULT_MAX_OUTPUT_CHARS);

  const seen = new Set();
  const sections = [];
  let used = 0;

  for (const q of queries) {
    const hits = queryStore(q, { source, branch, tags, limit });
    const scopeLabel = [branch ? `branch=${branch}` : "", tags.length ? `tags=${tags.join(",")}` : ""].filter(Boolean).join(" | ");
    const lines = [`## Query: ${q}${scopeLabel ? ` [${scopeLabel}]` : ""}`];
    if (hits.length === 0) {
      lines.push(scopeLabel ? "(no matches in scope)" : "(no matches)");
    } else {
      for (const h of hits) {
        const k = `${h.sourceId}:${h.ord}`;
        if (seen.has(k)) continue;
        seen.add(k);
        const branchTag = h.branch && h.branch !== "main" ? ` | branch=${h.branch}` : "";
        const tagsPart = h.tags && h.tags.length > 0 ? ` | tags=${h.tags.join(",")}` : "";
        const head = `[${h.source} #${h.ord}${h.title ? ` | ${h.title}` : ""}${branchTag}${tagsPart} | ${h.tier}]`;
        const block = `${head}\n${h.body}`;
        if (used + block.length > maxOutputChars - 120 && sections.length > 0) break;
        lines.push(block);
        used += block.length;
      }
    }
    sections.push(lines.join("\n"));
  }

  const totalIndexedBytes = Number(db.prepare("SELECT COALESCE(SUM(bytes_total), 0) AS n FROM sources").get().n);
  const out = sections.join("\n\n").slice(0, maxOutputChars);
  const searchRetBytes = utf8Bytes(out);
  runtime.metrics.rawBytes += totalIndexedBytes;
  runtime.metrics.returnedBytes += searchRetBytes;
  recordMetricEvent("search", totalIndexedBytes, searchRetBytes, "");
  return { isError: false, text: out };
}


export function executeStats() {
  const stateKeys = Object.entries(runtime.sessionState).map(([key, val]) => {
    let type = typeof val;
    if (Array.isArray(val)) type = `array(${val.length})`;
    else if (val && type === "object") type = `object(${Object.keys(val).length} keys)`;
    let estBytes = 0;
    try {
      estBytes = utf8Bytes(JSON.stringify(val) ?? "");
    } catch {
      estBytes = 0;
    }
    return { key, type, estBytes };
  });

  const memoryKeys = listMemory();
  const indexedSources = db
    .prepare("SELECT label, bytes_total AS bytes, chunk_count AS chunks FROM sources ORDER BY id DESC LIMIT 30")
    .all();
  const handoffCount = Number(db.prepare("SELECT COUNT(*) AS n FROM handoffs").get().n);
  const branches = db
    .prepare("SELECT DISTINCT branch FROM handoffs UNION SELECT DISTINCT branch FROM sources")
    .all()
    .map((r) => normalizeBranch(r.branch));

  const backgroundJobs = [...runtime.jobs.values()].map((j) => ({
    jobId: j.jobId,
    status: j.status,
    exitCode: j.exitCode,
    elapsedMs: (j.finishedAt ?? Date.now()) - j.startedAt,
  }));

  const savedBytes = Math.max(0, runtime.metrics.rawBytes - runtime.metrics.returnedBytes);
  const savedPct = runtime.metrics.rawBytes > 0 ? Number(((savedBytes / runtime.metrics.rawBytes) * 100).toFixed(1)) : 0;

  let lifetime = {
    events: 0,
    rawProcessed: 0,
    returnedToContext: 0,
    savedBytes: 0,
    savedPct: 0,
    estTokensSaved: 0,
    byTool: [],
  };
  try {
    const agg = db
      .prepare(
        `SELECT COUNT(*) AS events,
                COALESCE(SUM(raw_bytes), 0) AS rawProcessed,
                COALESCE(SUM(returned_bytes), 0) AS returnedToContext,
                COALESCE(SUM(saved_bytes), 0) AS savedBytes
         FROM metrics_events`
      )
      .get();
    const rawTotal = Number(agg?.rawProcessed || 0);
    const retTotal = Number(agg?.returnedToContext || 0);
    const savedTotal = Number(agg?.savedBytes || 0);
    const byTool = db
      .prepare(
        `SELECT tool,
                COUNT(*) AS calls,
                COALESCE(SUM(raw_bytes), 0) AS rawBytes,
                COALESCE(SUM(returned_bytes), 0) AS returnedBytes,
                COALESCE(SUM(saved_bytes), 0) AS savedBytes
         FROM metrics_events
         GROUP BY tool
         ORDER BY savedBytes DESC, calls DESC`
      )
      .all()
      .map((r) => ({
        tool: r.tool,
        calls: Number(r.calls || 0),
        rawBytes: Number(r.rawBytes || 0),
        returnedBytes: Number(r.returnedBytes || 0),
        savedBytes: Number(r.savedBytes || 0),
      }));
    lifetime = {
      events: Number(agg?.events || 0),
      rawProcessed: rawTotal,
      returnedToContext: retTotal,
      savedBytes: savedTotal,
      savedPct: rawTotal > 0 ? Number(((savedTotal / rawTotal) * 100).toFixed(1)) : 0,
      estTokensSaved: Math.round(savedTotal / 4),
      byTool,
    };
  } catch {
    // Fallback to zeroed lifetime runtime.metrics if table is unavailable.
  }

  return {
    isError: false,
    text: JSON.stringify(
      {
        version: SERVER_INFO.version,
        dbPath: toPosix(DB_PATH),
        calls: runtime.metrics.calls,
        bytes: {
          rawProcessed: runtime.metrics.rawBytes,
          returnedToContext: runtime.metrics.returnedBytes,
          savedBytes,
          savedPct,
          estTokensSaved: Math.round(savedBytes / 4),
        },
        lifetime,
        stateKeys,
        memoryKeys,
        indexedSources,
        handoffCount,
        branches,
        backgroundJobs,
      },
      null,
      2
    ),
  };
}
