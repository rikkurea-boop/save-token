import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { ANTIGRAVITY_BRAIN_DIR } from "./runtime-state.mjs";
import { isSafePathWithin, toPosix } from "./utils.mjs";

const NOISE_PATH_RE = /\/(?:\.system_generated|browser_sandbox|tempmediaStorage)\/|\.metadata\.json$/i;

export function clipInline(text, maxLen) {
  const s = String(text || "").replace(/\s+/g, " ").trim();
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 1)).trimEnd()}…`;
}

export function clipBlock(text, maxLen) {
  const s = String(text || "").replace(/\r\n/g, "\n").trim();
  if (!s || s.length <= maxLen) return s;
  return `${s.slice(0, Math.max(0, maxLen - 14)).trimEnd()}\n…[trimmed]`;
}

export function stripWrapperTags(text) {
  return String(text || "")
    .replace(/<(voice_instructions|talker_agent_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(voice_instructions|talker_agent_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?(?=\r?\n#|$)/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function cleanCheckpointSummary(raw) {
  const cleaned = String(raw || "")
    .replace(/<(voice_instructions|talker_agent_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?<\/\1>/gi, " ")
    .replace(/<(voice_instructions|talker_agent_context|ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|SYSTEM_MESSAGE)>[\s\S]*?(?=\r?\n#|$)/gi, " ")
    .replace(/<\/?USER_REQUEST>/gi, " ")
    .replace(/^#\s*Resuming from a compaction\s*/i, "")
    .replace(/^You are continuing work on the task described above[\s\S]*?This summary was generated at[^\n]*\n?/i, "")
    .replace(/(?:^|\r?\n)#\s*User Requests[\s\S]*?(?=\r?\n##\s|$)/i, "")
    .trim();

  const picked = [];
  for (const heading of ["## 1. Task Overview", "## 6. Active Context", "## 8. Next Steps"]) {
    const idx = cleaned.indexOf(heading);
    if (idx < 0) continue;
    const after = cleaned.slice(idx);
    const nextSec = after.slice(heading.length).search(/\r?\n##\s/);
    const block = nextSec >= 0 ? after.slice(0, heading.length + nextSec) : after;
    picked.push(clipBlock(block.trim(), 220));
  }
  return picked.length > 0 ? clipBlock(picked.join("\n"), 500) : clipBlock(cleaned, 480);
}

export function extractVoiceUserUtterances(text) {
  const utterances = [];
  const blockRe = /<talker_agent_context>([\s\S]*?)<\/talker_agent_context>/gi;
  let match;
  while ((match = blockRe.exec(String(text))) !== null) {
    for (const rawLine of match[1].split(/\r?\n/)) {
      const m = rawLine.trim().match(/^\[[^\]]+\]\s*user:\s*"(.*)"\s*$/i);
      if (!m) continue;
      const cleaned = m[1].replace(/\\"/g, '"').replace(/\s+/g, " ").trim();
      if (cleaned) utterances.push(cleaned);
    }
  }
  return utterances;
}

export function findTranscriptInDir(convDir) {
  const full = path.join(convDir, ".system_generated", "logs", "transcript_full.jsonl");
  if (fsSync.existsSync(full)) return full;
  const compact = path.join(convDir, ".system_generated", "logs", "transcript.jsonl");
  if (fsSync.existsSync(compact)) return compact;
  return "";
}

export function resolveAntigravityConversation(targetArg) {
  const root = ANTIGRAVITY_BRAIN_DIR;
  if (!fsSync.existsSync(root)) {
    throw new Error(`Antigravity brain directory not found: ${toPosix(root)}`);
  }
  const currentId = String(process.env.ANTIGRAVITY_CONVERSATION_ID || "").toLowerCase();
  const entries = fsSync
    .readdirSync(root, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== "tempmediaStorage")
    .map((d) => {
      const dirPath = path.join(root, d.name);
      const transcriptPath = findTranscriptInDir(dirPath);
      if (!transcriptPath) return null;
      return { id: d.name, dirPath, transcriptPath, stat: fsSync.statSync(transcriptPath) };
    })
    .filter(Boolean);

  if (entries.length === 0) {
    throw new Error(`No conversation transcripts found under ${toPosix(root)}`);
  }

  const query = String(targetArg || "").trim();
  if (!query || query.toLowerCase() === "latest") {
    const filtered = entries
      .filter((e) => !currentId || e.id.toLowerCase() !== currentId)
      .sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    return filtered[0] || entries.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs)[0];
  }

  const lower = query.toLowerCase();
  const exact = entries.find((e) => e.id.toLowerCase() === lower);
  if (exact) return exact;

  if (lower.length < 6) {
    throw new Error(`Conversation ID prefix "${query}" is too short (need >= 6 chars, full UUID, or "latest").`);
  }
  const matches = entries.filter((e) => e.id.toLowerCase().startsWith(lower));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) {
    throw new Error(`Ambiguous conversation prefix "${query}": ${matches.map((m) => m.id).join(", ")}`);
  }
  throw new Error(`Conversation not found: "${query}"`);
}

export function inferWorkspaceRoot(filePaths) {
  const counts = new Map();
  for (const fp of filePaths) {
    if (/\/\.gemini\/antigravity\/brain\//i.test(fp)) continue;
    const m =
      fp.match(/^([A-Za-z]:\/(?:Users\/[^/]+\/\.gemini\/antigravity\/scratch\/[^/]+|[^/]+\/[^/]+))/i) ||
      fp.match(/^(\/(?:Users|home)\/[^/]+\/[^/]+\/[^/]+)/);
    if (!m) continue;
    counts.set(m[1], (counts.get(m[1]) || 0) + 1);
  }
  let best = "";
  let bestScore = 0;
  for (const [dir, n] of counts.entries()) {
    if (n > bestScore) {
      best = dir;
      bestScore = n;
    }
  }
  return best;
}

export function listConvArtifacts(convDir) {
  if (!convDir || !fsSync.existsSync(convDir)) return [];
  try {
    return fsSync
      .readdirSync(convDir, { withFileTypes: true })
      .filter((e) => e.isFile() && /\.md$/i.test(e.name) && !/\.metadata\.json$/i.test(e.name))
      .map((e) => e.name)
      .slice(0, 12);
  } catch {
    return [];
  }
}

export async function extractTranscriptFacts(transcriptFile, convDir = "") {
  const empty = {
    loaded: false,
    stepCount: 0,
    userTurnCount: 0,
    firstUserPrompt: "",
    userPrompts: [],
    assistantReplies: [],
    lastPlan: "",
    lastCheckpoint: "",
    touchedFiles: [],
    artifacts: [],
    detectedSkills: [],
    rejectedApproaches: [],
    artifactPointers: [],
    workspace: "",
    recentErrors: [],
  };
  if (!transcriptFile || !fsSync.existsSync(transcriptFile)) return empty;

  let firstUserPrompt = "";
  const userPrompts = [];
  const seenPrompts = new Set();
  const touchedFiles = new Map();
  const assistantReplies = [];
  const recentErrors = [];
  const detectedSkills = new Set();
  const rejectedApproaches = new Set();
  const detectDirectives = (text) => {
    // Only explicit commands/statements; questions and quoted examples are not decisions.
    let inCode = false;
    for (const raw of String(text).replace(/<\/?USER_REQUEST>/gi, "\n").split(/\r?\n/)) {
      const line = raw.trim().replace(/^[-*]\s+/, "");
      if (/^```|^~~~/.test(line)) { inCode = !inCode; continue; }
      if (inCode || line.includes("?")) continue;
      const skill = line.match(/^\/([a-z][a-z0-9]*(?:-[a-z0-9]+)+)(?=\s|$)/i);
      if (skill && detectedSkills.size < 6) detectedSkills.add(skill[1]);
      if (/^(?:out of scope\s*:\s*\S|(?:rejected|do not use|don't use|không dùng|bỏ qua phương án|đã loại|ngừng hỗ trợ)(?:\s*:\s*|\s+)\S)/i.test(line)
          && rejectedApproaches.size < 4) rejectedApproaches.add(clipInline(line, 140));
    }
  };
  let lastPlan = "";
  let lastCheckpoint = "";
  let stepCount = 0;
  let userTurnCount = 0;

  const pushPrompt = (txt) => {
    const val = clipInline(txt, 200);
    if (!val || seenPrompts.has(val)) return;
    seenPrompts.add(val);
    if (!firstUserPrompt) firstUserPrompt = val;
    userPrompts.push(val);
    if (userPrompts.length > 7) userPrompts.shift();
  };

  const touchFile = (rawPath) => {
    const p = toPosix(String(rawPath || "").trim());
    if (!p || NOISE_PATH_RE.test(p)) return;
    const prev = touchedFiles.get(p) || 0;
    touchedFiles.delete(p);
    touchedFiles.set(p, prev + 1);
  };

  const pushError = (txt) => {
    const val = clipInline(txt, 180);
    if (!val || recentErrors[recentErrors.length - 1] === val) return;
    recentErrors.push(val);
    if (recentErrors.length > 3) recentErrors.shift();
  };

  const rl = readline.createInterface({
    input: fsSync.createReadStream(transcriptFile, { encoding: "utf8" }),
    crlfDelay: Infinity,
  });

  for await (const ln of rl) {
    if (!ln.trim()) continue;
    let o;
    try {
      o = JSON.parse(ln);
    } catch {
      continue;
    }
    stepCount += 1;
    const type = String(o.type || "");
    const content = typeof o.content === "string" ? o.content : "";

    if (type === "USER_INPUT") {
      detectDirectives(content);
      userTurnCount += 1;
      const rawInput = content || JSON.stringify(o);
      for (const u of extractVoiceUserUtterances(rawInput)) pushPrompt(u);
      pushPrompt(stripWrapperTags(rawInput));
    } else if (type === "PLANNER_RESPONSE") {
      detectDirectives(content);
      if (content.trim().length > 20) {
        assistantReplies.push(content.trim());
        if (assistantReplies.length > 2) assistantReplies.shift();
      }
      if (Array.isArray(o.tool_calls)) {
        for (const tc of o.tool_calls) {
          const name = String(tc?.name || "");
          const tcArgs = tc?.args || tc?.arguments || {};
          if (/(?:^|_)(?:read|view)(?:_|$)/i.test(name)) {
            let readArgs = tcArgs;
            if (typeof readArgs === "string") {
              try { readArgs = JSON.parse(readArgs); } catch { readArgs = {}; }
            }
            for (const value of Object.values(readArgs || {})) {
              if (typeof value !== "string") continue;
              const skill = toPosix(value).match(/(?:^|\/)skills\/([a-z0-9][a-z0-9_-]*)\/SKILL\.md$/i);
              if (skill && !NOISE_PATH_RE.test(toPosix(value)) && detectedSkills.size < 6) detectedSkills.add(skill[1]);
            }
          }
          if (name === "edit_file" || name === "write_file") {
            touchFile(tcArgs.Path || tcArgs.path || "");
          } else if (name === "exit_plan_mode" && typeof tcArgs.plan === "string" && tcArgs.plan.trim()) {
            lastPlan = clipBlock(tcArgs.plan, 500);
          }
        }
      }
    } else if (type === "CHECKPOINT" && content.trim()) {
      lastCheckpoint = cleanCheckpointSummary(content);
    } else if (type === "ERROR_MESSAGE") {
      pushError(content || JSON.stringify(o));
    } else if (type === "GENERIC" && content) {
      if (/Created file|Made \d+ replacement|write_file|edit_file/i.test(content)) {
        const matches = content.match(/(?:[A-Za-z]:[\\/]|\/(?:Users|home|opt|etc|tmp|var)\/)[^\s"'`<>]+/g) || [];
        for (const m of matches) touchFile(m);
      }
      if (/Command exited with code [1-9]|Encountered error in/i.test(content)) {
        pushError(content);
      }
    }
  }

  const orderedFiles = [...touchedFiles.keys()].reverse().slice(0, 12);
  const artifacts = listConvArtifacts(convDir);
  const artifactPointers = await Promise.all(artifacts.map(async (name) => {
    const fullPath = path.resolve(convDir, name);
    let gist = "";
    try {
      const text = (await fs.readFile(fullPath, "utf8")).replace(/^\uFEFF/, "")
        .replace(/^---\s*\r?\n[\s\S]*?\r?\n(?:---|\.\.\.)\s*(?:\r?\n|$)/, "");
      const lines = text.split(/\r?\n/).map((line) => line.trim());
      gist = clipInline(lines.find((line) => /^#\s+\S/.test(line))
        || lines.find((line) => line && !/^(?:---|```|~~~|<!--)/.test(line)), 90);
    } catch {
      // Keep the pointer if an artifact disappears or cannot be read.
    }
    return { name, path: toPosix(fullPath), gist };
  }));
  return {
    loaded: true,
    stepCount,
    userTurnCount,
    firstUserPrompt,
    userPrompts,
    assistantReplies,
    lastPlan,
    lastCheckpoint,
    touchedFiles: orderedFiles,
    artifacts,
    detectedSkills: [...detectedSkills],
    rejectedApproaches: [...rejectedApproaches],
    artifactPointers,
    workspace: inferWorkspaceRoot([...touchedFiles.keys()]),
    recentErrors,
  };
}

// ── Handlers for the 6 MCP Tools ─────────────────────────────────────

