import { stripAnsi } from "./ansi.mjs";
import { applyFilterRules, loadCustomFilters } from "./custom-filters.mjs";

export function detectCompactKind(rawLines, commandHint = "") {
  const hint = String(commandHint || "").trim();
  if (hint) {
    if (/^\s*git\s+status\b/i.test(hint)) return "git-status";
    if (/^\s*git\s+diff\b/i.test(hint)) return "git-diff";
    if (/^\s*git\s+log\b/i.test(hint)) return "git-log";
    if (/\b(?:vitest|jest|pytest|cargo\s+test|go\s+test|dotnet\s+test|(?:npm|pnpm|yarn)\s+(?:run\s+)?test)\b/i.test(hint) || /--test\b/i.test(hint)) {
      return "test";
    }
    if (/\b(?:tsc|eslint|ruff|mypy|flake8|vite|webpack|cargo\s+(?:build|check|clippy)|(?:npm|pnpm|yarn)\s+run\s+(?:build|lint|typecheck))\b/i.test(hint)) {
      return "build-lint";
    }
    if (/\b(?:npm|pnpm|yarn)\s+(?:install|ci)\b|\bpip3?\s+install\b/i.test(hint)) {
      return "install";
    }
    if (/\b(?:docker(?:\s+compose)?\s+logs|kubectl\s+logs)\b/i.test(hint)) {
      return "docker-logs";
    }
  }

  const headSample = rawLines.slice(0, 40);
  const tailSample = rawLines.length > 40 ? rawLines.slice(-15) : [];
  const sample = [...headSample, ...tailSample].join("\n");
  if (/^diff --git\s/m.test(sample)) return "git-diff";
  if (/^commit\s+[0-9a-f]{7,40}\b/m.test(sample) && /^Date:\s+/m.test(sample)) return "git-log";
  if (/^\s*(?:M|A|D|R|\?\?)\s+\S/m.test(sample) && rawLines.length > 6) return "git-status";
  if (/(?:PASS|FAIL|AssertionError|ERR!|Tests?:|passed|failed)/i.test(sample) || /^(?:\s*(?:ok\s+\d+|✓|✔)\b.*(?:\r?\n|$)){3,}/im.test(sample)) return "test";
  if (/(?:error TS\d+|eslint|warning\[|error\[E\d+\]|\d+\s+errors?\s+generated)/i.test(sample)) return "build-lint";
  if (/(?:added \d+ packages|Successfully installed|Resolving dependencies|Fetching metadata)/i.test(sample)) return "install";
  const searchMatchCount = headSample.filter((ln) => /^(?:[A-Za-z]:)?[^\s:][^:]*:\d+:/.test(ln.trim())).length;
  if (searchMatchCount >= 8) return "search";
  return "generic";
}

function compactGitStatus(rawLines) {
  const out = [];
  const entries = [];
  for (const ln of rawLines) {
    const t = ln.trim();
    if (!t) continue;
    if (/^\(use "git /i.test(t) || /^Changes (?:to be committed|not staged)|^Untracked files:/i.test(t)) continue;
    const m = ln.match(/^\s*([MADRCU?!]{1,2}|modified:|new file:|deleted:|renamed:)\s+(.+)$/);
    if (m) {
      entries.push({ code: m[1].replace(":", ""), file: m[2].trim() });
    } else if (/^On branch\b|^Your branch\b|^HEAD detached\b|^nothing to commit/i.test(t)) {
      out.push(t);
    } else if (entries.length === 0) {
      out.push(ln);
    }
  }
  if (entries.length === 0) return rawLines.join("\n").trim();

  if (entries.length <= 15) {
    for (const e of entries) out.push(`${e.code} ${e.file}`);
    return out.join("\n").trim();
  }

  const byCode = new Map();
  for (const e of entries) {
    if (!byCode.has(e.code)) byCode.set(e.code, []);
    byCode.get(e.code).push(e.file);
  }
  out.push(`Summary: ${entries.length} changed files`);
  for (const [code, files] of byCode.entries()) {
    const shown = files.slice(0, 8).join(", ");
    const extra = files.length > 8 ? ` (+${files.length - 8} more)` : "";
    out.push(`[${code}] (${files.length}): ${shown}${extra}`);
  }
  return out.join("\n").trim();
}

function compactGitDiff(rawLines, maxChars = 0) {
  const files = [];
  let cur = null;
  for (const ln of rawLines) {
    if (ln.startsWith("diff --git ")) {
      if (cur) files.push(cur);
      const m = ln.match(/^diff --git a\/(.+?) b\/(.+)$/);
      cur = { header: ln, name: m ? m[2] : ln.slice(11), adds: 0, dels: 0, hunks: [] };
      continue;
    }
    if (!cur) continue;
    if (ln.startsWith("@@")) {
      cur.hunks.push(ln);
    } else if (ln.startsWith("+") && !ln.startsWith("+++")) {
      cur.adds += 1;
      if (cur.hunks.length <= 20) cur.hunks.push(ln);
    } else if (ln.startsWith("-") && !ln.startsWith("---")) {
      cur.dels += 1;
      if (cur.hunks.length <= 20) cur.hunks.push(ln);
    }
  }
  if (cur) files.push(cur);
  if (files.length === 0) return rawLines.join("\n").trim();

  const totalAdd = files.reduce((s, f) => s + f.adds, 0);
  const totalDel = files.reduce((s, f) => s + f.dels, 0);
  const summaryLines = [
    `Diff summary: ${files.length} file(s), +${totalAdd} -${totalDel}`,
    ...files.map((f) => `- ${f.name} (+${f.adds} -${f.dels})`),
  ];

  const detailLines = [];
  for (const f of files) {
    detailLines.push(`--- ${f.name} (+${f.adds} -${f.dels}) ---`);
    detailLines.push(...f.hunks.slice(0, 18));
    if (f.hunks.length > 18) detailLines.push(`... [${f.hunks.length - 18} more diff lines in ${f.name}]`);
  }

  const full = `${summaryLines.join("\n")}\n\n${detailLines.join("\n")}`.trim();
  if (maxChars > 0 && full.length > maxChars) {
    const budget = Math.max(200, maxChars - summaryLines.join("\n").length - 40);
    if (budget < 300) return summaryLines.join("\n").trim();
    return `${summaryLines.join("\n")}\n\n${detailLines.join("\n").slice(0, budget)}\n... [diff hunks truncated; file list above complete]`.trim();
  }
  return full;
}

function compactGitLog(rawLines) {
  const commits = [];
  let cur = null;
  for (const ln of rawLines) {
    const cm = ln.match(/^commit\s+([0-9a-f]{7,40})(.*)$/i);
    if (cm) {
      if (cur) commits.push(cur);
      cur = { hash: cm[1].slice(0, 8), author: "", date: "", msg: [] };
      continue;
    }
    if (!cur) continue;
    if (ln.startsWith("Author:")) {
      cur.author = ln.slice(7).replace(/<[^>]+>/g, "").trim();
    } else if (ln.startsWith("Date:")) {
      cur.date = ln.slice(5).trim().slice(0, 16);
    } else if (ln.trim()) {
      cur.msg.push(ln.trim());
    }
  }
  if (cur) commits.push(cur);
  if (commits.length === 0) return rawLines.join("\n").trim();

  const shown = commits.slice(0, 40).map((c) => {
    const subj = c.msg[0] || "(no message)";
    return `${c.hash}${c.date ? ` | ${c.date}` : ""}${c.author ? ` | ${c.author}` : ""}: ${subj}`;
  });
  if (commits.length > 40) shown.push(`... [${commits.length - 40} older commits omitted]`);
  return shown.join("\n");
}

function compactTestOutput(rawLines) {
  const out = [];
  let blankRun = 0;
  let passSkipped = 0;
  const flushPass = () => {
    if (passSkipped > 0) {
      out.push(`... [collapsed ${passSkipped} passing/progress lines]`);
      passSkipped = 0;
    }
  };
  for (const ln of rawLines) {
    const trimmed = ln.trim();
    const isImportant =
      /(?:fail|error|err!|warn|exception|assert|fatal|traceback|summary|tests?:|total:|passed|failed|exit code)/i.test(
        trimmed
      );
    const isPassOrNoise =
      !isImportant &&
      (/^(?:PASS|ok\s+\d+|✓|✔|\.\s*$)/i.test(trimmed) || /^\s*at\s+node:internal/.test(trimmed));
    if (isPassOrNoise) {
      passSkipped += 1;
      continue;
    }
    flushPass();
    if (trimmed === "") {
      blankRun += 1;
      if (blankRun <= 1) out.push("");
    } else {
      blankRun = 0;
      out.push(ln);
    }
  }
  flushPass();
  return out.join("\n").trim();
}

function compactBuildOrInstall(rawLines, mode) {
  const out = [];
  const seenDiag = new Set();
  let skippedNoise = 0;
  for (const ln of rawLines) {
    const t = ln.trim();
    if (!t) continue;
    const isNoise = mode === "install"
      ? /^(?:idealTree|reify:|http fetch|npm warn deprecated|Downloading|Installing|Collecting|Using cached|Building wheel)/i.test(t)
      : /^(?:compiling|checking|building|bundling|transforming|rendering chunks|\[\d+\/\d+\])\b/i.test(t);
    if (isNoise && !/(?:error|err!|fatal|vulnerabilit)/i.test(t)) {
      skippedNoise += 1;
      continue;
    }
    if (/error\s+TS\d+|^\s*\d+:\d+\s+(?:error|warning)/i.test(t)) {
      const key = t.replace(/\s+/g, " ");
      if (seenDiag.has(key)) {
        skippedNoise += 1;
        continue;
      }
      seenDiag.add(key);
    }
    out.push(ln);
  }
  if (skippedNoise > 0 && out.length > 0) {
    out.unshift(`... [filtered ${skippedNoise} progress/duplicate lines]`);
  }
  return (out.length ? out : rawLines).join("\n").trim();
}

function compactGenericOrLogs(rawLines, isLogs = false) {
  const out = [];
  let blankRun = 0;
  let i = 0;
  while (i < rawLines.length) {
    const cur = rawLines[i];
    if (cur.trim() === "") {
      blankRun += 1;
      if (blankRun <= 1) out.push("");
      i += 1;
      continue;
    }
    blankRun = 0;
    let rep = 1;
    while (i + rep < rawLines.length && rawLines[i + rep] === cur) {
      rep += 1;
    }
    if (rep > 2) {
      out.push(`${cur} ... (x${rep} repeats)`);
      i += rep;
    } else {
      out.push(cur);
      i += 1;
    }
  }
  if (isLogs && out.length > 120) {
    const important = [];
    const seen = new Set();
    out.forEach((ln, idx) => {
      if (/(?:error|warn|fatal|exception|panic|traceback)/i.test(ln) && !seen.has(idx)) {
        seen.add(idx);
        important.push(`[L${idx + 1}] ${ln}`);
      }
    });
    const head = out.slice(0, 25);
    const tail = out.slice(-45);
    return [
      ...head,
      `\n... [collapsed ${out.length - 70} middle log lines; ${important.length} error/warn highlights] ...`,
      ...important.slice(0, 30),
      `\n--- tail ---`,
      ...tail,
    ].join("\n").trim();
  }
  return out.join("\n").trim();
}

function capMiddle(text, maxChars) {
  if (!maxChars || text.length <= maxChars) return text;
  const headCap = Math.floor(maxChars * 0.45);
  const tailCap = Math.max(120, maxChars - headCap - 70);
  const omitted = text.length - headCap - tailCap;
  return `${text.slice(0, headCap).trimEnd()}\n... [trimmed ${omitted} chars] ...\n${text.slice(-tailCap).trimStart()}`;
}

function compactSearchOutput(rawLines) {
  const byFile = new Map();
  const extra = [];
  for (const ln of rawLines) {
    const m = ln.match(/^((?:[A-Za-z]:)?[^:\r\n]+?):(\d+):(.*)$/);
    if (m) {
      const fp = m[1].trim();
      if (!byFile.has(fp)) byFile.set(fp, []);
      byFile.get(fp).push({ line: m[2], text: m[3].trim() });
    } else if (ln.trim()) {
      extra.push(ln.trim());
    }
  }
  if (byFile.size === 0) return rawLines.join("\n").trim();

  let totalMatches = 0;
  for (const arr of byFile.values()) totalMatches += arr.length;
  const out = [`Search summary: ${totalMatches} matches across ${byFile.size} file(s)`];
  let shownFiles = 0;
  for (const [fp, items] of byFile.entries()) {
    if (shownFiles >= 30) {
      out.push(`... [${byFile.size - shownFiles} more files omitted]`);
      break;
    }
    shownFiles += 1;
    out.push(`- ${fp} (${items.length}):`);
    for (const it of items.slice(0, 6)) {
      const clipTxt = it.text.length > 140 ? `${it.text.slice(0, 139)}…` : it.text;
      out.push(`  L${it.line}: ${clipTxt}`);
    }
    if (items.length > 6) out.push(`  ... [+${items.length - 6} more matches in ${fp}]`);
  }
  if (extra.length > 0 && extra.length <= 4) out.push(...extra);
  return out.join("\n").trim();
}


export function compactOutput(raw, optsOrKind = "auto") {
  const opts = typeof optsOrKind === "string" ? { kind: optsOrKind } : (optsOrKind || {});
  const customRules = Array.isArray(opts.customRules)
    ? opts.customRules
    : opts.cwd
      ? loadCustomFilters(opts.cwd, opts.pluginDataDir)
      : [];
  if (customRules.length > 0 && opts.commandHint) {
    const filtered = applyFilterRules(raw, opts.commandHint, customRules);
    if (filtered.matched) {
      return opts.maxChars > 0 ? capMiddle(filtered.text, opts.maxChars) : filtered.text;
    }
  }

  const cleaned = stripAnsi(raw).replace(/\r\n/g, "\n");
  const rawLines = cleaned.split("\n").map((ln) => {
    const idx = ln.lastIndexOf("\r");
    return idx >= 0 ? ln.slice(idx + 1) : ln;
  });

  const detected = !opts.kind || opts.kind === "auto"
    ? detectCompactKind(rawLines, opts.commandHint)
    : opts.kind;

  let result;
  if (detected === "git-status") result = compactGitStatus(rawLines);
  else if (detected === "git-diff") result = compactGitDiff(rawLines, opts.maxChars || 0);
  else if (detected === "git-log") result = compactGitLog(rawLines);
  else if (detected === "test") result = compactTestOutput(rawLines);
  else if (detected === "build-lint") result = compactBuildOrInstall(rawLines, "build");
  else if (detected === "install") result = compactBuildOrInstall(rawLines, "install");
  else if (detected === "search") result = compactSearchOutput(rawLines);
  else if (detected === "docker-logs") result = compactGenericOrLogs(rawLines, true);
  else result = compactGenericOrLogs(rawLines, false);

  return opts.maxChars > 0 ? capMiddle(result, opts.maxChars) : result;
}
