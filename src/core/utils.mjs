import fsSync from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { STRIPPED_ENV_KEYS } from "./runtime-state.mjs";

export function parseTagsJson(raw) {
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed.map(String) : [];
  } catch { return []; }
}

export function isSafePathWithin(targetPath, baseDir) {
  if (!targetPath || !baseDir) return false;
  const norm = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));
  const rel = path.relative(norm(baseDir), norm(targetPath));
  return rel !== "" && !rel.startsWith("..") && !path.isAbsolute(rel);
}

export function clampNumber(val, min, max, fallback) {
  if (typeof val !== "number" || !Number.isFinite(val)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(val)));
}

export function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

export function isRegExpLike(val) {
  return val instanceof RegExp || Object.prototype.toString.call(val) === "[object RegExp]";
}

export function utf8Bytes(s) {
  return Buffer.byteLength(s, "utf8");
}

export function capBytes(s, maxBytes) {
  const buf = Buffer.from(s, "utf8");
  if (buf.length <= maxBytes) return { text: s, cut: false, fullBytes: buf.length };
  const dec = new StringDecoder("utf8");
  const text = dec.write(buf.subarray(0, maxBytes));
  return { text, cut: true, fullBytes: buf.length };
}

export function withDarwinPath(rawPath = "") {
  const parts = String(rawPath).split(path.delimiter).filter(Boolean);
  if (process.platform === "darwin") {
    for (const p of ["/opt/homebrew/bin", "/usr/local/bin"]) {
      if (!parts.includes(p)) parts.push(p);
    }
  }
  return parts;
}

export function buildChildEnv(extra = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const up = k.toUpperCase();
    if (STRIPPED_ENV_KEYS.has(up)) continue;
    if (up.startsWith("NODE_") && up.endsWith("_OPTIONS")) continue;
    env[k] = v;
  }
  if (process.platform === "darwin") {
    env.PATH = withDarwinPath(env.PATH || env.Path || "").join(path.delimiter);
  }
  return { ...env, NO_COLOR: "1", FORCE_COLOR: "0", ...extra };
}

export function killTree(pid) {
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    } else {
      process.kill(-pid, "SIGKILL");
    }
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already exited
    }
  }
}

// ── HTML Text Extraction (compactOutput imported from ../scripts/compact-engine.mjs) ──

export function htmlToCleanText(html) {
  let s = String(html)
    .replace(/<(script|style|svg|noscript|nav|footer)\b[^>]*>[\s\S]*?<\/\1>/gi, "\n")
    .replace(/<!--[\s\S]*?-->/g, "")
    .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article|blockquote|pre)>/gi, "\n")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  s = s
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'");
  return s
    .split(/\r?\n/)
    .map((l) => l.replace(/[ \t]+/g, " ").trim())
    .filter((l, idx, arr) => l !== "" || (idx > 0 && arr[idx - 1] !== ""))
    .join("\n")
    .trim();
}

// ── Chunking & FTS5 Indexing / Search ────────────────────────────────


export function shrinkJsonNode(val, budgetChars) {
  if (val == null || typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "string") {
    if (val.length <= budgetChars) return val;
    const keep = Math.max(24, budgetChars - 24);
    return `${val.slice(0, keep)}...--- TRUNCATED ---`;
  }
  if (Array.isArray(val)) {
    const out = [];
    const perItemGuess = Math.max(48, Math.floor(budgetChars / Math.max(1, Math.min(val.length, 6))));
    for (let i = 0; i < val.length; i++) {
      const candidateItem = shrinkJsonNode(val[i], perItemGuess);
      const testArr = [...out, candidateItem, `--- TRUNCATED: omitted ${val.length - i - 1} items ---`];
      if (JSON.stringify(testArr, null, 2).length > budgetChars && out.length > 0) {
        out.push(`--- TRUNCATED: omitted ${val.length - i} items ---`);
        return out;
      }
      out.push(candidateItem);
    }
    return out;
  }
  if (typeof val === "object") {
    const entries = Object.entries(val);
    entries.sort((a, b) => JSON.stringify(a[1] ?? null).length - JSON.stringify(b[1] ?? null).length);
    const out = {};
    for (let i = 0; i < entries.length; i++) {
      const [k, v] = entries[i];
      const remainingBudget = Math.max(80, budgetChars - JSON.stringify(out, null, 2).length);
      const candidateVal = shrinkJsonNode(v, Math.floor(remainingBudget * 0.6));
      const next = { ...out, [k]: candidateVal };
      if (JSON.stringify(next, null, 2).length > budgetChars && Object.keys(out).length > 0) {
        out.__truncated__ = `--- TRUNCATED: omitted ${entries.length - i} keys ---`;
        return out;
      }
      out[k] = candidateVal;
    }
    return out;
  }
  return String(val);
}

export function truncateStructured(value, budgetChars) {
  const raw = JSON.stringify(value, null, 2);
  if (raw.length <= budgetChars) return { text: raw, truncated: false };
  const shrunk = shrinkJsonNode(value, Math.max(200, budgetChars));
  let text = JSON.stringify(shrunk, null, 2);
  if (text.length > budgetChars) {
    text = JSON.stringify(
      { truncated: "--- TRUNCATED ---", preview: raw.slice(0, Math.max(120, budgetChars - 80)) },
      null,
      2
    );
  }
  return { text, truncated: true };
}

export function globToRegex(pattern) {
  const norm = toPosix(pattern || "**/*").replace(/^\.\//, "");
  let re = "^";
  let i = 0;
  while (i < norm.length) {
    const ch = norm[i];
    if (ch === "*") {
      if (norm[i + 1] === "*") {
        if (norm[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 3;
        } else {
          re += ".*";
          i += 2;
        }
      } else {
        re += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      re += "[^/]";
      i += 1;
    } else if ("\\^$.|+()[]{}".includes(ch)) {
      re += "\\" + ch;
      i += 1;
    } else {
      re += ch;
      i += 1;
    }
  }
  re += "$";
  return new RegExp(re);
}

export function formatLogArg(arg) {
  if (typeof arg === "string") return arg;
  try {
    return JSON.stringify(arg);
  } catch {
    return String(arg);
  }
}

export function quoteShellArg(val) {
  if (Array.isArray(val)) return val.map(quoteShellArg).join(" ");
  const s = String(val);
  if (s === "") return '""';
  if (/^[a-zA-Z0-9_./:-]+$/.test(s)) return s;
  if (process.platform === "win32") return `"${s.replace(/"/g, '\\"')}"`;
  return `'${s.replace(/'/g, "'\\''")}'`;
}

export function findCommandOnPath(cmd) {
  const dirs = withDarwinPath(process.env.PATH || process.env.Path || "");
  const isWin = process.platform === "win32";
  const exts = isWin ? (process.env.PATHEXT || ".EXE;.CMD;.BAT;.COM").split(";") : [""];
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, cmd + (isWin && !path.extname(cmd) ? ext.toLowerCase() : ""));
      const fullUpper = path.join(dir, cmd + (isWin && !path.extname(cmd) ? ext : ""));
      for (const candidate of [full, fullUpper]) {
        try {
          const st = fsSync.statSync(candidate, { throwIfNoEntry: false });
          if (st && st.isFile()) return candidate;
        } catch {
          // ignore unreadable entries
        }
      }
    }
  }
  return null;
}

