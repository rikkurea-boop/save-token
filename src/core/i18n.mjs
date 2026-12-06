import { existsSync, readFileSync } from "node:fs";

export const DEFAULT_LANGUAGE = "en";
export const SUPPORTED_LANGUAGES = Object.freeze(["en", "vi"]);

const cache = new Map();
const tokenPattern = /\{([A-Za-z_][A-Za-z0-9_]*)\}/g;

const BUILTIN_FALLBACK_EN = Object.freeze({
  "hook.guard.transcript": "[save-token] Blocked raw transcript read ({name}); use save_token_resume or save_token_search instead.",
  "hook.guard.duplicate": "[save-token read-dedup] {file} ({range}) was already read in this session and is unchanged; reuse existing context if available.",
  "hook.guard.fullFile": "full file",
  "hook.session.header": "[Save Token External Cache] Branch/tag-scoped context available (0-LLM):",
  "hook.session.recall": "Use save_token_resume({ branch }) or save_token_search({ queries, branch, tags }) instead of re-reading old transcripts.",
  "hook.session.snapshot": "[Auto-loaded latest snapshot for branch \"{branch}\"{tags}]:",
  "statusline.saved": "saved",
  "statusline.branch": "branch",
  "statusline.context": "ctx",
  "statusline.dbMissing": "DB missing",
  "statusline.dbError": "DB error",
  "statusline.sqliteUnavailable": "SQLite readonly unavailable",
  "statusline.contextNear": "context near limit",
  "mcp.warning.spill": " | WARN: output >=9KB risks host output.txt spill; filter in JS or lower maxOutputChars",
  "mcp.tip.indexed": " | Tip: pass intent:\"<keyword>\" or call save_token_search({source:\"{label}\",queries:[...]})",
});

export function normalizeLanguage(value) {
  if (typeof value !== "string") return DEFAULT_LANGUAGE;
  const primary = value.trim().toLowerCase().split(/[-_]/, 1)[0];
  return SUPPORTED_LANGUAGES.includes(primary) ? primary : DEFAULT_LANGUAGE;
}

export function resolveLanguage({ env = process.env, argv = process.argv.slice(2) } = {}) {
  let cli;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") break;
    if (arg === "--lang") {
      cli = typeof argv[i + 1] === "string" && !argv[i + 1].startsWith("-") ? argv[++i] : "";
    } else if (typeof arg === "string" && arg.startsWith("--lang=")) {
      cli = arg.slice("--lang=".length);
    }
  }
  return normalizeLanguage(cli ?? env?.SAVE_TOKEN_LANG);
}

function loadCatalog(language) {
  if (cache.has(language)) return cache.get(language);
  const url = new URL(`../../locales/${language}.json`, import.meta.url);
  try {
    if (!existsSync(url)) {
      if (language === DEFAULT_LANGUAGE) return BUILTIN_FALLBACK_EN;
      return loadCatalog(DEFAULT_LANGUAGE);
    }
    const parsed = JSON.parse(readFileSync(url, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return language === DEFAULT_LANGUAGE ? BUILTIN_FALLBACK_EN : loadCatalog(DEFAULT_LANGUAGE);
    }
    const catalog = Object.create(null);
    for (const [k, v] of Object.entries(parsed)) {
      if (k && typeof v === "string" && v.trim()) catalog[k] = v;
    }
    Object.freeze(catalog);
    cache.set(language, catalog);
    return catalog;
  } catch {
    return language === DEFAULT_LANGUAGE ? BUILTIN_FALLBACK_EN : loadCatalog(DEFAULT_LANGUAGE);
  }
}

export function createTranslator(options = {}) {
  const language = resolveLanguage(options);
  function t(key, values = {}) {
    const english = loadCatalog(DEFAULT_LANGUAGE);
    const localized = language === DEFAULT_LANGUAGE ? english : loadCatalog(language);
    const template = localized[key] ?? english[key] ?? BUILTIN_FALLBACK_EN[key] ?? String(key);
    return template.replace(tokenPattern, (_, name) =>
      values && Object.hasOwn(values, name) ? String(values[name]) : `{${name}}`
    );
  }
  return Object.freeze({ language, t });
}

export const { language, t } = createTranslator();
