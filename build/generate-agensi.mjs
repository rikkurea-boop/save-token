#!/usr/bin/env node
/**
 * Builds the standalone Agensi.io Skill Pack ($5 one-time, English, zero relative imports, <20KB/script)
 * into dist/agensi/save-token-toolkit/ and packages dist/agensi/save-token-agensi-pack.zip.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const DIST_DIR = path.join(ROOT, "dist", "agensi");
const PACK_DIR = path.join(DIST_DIR, "save-token-toolkit");
const ZIP_PATH = path.join(DIST_DIR, "save-token-agensi-pack.zip");

function readRel(rel) {
  return fs.readFileSync(path.join(ROOT, rel), "utf8");
}

function stripImportsAndExports(code) {
  return code
    .replace(/^import\s+[\s\S]*?from\s+["'][^"']+["'];?\r?\n/gm, "")
    .replace(/^export\s+(?=(?:async\s+)?function\b|const\b|let\b|class\b)/gm, "");
}

function writeSkill(skillName, skillMd, scriptName, scriptCode) {
  const skillDir = path.join(PACK_DIR, skillName);
  const scriptsDir = path.join(skillDir, "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, "SKILL.md"), skillMd.trimStart(), "utf8");

  const scriptPath = path.join(scriptsDir, scriptName);
  fs.writeFileSync(scriptPath, scriptCode.trimStart(), "utf8");
  const bytes = Buffer.byteLength(scriptCode, "utf8");
  assert.ok(bytes < 20480, `${skillName}/scripts/${scriptName} exceeds 20KB (${bytes}B)`);
  assert.doesNotMatch(scriptCode, /from\s+["']\./, `${skillName}/scripts/${scriptName} must not have relative imports`);
  execFileSync(process.execPath, ["--check", scriptPath]);
  return { skillName, scriptName, bytes };
}

fs.rmSync(PACK_DIR, { recursive: true, force: true });
fs.mkdirSync(PACK_DIR, { recursive: true });

// 1. save-token-log-cleaner
const ansiSrc = stripImportsAndExports(readRel("src/core/compression/ansi.mjs"));
const rtkSrc = stripImportsAndExports(readRel("src/core/compression/rtk.mjs"))
  .replace(/const customRules = loadCustomFilters[\s\S]*?const preFiltered =[\s\S]*?customRules\);\r?\n/, "")
  .replace(/preFiltered/g, "text");
const logCleanerScript = `#!/usr/bin/env node
import fs from "node:fs";
${ansiSrc}
${rtkSrc}
const args = process.argv.slice(2);
const kindIdx = args.indexOf("--kind");
const kind = kindIdx >= 0 && args[kindIdx + 1] ? args[kindIdx + 1] : "auto";
const maxIdx = args.indexOf("--max");
const maxChars = maxIdx >= 0 && args[maxIdx + 1] ? Number(args[maxIdx + 1]) || 6000 : 6000;
const fileArg = args.find((a, i) => !a.startsWith("-") && i !== kindIdx + 1 && i !== maxIdx + 1);
const raw = fileArg ? fs.readFileSync(fileArg, "utf8") : fs.readFileSync(0, "utf8");
const out = compactOutput(raw, { kind, maxChars });
process.stdout.write(out.text + "\\n");
`;

// 2. save-token-data-packer
const structuredSrc = stripImportsAndExports(readRel("src/core/compression/structured.mjs"));
const toonSrc = stripImportsAndExports(readRel("src/core/compression/toon.mjs"));
const dataPackerScript = `#!/usr/bin/env node
import fs from "node:fs";
${structuredSrc}
${toonSrc}
const args = process.argv.slice(2);
const modeIdx = args.indexOf("--mode");
const mode = modeIdx >= 0 && args[modeIdx + 1] ? args[modeIdx + 1] : "auto";
const fileArg = args.find((a, i) => !a.startsWith("-") && i !== modeIdx + 1);
const raw = fileArg ? fs.readFileSync(fileArg, "utf8") : fs.readFileSync(0, "utf8");
if (mode === "toon") {
  process.stdout.write(encodeToon(JSON.parse(raw)) + "\\n");
} else {
  process.stdout.write(compactStructuredData(raw) + "\\n");
}
`;

// 3. save-token-code-nav
const outlineSrc = stripImportsAndExports(readRel("scripts/code-outline.mjs"));
const commentSrc = stripImportsAndExports(readRel("src/core/compression/comment-stripper.mjs"));
const codeNavScript = `#!/usr/bin/env node
import fs from "node:fs";
import { extname } from "node:path";
${outlineSrc}
${commentSrc}
const [cmd, filePath, symbolName] = process.argv.slice(2);
if (!cmd || !filePath) {
  console.error("Usage: code-nav.mjs <outline|symbol|strip> <filePath> [symbolName]");
  process.exit(2);
}
const text = fs.readFileSync(filePath, "utf8");
if (cmd === "outline") console.log(JSON.stringify(extractOutline(text, filePath), null, 2));
else if (cmd === "symbol") console.log(JSON.stringify(extractSymbolSlice(text, filePath, symbolName || ""), null, 2));
else if (cmd === "strip") process.stdout.write(stripSourceComments(text, filePath) + "\\n");
else { console.error("Unknown command:", cmd); process.exit(2); }
`;

// 4. save-token-context-audit
const contextAuditScript = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const targetDir = path.resolve(process.argv[2] || ".");
const IGNORES = new Set(["node_modules", ".git", "dist", "build", ".next", "__pycache__", ".venv"]);
const largeFiles = [];
let totalFiles = 0;
let totalBytes = 0;
function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORES.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full);
    else if (e.isFile()) {
      const st = fs.statSync(full);
      totalFiles++;
      totalBytes += st.size;
      if (st.size >= 20480) {
        const lines = fs.readFileSync(full, "utf8").split(/\\r?\\n/).length;
        largeFiles.push({ file: path.relative(targetDir, full).replace(/\\\\/g, "/"), kb: Number((st.size / 1024).toFixed(1)), lines });
      }
    }
  }
}
walk(targetDir);
largeFiles.sort((a, b) => b.kb - a.kb);
console.log(JSON.stringify({
  root: targetDir.replace(/\\\\/g, "/"),
  totalFiles,
  totalKB: Number((totalBytes / 1024).toFixed(1)),
  oversizedCount: largeFiles.length,
  oversizedTop15: largeFiles.slice(0, 15),
  recommendation: largeFiles.length ? "Inspect oversized files via outline/symbol slices instead of full reads." : "All source files are under 20KB."
}, null, 2));
`;

// 5. save-token-handoff-guard
const redactSrc = stripImportsAndExports(readRel("src/core/redact.mjs"));
const gitSnapSrc = stripImportsAndExports(readRel("src/core/git-snapshot.mjs"));
const handoffGuardScript = `#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
${redactSrc}
${gitSnapSrc}
const [cmd, ...rest] = process.argv.slice(2);
function takeFlagValue(args, name) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1]) return args[i + 1];
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return "";
}
function firstPositional(args, valuedFlags = []) {
  for (let i = 0; i < args.length; i++) {
    if (valuedFlags.includes(args[i])) { i++; continue; }
    if (!args[i].startsWith("-")) return args[i];
  }
  return "";
}
if (cmd === "redact") {
  const showStats = rest.includes("--stats");
  const fileArg = firstPositional(rest);
  const raw = fileArg ? readFileSync(fileArg, "utf8") : readFileSync(0, "utf8");
  const res = redactSecretsDetailed(raw);
  process.stdout.write(res.text);
  if (showStats) process.stderr.write(JSON.stringify({ redactions: res.redactions, types: res.types }) + "\\n");
} else if (cmd === "snapshot") {
  const cwdArg = firstPositional(rest) || process.cwd();
  const snapshot = captureGitSnapshot(cwdArg);
  const tag = formatGitSnapshotTag(snapshot);
  const stalenessNotice = buildStalenessNotice({ gitSnap: snapshot });
  console.log(JSON.stringify({ snapshot, tag, stalenessNotice }, null, 2));
} else if (cmd === "wrap") {
  const cwdArg = takeFlagValue(rest, "--cwd") || process.cwd();
  const fileArg = firstPositional(rest, ["--cwd"]);
  const raw = fileArg ? readFileSync(fileArg, "utf8") : readFileSync(0, "utf8");
  const gitSnap = captureGitSnapshot(cwdArg);
  const notice = buildStalenessNotice({ gitSnap });
  const clean = redactSecrets(raw).trimStart();
  process.stdout.write(notice + "\\n\\n" + clean + (clean.endsWith("\\n") ? "" : "\\n"));
} else {
  console.error("Usage: handoff-guard.mjs <redact|snapshot|wrap> [args]");
  process.exit(2);
}
`;

const SKILL_SUMMARIES = {
  "save-token-log-cleaner": "Collapses passing tests, repeated lines, git diff/status noise, and ANSI codes while keeping every error and stack trace.",
  "save-token-data-packer": "Shrinks large JSON arrays/objects with structural invariants, summarizes CSV/TSV tables, and encodes uniform arrays into TOON.",
  "save-token-code-nav": "Extracts JS/TS/Py/MD/JSON outlines, targeted symbol line ranges, and comment-stripped slices without full-file reads.",
  "save-token-context-audit": "Audits repositories for oversized files (> 20 KB) and generates a slice-reading plan.",
  "save-token-handoff-guard": "Redacts API keys/PEM/JWT/URL credentials from handoffs & logs and prepends verified Git branch/SHA staleness notices.",
};

const built = [
  writeSkill(
    "save-token-log-cleaner",
    `---
name: save-token-log-cleaner
description: "Compress noisy CLI, test, git diff/status, and build logs deterministically before reading them into context."
---
# Save Token — Log Cleaner
Run \`node scripts/compact-log.mjs [--kind auto|test|git|build|logs] [--max 6000] [file]\` (or pipe stdin) to collapse passing tests, repeated lines, and ANSI noise while preserving every error and stack trace.
`,
    "compact-log.mjs",
    logCleanerScript
  ),
  writeSkill(
    "save-token-data-packer",
    `---
name: save-token-data-packer
description: "Compress large JSON arrays/objects and CSV/TSV tables, or encode uniform arrays into TOON to cut data token burn."
---
# Save Token — Data Packer
Run \`node scripts/pack-data.mjs [--mode auto|toon] [file]\` (or pipe stdin) to shrink large JSON payloads with structural invariants or convert uniform arrays into compact TOON format.
`,
    "pack-data.mjs",
    dataPackerScript
  ),
  writeSkill(
    "save-token-code-nav",
    `---
name: save-token-code-nav
description: "Extract code outlines, targeted symbol line ranges, and comment-stripped slices without reading entire monolith files."
---
# Save Token — Code Navigator
Run \`node scripts/code-nav.mjs outline <file>\`, \`node scripts/code-nav.mjs symbol <file> <name>\`, or \`node scripts/code-nav.mjs strip <file>\` to read only the exact symbols you need.
`,
    "code-nav.mjs",
    codeNavScript
  ),
  writeSkill(
    "save-token-context-audit",
    `---
name: save-token-context-audit
description: "Audit a repository for oversized files (>20KB) that cause context bloat and generate a slice-reading plan."
---
# Save Token — Context Audit
Run \`node scripts/context-audit.mjs [dir]\` to find files over 20KB and plan targeted symbol/line-range reads.
`,
    "context-audit.mjs",
    contextAuditScript
  ),
  writeSkill(
    "save-token-handoff-guard",
    `---
name: save-token-handoff-guard
description: "Redact API keys, tokens, and URL passwords from handoffs/logs and prepend Git branch/SHA staleness notices."
---
# Save Token — Handoff Guard
Run \`node scripts/handoff-guard.mjs redact [file] [--stats]\`, \`node scripts/handoff-guard.mjs snapshot [cwd]\`, or \`node scripts/handoff-guard.mjs wrap [file] [--cwd dir]\` before saving or resuming a handoff.
`,
    "handoff-guard.mjs",
    handoffGuardScript
  ),
];

// Package ZIP
fs.rmSync(ZIP_PATH, { force: true });
if (process.platform === "win32") {
  execFileSync("powershell.exe", [
    "-NoProfile",
    "-Command",
    `Compress-Archive -Path '${PACK_DIR}\\*' -DestinationPath '${ZIP_PATH}' -Force`,
  ]);
} else {
  execFileSync("zip", ["-r", ZIP_PATH, "."], { cwd: PACK_DIR });
}

const zipBytes = fs.statSync(ZIP_PATH).size;
const readmeLines = [
  "# Save Token — AI Coding Context Toolkit (Agensi.io Listing Guide)",
  "",
  "- **Listing Price:** **$5 one-time** (Creator receives 70% = $3.50/sale, or 90% via affiliate link).",
  `- **Upload File:** \`save-token-agensi-pack.zip\` (\`${(zipBytes / 1024).toFixed(1)} KB\`, ${built.length} standalone English skills, zero dependencies, every script \`< 20 KB\` with zero relative imports).`,
  "- **Pre-publish Checklist on Agensi.io:**",
  "  1. Enable **Creator Mode** in Dashboard → Settings.",
  "  2. Configure **Payouts** (Zoneless USDC on Solana for Vietnam; 14-day hold, $3.50 minimum payout).",
  "  3. Upload `save-token-agensi-pack.zip` as a **Skill Pack** (English).",
  "",
  "## Included Skills",
  ...built.map((b, i) => `${i + 1}. **${b.skillName}** (\`scripts/${b.scriptName}\`, ${(b.bytes / 1024).toFixed(1)} KB) — ${SKILL_SUMMARIES[b.skillName]}`),
  "",
];
fs.writeFileSync(path.join(DIST_DIR, "README-AGENSI.md"), readmeLines.join("\n"), "utf8");
console.log("Agensi Skill Pack built:", ZIP_PATH, `(${(zipBytes / 1024).toFixed(1)} KB)`);
for (const b of built) console.log(` - ${b.skillName}/scripts/${b.scriptName}: ${b.bytes} B`);
