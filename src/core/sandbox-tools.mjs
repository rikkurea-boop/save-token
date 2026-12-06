import fsSync from "node:fs";
import path from "node:path";
import { exec, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { compactOutput, compactStructuredData, encodeToon, stripSourceComments } from "../../scripts/compact-engine.mjs";
import { DEFAULT_CHUNK_BYTES, MAX_BG_STREAM_BYTES, runtime } from "./runtime-state.mjs";
import { indexIntoStore, queryStore } from "./db-search.mjs";
import { loadMemory, listMemory, saveMemory } from "./db-memory.mjs";
import { buildFsTools } from "./sandbox-fs.mjs";
import { buildChildEnv, clampNumber, findCommandOnPath, htmlToCleanText, killTree, quoteShellArg, toPosix, utf8Bytes } from "./utils.mjs";

export function buildSandboxTools(baseCwd, mode, defaultTimeoutMs, byteTracker, abortSignal = null, activePids = new Set()) {
  const lexicalBase = path.resolve(baseCwd);
  let realBase = lexicalBase;
  try { realBase = fsSync.realpathSync(lexicalBase); } catch {}
  const isWithin = (r, c) => {
    const rel = path.relative(r, c);
    return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
  };
  const resolvePath = (target = ".") => {
    const resolved = path.resolve(lexicalBase, String(target));
    if (!isWithin(lexicalBase, resolved)) throw new Error(`Permission denied: path "${target}" escapes workspace root`);
    let probe = resolved;
    while (true) {
      if (fsSync.existsSync(probe)) {
        const realProbe = fsSync.realpathSync(probe);
        if (!isWithin(realBase, realProbe)) throw new Error(`Permission denied: symlink/junction "${target}" escapes workspace root`);
        break;
      }
      const parent = path.dirname(probe);
      if (parent === probe) break;
      probe = parent;
    }
    return resolved;
  };
  const childEnv = buildChildEnv();
  function assertWriteAllowed(action) {
    if (mode !== "write") throw new Error(`Permission denied: ${action} requires mode='write'`);
  }
  const fsTools = buildFsTools({ baseCwd, resolvePath, assertWriteAllowed, byteTracker });

  async function shell(cmd, opts = {}) {
    assertWriteAllowed("shell");
    if (abortSignal?.aborted) {
      throw new Error("Execution aborted");
    }
    const runCwd = opts.cwd ? resolvePath(opts.cwd) : baseCwd;
    const timeout = clampNumber(opts.timeout, 100, 300000, defaultTimeoutMs);
    return await new Promise((resolve) => {
      let settled = false;
      const child = exec(
        String(cmd),
        {
          cwd: runCwd,
          env: childEnv,
          timeout,
          signal: abortSignal || undefined,
          maxBuffer: 4 * 1024 * 1024,
          windowsHide: true,
        },
        (err, stdout = "", stderr = "") => {
          if (child.pid) activePids.delete(child.pid);
          if (settled) return;
          settled = true;
          const out = stdout ?? "";
          const errText = err ? (stderr || err.message || String(err)) : (stderr ?? "");
          byteTracker.internalBytes += utf8Bytes(out) + utf8Bytes(errText);
          if (!err) {
            resolve({ code: 0, stdout: out, stderr: errText });
          } else {
            resolve({
              code: typeof err?.code === "number" ? err.code : 1,
              stdout: out,
              stderr: errText,
            });
          }
        }
      );
      if (child.pid) activePids.add(child.pid);
    });
  }

  function makeShellTag() {
    const makeChain = (cmdStr, throwOnError = true) => {
      const run = async () => {
        const res = await shell(cmdStr);
        if (throwOnError && res.code !== 0) {
          throw new Error(`Command failed (${res.code}): ${cmdStr}\n${res.stderr || res.stdout}`);
        }
        return res;
      };
      return {
        nothrow() {
          return makeChain(cmdStr, false);
        },
        then(onFulfilled, onRejected) {
          return run().then(onFulfilled, onRejected);
        },
        catch(onRejected) {
          return run().catch(onRejected);
        },
        async text() {
          const res = await run();
          return res.stdout;
        },
        async lines() {
          const res = await run();
          return res.stdout
            .split(/\r?\n/)
            .map((s) => s.trim())
            .filter(Boolean);
        },
        async json() {
          const res = await run();
          return JSON.parse(res.stdout);
        },
        async compact(kind = "auto") {
          const res = await run();
          const compactOpts = typeof kind === "string"
            ? { kind, commandHint: cmdStr }
            : { ...(kind || {}), commandHint: cmdStr };
          return compactOutput([res.stdout, res.stderr].filter(Boolean).join("\n"), compactOpts);
        },
      };
    };

    return (strings, ...values) => {
      let cmd = strings[0] ?? "";
      for (let i = 0; i < values.length; i++) {
        cmd += quoteShellArg(values[i]) + (strings[i + 1] ?? "");
      }
      return makeChain(cmd.trim(), true);
    };
  }

  async function fetchText(url, opts = {}) {
    assertWriteAllowed("fetchText");
    const parsedUrl = new URL(String(url));
    if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
      throw new Error(`Permission denied: unsupported URL scheme "${parsedUrl.protocol}"`);
    }
    const timeoutMs = clampNumber(opts.timeoutMs, 1000, 60000, 15000);
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    const combinedSignal = abortSignal ? AbortSignal.any([abortSignal, timeoutSignal]) : timeoutSignal;
    const res = await fetch(String(url), {
      headers: {
        "User-Agent": "Mozilla/5.0 Antigravity-SaveToken/1.0",
        Accept: "text/html,application/json,text/plain;q=0.9,*/*;q=0.8",
        ...(opts.headers ?? {}),
      },
      signal: combinedSignal,
    });
    const raw = await res.text();
    byteTracker.internalBytes += utf8Bytes(raw);
    const contentType = (res.headers.get("content-type") || "").toLowerCase();

    if (
      res.status === 403 ||
      res.status === 429 ||
      /sorry\/index|g-recaptcha|hcaptcha|cf-turnstile|verify you are human/i.test(raw)
    ) {
      throw new Error(`Blocked/CAPTCHA (${res.status}) at ${url} — stop and report to user`);
    }
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} fetching ${url}`);
    }

    if (contentType.includes("application/json")) {
      return { status: res.status, contentType, json: JSON.parse(raw), text: raw };
    }
    if (contentType.includes("text/html") || /^\s*<!doctype\s+html|^\s*<html/i.test(raw)) {
      return { status: res.status, contentType, text: htmlToCleanText(raw) };
    }
    return { status: res.status, contentType, text: raw };
  }

  function detectClis(extraNames = []) {
    const list = [
      "git",
      "gh",
      "node",
      "python",
      "ffmpeg",
      "ffprobe",
      "curl",
      "uvx",
      "npx",
      "rtk",
      "agent-browser",
      "playwright-cli",
      "mcp2cli",
      "gdrive",
      "gsheets",
      "capcut",
      "obsidian",
      ...extraNames,
    ];
    const available = [];
    const missing = [];
    for (const name of [...new Set(list)]) {
      const p = findCommandOnPath(name);
      if (p) available.push({ name, path: toPosix(p) });
      else missing.push(name);
    }
    return { available, missing };
  }

  function index(label, text, opts = {}) {
    assertWriteAllowed("index");
    const info = indexIntoStore(label, String(text), DEFAULT_CHUNK_BYTES, opts);
    return { source: info.label, branch: info.branch, chunks: info.chunkCount, bytes: info.bytesTotal };
  }

  function search(queries, opts = {}) {
    const list = Array.isArray(queries) ? queries : [queries];
    const limit = opts.limit ?? 5;
    const seen = new Set();
    const hits = [];
    for (const q of list) {
      for (const h of queryStore(q, { source: opts.source, branch: opts.branch, tags: opts.tags, limit })) {
        const k = `${h.source}:${h.ord}`;
        if (seen.has(k)) continue;
        seen.add(k);
        hits.push(h);
      }
    }
    return hits;
  }

  function spawnBg(cmd, opts = {}) {
    assertWriteAllowed("spawnBg");
    if (runtime.jobs.size >= 20) {
      for (const [id, j] of runtime.jobs) {
        if (j.status !== "running") runtime.jobs.delete(id);
        if (runtime.jobs.size < 20) break;
      }
      if (runtime.jobs.size >= 20) {
        throw new Error("Background job limit (20) reached; poll or kill existing runtime.jobs first");
      }
    }
    const runCwd = opts.cwd ? resolvePath(opts.cwd) : baseCwd;
    const jobId = `job-${++runtime.jobSeq}`;
    const stdoutBufs = [];
    const stderrBufs = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;
    const waiters = [];

    const child = spawn(String(cmd), {
      cwd: runCwd,
      env: childEnv,
      shell: true,
      detached: process.platform !== "win32",
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    const record = {
      jobId,
      cmd: String(cmd),
      pid: child.pid ?? null,
      status: "running",
      exitCode: null,
      startedAt: Date.now(),
      finishedAt: null,
      getOutput() {
        return {
          stdout: Buffer.concat(stdoutBufs).toString("utf8"),
          stderr: Buffer.concat(stderrBufs).toString("utf8"),
        };
      },
      wait(ms) {
        if (settled) return Promise.resolve();
        return new Promise((resolve) => {
          const timer = setTimeout(resolve, ms);
          waiters.push(() => {
            clearTimeout(timer);
            resolve();
          });
        });
      },
      kill() {
        if (settled) return false;
        record.status = "killed";
        killTree(child.pid);
        return true;
      },
    };

    const finish = (status, code) => {
      if (settled) return;
      settled = true;
      if (record.status === "running") record.status = status;
      record.exitCode = code;
      record.finishedAt = Date.now();
      while (waiters.length > 0) waiters.shift()();
    };

    child.stdout?.on("data", (chunk) => {
      if (stdoutBytes < MAX_BG_STREAM_BYTES) {
        stdoutBufs.push(chunk);
        stdoutBytes += chunk.length;
      }
    });
    child.stderr?.on("data", (chunk) => {
      if (stderrBytes < MAX_BG_STREAM_BYTES) {
        stderrBufs.push(chunk);
        stderrBytes += chunk.length;
      }
    });
    child.on("close", (code) => finish(code === 0 ? "done" : "error", code));
    child.on("error", (err) => {
      stderrBufs.push(Buffer.from(err?.message ?? String(err), "utf8"));
      finish("error", 1);
    });

    runtime.jobs.set(jobId, record);
    return { jobId, pid: record.pid, status: "running" };
  }

  function distill(items, opts = {}) {
    const arr = Array.isArray(items) ? items : [];
    const limit = clampNumber(opts.limit, 1, 1000, 30);
    if (typeof opts.groupBy === "function") {
      const groups = {};
      for (const item of arr) {
        const key = String(opts.groupBy(item));
        if (!groups[key]) groups[key] = [];
        groups[key].push(item);
      }
      const summarized = Object.entries(groups).map(([key, list]) => ({
        key,
        count: list.length,
        sample: list.slice(0, limit),
      }));
      return {
        total: arr.length,
        shown: Math.min(arr.length, summarized.length),
        omitted: Math.max(0, arr.length - summarized.length),
        groups: summarized,
      };
    }
    const shownItems = arr.slice(0, limit);
    return {
      total: arr.length,
      shown: shownItems.length,
      omitted: Math.max(0, arr.length - shownItems.length),
      items: shownItems,
    };
  }

  return {
    tools: {
      state: runtime.sessionState,
      ...fsTools,
      compactOutput,
      compactData: (value, opts = {}) => compactStructuredData(value, opts),
      toToon: (value, opts = {}) => encodeToon(value, opts),
      stripComments: (code, filePath = "") => stripSourceComments(code, filePath),
      fetchText,
      detectClis,
      saveMemory: (key, value, opts = {}) => {
        assertWriteAllowed("saveMemory");
        return saveMemory(key, value, { workspace: baseCwd, ...opts });
      },
      loadMemory: (key, opts) => {
        if (opts && (opts.workspace !== undefined || opts.project !== undefined)) return loadMemory(key, opts);
        const scoped = loadMemory(key, { workspace: baseCwd, ...(opts || {}), fallbackGlobal: false });
        return scoped !== undefined ? scoped : loadMemory(key, opts);
      },
      listMemory: (opts = {}) =>
        listMemory(opts && typeof opts === "object" ? { workspace: baseCwd, ...opts } : { workspace: opts ?? baseCwd }),
      index,
      search,
      shell,
      spawnBg,
      distill,
    },
    $: makeShellTag(),
  };
}
