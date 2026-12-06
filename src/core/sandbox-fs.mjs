import fs from "node:fs/promises";
import path from "node:path";
import { extractOutline, extractSymbolSlice } from "../../scripts/code-outline.mjs";
import { buildRepoMap } from "../../scripts/repo-map.mjs";
import { DEFAULT_IGNORES } from "./runtime-state.mjs";
import { clampNumber, globToRegex, isRegExpLike, toPosix, utf8Bytes } from "./utils.mjs";

export function buildFsTools({ baseCwd, resolvePath, assertWriteAllowed, byteTracker }) {
  async function walkFiles(dir, { ignore = [], maxFiles = 5000 } = {}) {
    const rootDir = resolvePath(dir);
    const ignoreSet = new Set([...DEFAULT_IGNORES, ...ignore]);
    const files = [];

    async function visit(currentDir) {
      if (files.length >= maxFiles) return;
      let entries;
      try {
        entries = await fs.readdir(currentDir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        if (files.length >= maxFiles) break;
        if (ignoreSet.has(entry.name)) continue;
        const full = path.join(currentDir, entry.name);
        if (entry.isDirectory()) {
          await visit(full);
        } else if (entry.isFile()) {
          files.push(toPosix(path.relative(rootDir, full)));
        }
      }
    }

    await visit(rootDir);
    return files;
  }

  async function glob(pattern = "**/*", opts = {}) {
    const dir = opts.dir ?? ".";
    const regex = globToRegex(pattern);
    const all = await walkFiles(dir, {
      ignore: opts.ignore ?? [],
      maxFiles: opts.maxFiles ?? 5000,
    });
    return all.filter((rel) => regex.test(rel));
  }

  async function ls(dirPath = ".", opts = {}) {
    const rootDir = resolvePath(dirPath);
    const recursive = Boolean(opts.recursive);
    const maxDepth = typeof opts.depth === "number" ? opts.depth : recursive ? 10 : 1;
    const out = [];

    async function visit(currentDir, depth) {
      if (depth > maxDepth) return;
      const entries = await fs.readdir(currentDir, { withFileTypes: true });
      for (const entry of entries) {
        if (DEFAULT_IGNORES.has(entry.name)) continue;
        const full = path.join(currentDir, entry.name);
        const rel = toPosix(path.relative(rootDir, full));
        out.push({
          path: rel,
          name: entry.name,
          type: entry.isDirectory() ? "dir" : entry.isFile() ? "file" : "other",
        });
        if (recursive && entry.isDirectory() && depth < maxDepth) {
          await visit(full, depth + 1);
        }
      }
    }

    await visit(rootDir, 1);
    return out;
  }

  async function stat(filePath) {
    const full = resolvePath(filePath);
    try {
      const s = await fs.stat(full);
      return { exists: true, isFile: s.isFile(), isDirectory: s.isDirectory(), size: s.size, mtimeMs: s.mtimeMs };
    } catch {
      return { exists: false, isFile: false, isDirectory: false, size: 0, mtimeMs: 0 };
    }
  }

  async function read(filePath, opts = {}) {
    const full = resolvePath(filePath);
    const text = await fs.readFile(full, "utf8");
    byteTracker.internalBytes += utf8Bytes(text);
    if (opts.startLine == null && opts.endLine == null) return text;
    const lines = text.split(/\r?\n/);
    const start = Math.max(1, Number(opts.startLine ?? 1));
    const end = Math.min(lines.length, Number(opts.endLine ?? lines.length));
    return lines.slice(start - 1, end).join("\n");
  }

  async function readJson(filePath) {
    return JSON.parse(await read(filePath));
  }

  async function readMany(paths, opts = {}) {
    return Promise.all(
      paths.map(async (p) => {
        try {
          const content = await read(p, opts);
          return {
            path: toPosix(p),
            content,
            lineCount: content === "" ? 0 : content.split(/\r?\n/).length,
            error: null,
          };
        } catch (err) {
          return { path: toPosix(p), content: null, lineCount: 0, error: err?.message ?? String(err) };
        }
      })
    );
  }

  async function outline(target = ".", opts = {}) {
    const rawTarget = String(target || ".");
    const isPattern = /[*?{}]/.test(rawTarget);
    if (!isPattern) {
      const s = await stat(rawTarget);
      if (s.isFile) {
        const text = await read(rawTarget);
        return { path: toPosix(rawTarget), ...extractOutline(text, rawTarget, opts) };
      }
    }
    const maxFiles = clampNumber(opts.maxFiles, 1, 50, 20);
    const matches = await glob(isPattern ? rawTarget : "**/*", {
      dir: isPattern ? opts.dir ?? "." : rawTarget,
      ignore: opts.ignore ?? [],
    });
    const outFiles = [];
    for (const rel of matches.slice(0, maxFiles)) {
      const fullTarget = isPattern ? path.join(opts.dir ?? ".", rel) : path.join(rawTarget, rel);
      try {
        const text = await read(fullTarget);
        outFiles.push({ path: toPosix(rel), ...extractOutline(text, rel, opts) });
      } catch {
        // skip binary/unreadable
      }
    }
    return { totalMatched: matches.length, shown: outFiles.length, files: outFiles };
  }

  async function readSymbol(filePath, symbolName, opts = {}) {
    const text = await read(filePath);
    return { path: toPosix(filePath), ...extractSymbolSlice(text, filePath, symbolName, opts) };
  }

  async function repoMap(target = ".", opts = {}) {
    const absTarget = resolvePath(target);
    const map = buildRepoMap(absTarget, opts);
    byteTracker.rawBytes += Buffer.byteLength(map.text || "", "utf8");
    return map;
  }

  function compactData(raw, opts = {}) {
    return compactStructuredData(raw, opts);
  }

  function toToon(value, opts = {}) {
    return encodeToon(value, opts);
  }

  function stripComments(code, filePath = "") {
    return stripSourceComments(code, filePath);
  }

  async function grep(pattern, opts = {}) {
    const dir = opts.dir ?? ".";
    const rootDir = resolvePath(dir);
    const globPattern = opts.glob ?? "**/*";
    const ignoreCase = Boolean(opts.ignoreCase);
    const maxMatches = clampNumber(opts.maxMatches, 1, 5000, 200);
    const contextLines = clampNumber(opts.contextLines, 0, 20, 0);
    const maxFileBytes = clampNumber(opts.maxFileBytes, 1024, 20 * 1024 * 1024, 1048576);

    let rx;
    if (isRegExpLike(pattern)) {
      const flags = pattern.flags.replace(/g/g, "") + (ignoreCase && !pattern.flags.includes("i") ? "i" : "");
      rx = new RegExp(pattern.source, flags);
    } else {
      const flags = ignoreCase ? "i" : "";
      try {
        rx = new RegExp(String(pattern), flags);
      } catch {
        rx = new RegExp(String(pattern).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);
      }
    }

    const candidates = await glob(globPattern, { dir, ignore: opts.ignore ?? [] });
    const matches = [];
    let scannedFiles = 0;
    let truncated = false;

    for (const rel of candidates) {
      if (matches.length >= maxMatches) {
        truncated = true;
        break;
      }
      const full = path.join(rootDir, rel);
      let st;
      try {
        st = await fs.stat(full);
      } catch {
        continue;
      }
      if (!st.isFile() || st.size > maxFileBytes) continue;

      let buf;
      try {
        buf = await fs.readFile(full);
      } catch {
        continue;
      }
      if (buf.subarray(0, 4096).includes(0)) continue;
      scannedFiles += 1;
      byteTracker.internalBytes += buf.length;

      const lines = buf.toString("utf8").split(/\r?\n/);
      for (let idx = 0; idx < lines.length; idx++) {
        if (rx.test(lines[idx])) {
          const item = { file: rel, line: idx + 1, text: lines[idx] };
          if (contextLines > 0) {
            const from = Math.max(0, idx - contextLines);
            const to = Math.min(lines.length, idx + contextLines + 1);
            item.context = lines.slice(from, to);
          }
          matches.push(item);
          if (matches.length >= maxMatches) {
            truncated = true;
            break;
          }
        }
      }
    }

    return { scannedFiles, totalMatches: matches.length, truncated, matches };
  }

  async function write(filePath, content) {
    assertWriteAllowed("write");
    const full = resolvePath(filePath);
    await fs.mkdir(path.dirname(full), { recursive: true });
    await fs.writeFile(full, String(content), "utf8");
    return { file: toPosix(filePath), bytes: utf8Bytes(String(content)) };
  }

  async function replace(filePath, search, replacement, opts = {}) {
    const dryRun = Boolean(opts.dryRun);
    const all = opts.all !== false;
    if (!dryRun) assertWriteAllowed("replace");

    const full = resolvePath(filePath);
    const original = await fs.readFile(full, "utf8");
    byteTracker.internalBytes += utf8Bytes(original);
    let updated = original;
    let replacements = 0;

    if (isRegExpLike(search)) {
      let flags = search.flags;
      if (all && !flags.includes("g")) flags += "g";
      if (!all && flags.includes("g")) flags = flags.replace(/g/g, "");
      const rx = new RegExp(search.source, flags);
      updated = original.replace(rx, (...args) => {
        replacements += 1;
        return typeof replacement === "function" ? replacement(...args) : String(replacement);
      });
    } else {
      const needle = String(search);
      const rep = String(replacement);
      if (needle.length > 0) {
        if (all) {
          const parts = original.split(needle);
          replacements = parts.length - 1;
          if (replacements > 0) updated = parts.join(rep);
        } else {
          const idx = original.indexOf(needle);
          if (idx !== -1) {
            replacements = 1;
            updated = original.slice(0, idx) + rep + original.slice(idx + needle.length);
          }
        }
      }
    }

    const changed = replacements > 0 && updated !== original;
    if (!dryRun && changed) {
      await fs.writeFile(full, updated, "utf8");
    }

    return { file: toPosix(filePath), replacements, changed, dryRun };
  }

  async function edit(filePath, oldStr, newStr, opts = {}) {
    return replace(filePath, oldStr, newStr, { ...opts, all: Boolean(opts.all) });
  }

  async function batchReplace(files, search, replacement, opts = {}) {
    const dryRun = Boolean(opts.dryRun);
    if (!dryRun) assertWriteAllowed("batchReplace");
    const touched = [];
    let totalReplacements = 0;
    for (const f of files) {
      const res = await replace(f, search, replacement, opts);
      if (res.replacements > 0) {
        touched.push({ file: res.file, replacements: res.replacements });
        totalReplacements += res.replacements;
      }
    }
    return { dryRun, scanned: files.length, modified: touched.length, totalReplacements, files: touched };
  }

  return {
    glob, ls, read, readMany, grep,
    outline: async (filePath) => {
      const full = resolvePath(filePath);
      const text = await fs.readFile(full, "utf8");
      byteTracker.internalBytes += utf8Bytes(text);
      return extractOutline(text, filePath);
    },
    readSymbol: async (filePath, symbolName, opts = {}) => {
      const full = resolvePath(filePath);
      const text = await fs.readFile(full, "utf8");
      byteTracker.internalBytes += utf8Bytes(text);
      return extractSymbolSlice(text, filePath, symbolName, opts);
    },
    repoMap: async (dir = ".", opts = {}) => {
      const rootDir = resolvePath(dir);
      const map = await buildRepoMap(rootDir, opts);
      byteTracker.internalBytes += utf8Bytes(map?.text || "");
      return map;
    },
    write, replace, edit, batchReplace,
  };
}
