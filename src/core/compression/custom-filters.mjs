import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stripAnsi } from "./ansi.mjs";

function compileRuleRe(pat, flags = "i") {
  if (!pat) return null;
  try {
    return pat instanceof RegExp ? pat : new RegExp(String(pat), flags);
  } catch {
    return null;
  }
}

/**
 * Load 3-tier custom filter rules (project .save-token/filters.json -> pluginData/filters.json).
 * Fail-open: malformed or missing files are silently ignored.
 */
export function loadCustomFilters(cwd = "", pluginDataDir = "") {
  const candidates = [];
  if (cwd) candidates.push(join(cwd, ".save-token", "filters.json"));
  if (process.env.SAVE_TOKEN_FILTERS_PATH?.trim()) {
    candidates.push(process.env.SAVE_TOKEN_FILTERS_PATH.trim());
  }
  const userDir =
    pluginDataDir ||
    process.env.PLUGIN_DATA?.trim() ||
    join(homedir(), ".gemini", "antigravity", "plugin_data", "save-token");
  candidates.push(join(userDir, "filters.json"));

  const out = [];
  for (const fp of candidates) {
    if (!fp || !existsSync(fp)) continue;
    try {
      const parsed = JSON.parse(readFileSync(fp, "utf8"));
      const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.rules) ? parsed.rules : [];
      for (const r of arr) {
        if (r && typeof r === "object" && r.match_command) out.push(r);
      }
    } catch {
      // Fail-open on malformed custom filter file.
    }
  }
  return out;
}

/**
 * RTK-style 8-stage deterministic filter pipeline with `match_output` + `unless` error guard.
 */
export function applyFilterRules(text, commandHint = "", rules = []) {
  const raw = String(text ?? "");
  const hint = String(commandHint || "").trim();
  if (!hint || !Array.isArray(rules) || rules.length === 0) {
    return { matched: false, text: raw };
  }

  let matchedRule = null;
  for (const r of rules) {
    const cmdRe = compileRuleRe(r?.match_command, "i");
    if (cmdRe && cmdRe.test(hint)) {
      matchedRule = r;
      break;
    }
  }
  if (!matchedRule) return { matched: false, text: raw };

  let cur = matchedRule.strip_ansi === false ? raw : stripAnsi(raw);
  cur = cur.replace(/\r\n/g, "\n");

  // Stage 2: line-by-line regex replace
  if (Array.isArray(matchedRule.replace) && matchedRule.replace.length > 0) {
    const subs = matchedRule.replace
      .map((item) => {
        const re = compileRuleRe(item?.pattern, item?.flags || "g");
        return re ? [re, String(item?.to ?? "")] : null;
      })
      .filter(Boolean);
    if (subs.length > 0) {
      cur = cur
        .split("\n")
        .map((ln) => subs.reduce((acc, [re, to]) => acc.replace(re, to), ln))
        .join("\n");
    }
  }

  // Stage 3: short-circuit match_output with `unless` safety guard
  if (Array.isArray(matchedRule.match_output)) {
    for (const ruleHit of matchedRule.match_output) {
      const patRe = compileRuleRe(ruleHit?.pattern, "i");
      if (!patRe || !patRe.test(cur)) continue;
      const unlessRe = compileRuleRe(ruleHit?.unless, "i");
      if (unlessRe && unlessRe.test(cur)) continue;
      return {
        matched: true,
        shortCircuited: true,
        rule: String(matchedRule.name || matchedRule.match_command),
        text: String(ruleHit?.message ?? "").trim(),
      };
    }
  }

  let lines = cur.split("\n");

  // Stage 4: keep_lines / strip_lines
  if (Array.isArray(matchedRule.keep_lines) && matchedRule.keep_lines.length > 0) {
    const keepers = matchedRule.keep_lines.map((p) => compileRuleRe(p, "i")).filter(Boolean);
    if (keepers.length > 0) lines = lines.filter((ln) => keepers.some((re) => re.test(ln)));
  } else if (Array.isArray(matchedRule.strip_lines) && matchedRule.strip_lines.length > 0) {
    const droppers = matchedRule.strip_lines.map((p) => compileRuleRe(p, "i")).filter(Boolean);
    if (droppers.length > 0) lines = lines.filter((ln) => !droppers.some((re) => re.test(ln)));
  }

  // Stage 5: truncate_lines_at
  const lineMax = Number(matchedRule.truncate_lines_at);
  if (Number.isFinite(lineMax) && lineMax >= 20) {
    const cap = Math.trunc(lineMax);
    lines = lines.map((ln) => (ln.length > cap ? `${ln.slice(0, cap - 1)}…` : ln));
  }

  // Stage 6: head_lines + tail_lines
  const headN = Number(matchedRule.head_lines) > 0 ? Math.trunc(Number(matchedRule.head_lines)) : 0;
  const tailN = Number(matchedRule.tail_lines) > 0 ? Math.trunc(Number(matchedRule.tail_lines)) : 0;
  if ((headN > 0 || tailN > 0) && lines.length > headN + tailN + 1) {
    const omitted = lines.length - headN - tailN;
    const headPart = headN > 0 ? lines.slice(0, headN) : [];
    const tailPart = tailN > 0 ? lines.slice(-tailN) : [];
    lines = [...headPart, `... [omitted ${omitted} lines] ...`, ...tailPart];
  }

  // Stage 7: max_lines
  const absMax = Number(matchedRule.max_lines);
  if (Number.isFinite(absMax) && absMax > 0 && lines.length > absMax) {
    const omitted = lines.length - Math.trunc(absMax);
    lines = [...lines.slice(0, Math.trunc(absMax)), `... [capped ${omitted} more lines]`];
  }

  // Stage 8: on_empty
  let out = lines.join("\n").trim();
  if (!out && matchedRule.on_empty) out = String(matchedRule.on_empty);
  return { matched: true, rule: String(matchedRule.name || matchedRule.match_command), text: out };
}

