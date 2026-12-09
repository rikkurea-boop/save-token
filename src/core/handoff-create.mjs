import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { inferBranch, inferTags, normalizeBranch, normalizeTags } from "../../scripts/context-meta.mjs";
import { DATA_DIR, DEFAULT_CHUNK_BYTES, HANDOFF_DIR, PROGRESS_DIR, runtime } from "./runtime-state.mjs";
import { db, recordMetricEvent } from "./db.mjs";
import { indexIntoStore } from "./db-search.mjs";
import { listMemory, saveMemory } from "./db-memory.mjs";
import { redactSecrets } from "./redact.mjs";
import { buildStalenessNotice, captureGitSnapshot, formatGitSnapshotTag } from "./git-snapshot.mjs";
import { resolveAntigravityConversation, extractTranscriptFacts, clipBlock, clipInline, inferWorkspaceRoot } from "./transcript-extractor.mjs";
import { capBytes, clampNumber, isSafePathWithin, parseTagsJson, toPosix, utf8Bytes } from "./utils.mjs";

export function stripSourceSigHeader(text) {
  return String(text || "").replace(/^<!--\s*source-sig:[^>]*-->\r?\n/, "");
}

export function writeBranchProgressFile(branch, meta = {}) {
  const cleanBranch = normalizeBranch(branch);
  const progressPath = toPosix(path.join(PROGRESS_DIR, `${cleanBranch}.md`));
  if (!isSafePathWithin(progressPath, PROGRESS_DIR)) return "";

  const tags = normalizeTags(meta.tags);
  const gitTag = formatGitSnapshotTag(meta.gitSnap || (meta.project && fsSync.existsSync(meta.project) ? captureGitSnapshot(meta.project) : null));
  const safeTitle = meta.title ? redactSecrets(meta.title) : "";
  const branchMem = listMemory({ branch: cleanBranch }).slice(0, 8);
  const branchSources = db
    .prepare("SELECT label, bytes_total AS bytes, tags_json FROM sources WHERE branch = ? ORDER BY id DESC LIMIT 10")
    .all(cleanBranch)
    .map((r) => ({ label: r.label, bytes: r.bytes, tags: parseTagsJson(r.tags_json) }));

  const lines = [
    `# Progress Branch: ${cleanBranch}`,
    `- Updated: ${new Date().toISOString()}`,
    ...(gitTag ? [`- Git: ${gitTag}`] : []),
    ...(meta.project ? [`- Project: ${meta.project}`] : []),
    ...(tags.length ? [`- Tags: ${tags.join(", ")}`] : []),
    ...(meta.handoffId ? [`- Latest Handoff: ${meta.handoffId} (${safeTitle})`] : []),
  ];

  if (meta.summaryMd) {
    lines.push("", "## Active Snapshot", clipBlock(redactSecrets(stripSourceSigHeader(meta.summaryMd)), 1300));
  }
  if (branchMem.length > 0) {
    lines.push("", "## Branch Memory (`kv_memory`)");
    for (const m of branchMem) {
      lines.push(`- \`${m.key}\`${m.tags?.length ? ` [${m.tags.join(",")}]` : ""} (${m.bytes}B)`);
    }
  }
  if (branchSources.length > 0) {
    lines.push("", "## Scoped Sources (`save_token_search`)");
    for (const s of branchSources) {
      lines.push(`- \`${s.label}\`${s.tags.length ? ` [${s.tags.join(",")}]` : ""} (${s.bytes}B)`);
    }
  }
  const sampleTagArg = tags.length ? `, tags: ${JSON.stringify(tags)}` : "";
  lines.push("", "## Quick Recall", `- \`save_token_search({ queries: ["<keyword>"], branch: "${cleanBranch}"${sampleTagArg} })\``);

  const md = redactSecrets(capBytes(lines.join("\n").trim(), 2600).text.trimEnd()) + "\n";
  fsSync.mkdirSync(PROGRESS_DIR, { recursive: true });
  fsSync.writeFileSync(progressPath, md, "utf8");
  return progressPath;
}

export async function executeHandoff(args = {}) {
  runtime.metrics.calls.handoff += 1;
  const rawTitle = typeof args.title === "string" ? args.title.trim() : "";
  const convArg = typeof args.conversationId === "string" ? args.conversationId.trim() : "";
  const explicitTranscript = typeof args.transcriptPath === "string" ? args.transcriptPath.trim() : "";
  const nextFocus = String(args.nextFocus || "").trim();
  const cleanItems = (items) => [...new Set(Array.isArray(items)
    ? items.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean) : [])];
  const suggestedSkills = cleanItems(args.suggestedSkills);
  const outOfScope = cleanItems(args.outOfScope);

  if (!rawTitle && !convArg && !explicitTranscript) {
    return { isError: true, text: "Invalid arguments: provide 'title', 'conversationId', or 'transcriptPath'." };
  }

  const isPureAuto =
    Boolean(convArg) &&
    !explicitTranscript &&
    !args.goal &&
    !nextFocus && !suggestedSkills.length && !outOfScope.length &&
    !(Array.isArray(args.decisions) && args.decisions.length > 0) &&
    !(Array.isArray(args.nextSteps) && args.nextSteps.length > 0) &&
    !(Array.isArray(args.openRisks) && args.openRisks.length > 0) &&
    !(Array.isArray(args.saveStateKeys) && args.saveStateKeys.length > 0);
  const maxChars = clampNumber(args.maxChars, 800, 8000, isPureAuto ? 3800 : 2400);
  const projectArg = typeof args.project === "string" ? args.project.trim() : "";
  const rawBranchArg = typeof args.branch === "string" ? args.branch.trim() : "";
  const hasExplicitBranch = rawBranchArg.length > 0 && rawBranchArg.toLowerCase() !== "auto";
  const tagsArg = normalizeTags(args.tags);

  let resolvedConv = null;
  let resolvedConvId = convArg;
  let transcriptFile = explicitTranscript;
  let convDir = "";

  if (!transcriptFile && convArg) {
    try {
      resolvedConv = resolveAntigravityConversation(convArg);
      resolvedConvId = resolvedConv.id;
      transcriptFile = resolvedConv.transcriptPath;
      convDir = resolvedConv.dirPath;
    } catch (err) {
      return { isError: true, text: err?.message || String(err) };
    }
  } else if (transcriptFile && /[\\/]\.system_generated[\\/]logs[\\/]/i.test(transcriptFile)) {
    convDir = path.dirname(path.dirname(path.dirname(transcriptFile)));
  }

  const sourceSig = resolvedConv
    ? `<!-- source-sig:${Math.trunc(resolvedConv.stat.mtimeMs)}:${resolvedConv.stat.size}:${maxChars} -->`
    : "";

  const scriptPath = toPosix(
    path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")), "../scripts/handoff-new-chat.mjs")
  );
  const nodeCmd = process.execPath.includes(" ") ? `"${process.execPath}"` : process.execPath;

  if (isPureAuto && args.force !== true && sourceSig && !hasExplicitBranch && tagsArg.length === 0) {
    const cachedRow = db
      .prepare("SELECT * FROM handoffs WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(resolvedConvId);
    if (cachedRow && fsSync.existsSync(cachedRow.file_path)) {
      try {
        const diskText = await fs.readFile(cachedRow.file_path, "utf8");
        const firstLine = diskText.split(/\r?\n/, 1)[0].trim();
        if (firstLine === sourceSig) {
          const cleanMd = redactSecrets(stripSourceSigHeader(diskText).trimEnd());
          const cachedBranch = normalizeBranch(cachedRow.branch);
          const cachedTags = parseTagsJson(cachedRow.tags_json);
          const progressPath = toPosix(path.join(PROGRESS_DIR, `${cachedBranch}.md`));
          const nextChatCommand = `${nodeCmd} "${scriptPath}" --handoff "${cachedRow.file_path}" --title "${cachedRow.title.replace(/"/g, '\\"')}"`;
          const out = JSON.stringify(
            {
              handoffId: cachedRow.id,
              conversationId: resolvedConvId,
              branch: cachedBranch,
              tags: cachedTags,
              filePath: cachedRow.file_path,
              progressPath: fsSync.existsSync(progressPath) ? progressPath : "",
              bytes: cachedRow.bytes,
              estTokens: Math.round(cachedRow.bytes / 4),
              savedMemoryKeys: [],
              reusedCache: true,
              summaryMd: cleanMd,
              nextFocus,
              suggestedSkills,
              outOfScope,
              nextChatCommand,
            },
            null,
            2
          );
          const retBytes = utf8Bytes(out);
          const srcBytes = resolvedConv?.stat?.size || retBytes;
          runtime.metrics.returnedBytes += retBytes;
          recordMetricEvent("handoff", Math.max(srcBytes, retBytes), retBytes, cachedRow.project || projectArg);
          return { isError: false, text: out };
        }
      } catch {
        // Fall through and rebuild handoff if cached file read fails.
      }
    }
  }

  const extracted = transcriptFile
    ? await extractTranscriptFacts(transcriptFile, convDir)
    : { loaded: false, userPrompts: [], assistantReplies: [], touchedFiles: [], artifacts: [], recentErrors: [], workspace: "", firstUserPrompt: "", lastPlan: "", lastCheckpoint: "", stepCount: 0, userTurnCount: 0 };

  const rawTitleComputed =
    rawTitle ||
    clipInline(extracted.firstUserPrompt || `Session ${resolvedConvId ? resolvedConvId.slice(0, 8) : "snapshot"}`, 72);
  const title = redactSecrets(rawTitleComputed);
  const project = projectArg || extracted.workspace || "";
  const gitCwd =
    project && fsSync.existsSync(project)
      ? project
      : extracted.workspace && fsSync.existsSync(extracted.workspace)
        ? extracted.workspace
        : "";
  const gitSnap = gitCwd ? captureGitSnapshot(gitCwd) : null;
  const gitTag = formatGitSnapshotTag(gitSnap);
  const createdIso = new Date().toISOString();

  const branchInfo = hasExplicitBranch
    ? { branch: normalizeBranch(rawBranchArg), inferred: false, source: "explicit" }
    : inferBranch({
        explicitBranch: args.branch,
        workspace: extracted.workspace,
        project,
        title,
        firstUserPrompt: extracted.firstUserPrompt,
        touchedFiles: extracted.touchedFiles,
      });
  const branchArg = branchInfo.branch;

  const tagInfo = inferTags({
    explicitTags: args.tags,
    touchedFiles: extracted.touchedFiles,
    title,
    firstUserPrompt: extracted.firstUserPrompt,
    recentErrors: extracted.recentErrors,
  });
  const finalTags = tagInfo.tags;

  const savedMemoryKeys = [];
  if (Array.isArray(args.saveStateKeys)) {
    for (const k of args.saveStateKeys) {
      const key = String(k);
      if (Object.prototype.hasOwnProperty.call(runtime.sessionState, key)) {
        saveMemory(key, runtime.sessionState[key], { project: projectArg, branch: branchArg, tags: finalTags });
        savedMemoryKeys.push(key);
      }
    }
  }

  const lines = [
    `# Handoff: ${title}`,
    `- Created: ${createdIso}${extracted.stepCount ? ` | Steps: ${extracted.stepCount} | UserTurns: ${extracted.userTurnCount}` : ""}`,
    `- Branch: ${branchArg}${finalTags.length ? ` | Tags: ${finalTags.join(", ")}` : ""}`,
    ...(gitTag ? [`- Git: ${gitTag}`] : []),
    ...(project ? [`- Project: ${project}`] : []),
    ...(resolvedConvId ? [`- Source Conversation: ${resolvedConvId}`] : []),
    buildStalenessNotice({ createdIso, gitSnap }),
    ...(args.goal ? ["", "## Goal", String(args.goal).trim()] : []),
  ];

  const addList = (heading, arr) => {
    if (Array.isArray(arr) && arr.length > 0) {
      lines.push("", `## ${heading}`);
      for (const item of arr) lines.push(`- ${String(item).trim()}`);
    }
  };

  addList("Key Decisions", args.decisions);
  addList("Next Steps", args.nextSteps);
  addList("Open Risks", args.openRisks);
  if (nextFocus) lines.push("", "## Next Session Focus", clipBlock(nextFocus, 360));
  addList("Out of Scope / Rejected", cleanItems([...outOfScope, ...(extracted.rejectedApproaches || [])]).slice(0, 6));
  addList("Suggested Skills", cleanItems([...suggestedSkills, ...(extracted.detectedSkills || [])]).slice(0, 6).map((skill) => `\`${skill}\``));

  if (savedMemoryKeys.length > 0) {
    lines.push("", "## Persisted Memory Keys (`tools.loadMemory`)");
    for (const k of savedMemoryKeys) lines.push(`- \`${k}\``);
  }
  if (extracted.userPrompts.length > 0) {
    const tailPrompts = extracted.firstUserPrompt
      ? extracted.userPrompts.filter((p) => p !== extracted.firstUserPrompt).slice(-5)
      : extracted.userPrompts.slice(-5);
    lines.push("", "## Recent User Requests");
    if (extracted.firstUserPrompt) lines.push(`- [Start] ${extracted.firstUserPrompt}`);
    for (const p of tailPrompts) lines.push(`- ${p}`);
  }
  if (extracted.assistantReplies.length > 0) {
    const latestReply = extracted.assistantReplies[extracted.assistantReplies.length - 1];
    const replyBudget = clampNumber(Math.floor(maxChars * 0.36), 450, 1400, 1100);
    lines.push("", "## Latest Conclusions & Status", clipBlock(latestReply, replyBudget));
  }
  if (extracted.lastCheckpoint || extracted.lastPlan) {
    const heading = extracted.lastCheckpoint ? "## Latest Checkpoint" : "## Latest Plan";
    const planPtr = extracted.artifactPointers?.find((a) => /(?:^|[-_])plan\.md$/i.test(a.name));
    const body = extracted.lastCheckpoint ? clipBlock(extracted.lastCheckpoint, 480)
      : planPtr ? `See \`${planPtr.path}\`: ${clipInline(extracted.lastPlan, 180)}`
      : clipBlock(extracted.lastPlan, 360);
    lines.push("", heading, body);
  }
  if (extracted.touchedFiles.length > 0) {
    lines.push("", "## Touched Files");
    for (const f of extracted.touchedFiles) lines.push(`- \`${f}\``);
  }
  if (extracted.artifactPointers?.length > 0) {
    lines.push("", "## Artifacts");
    for (const a of extracted.artifactPointers) lines.push(`- \`${a.name}\` (\`${a.path}\`)${a.gist ? ` — ${a.gist}` : ""}`);
  } else if (extracted.artifacts.length > 0) {
    lines.push("", "## Artifacts");
    for (const a of extracted.artifacts) lines.push(`- \`${a}\``);
  }
  if (extracted.recentErrors.length > 0) {
    lines.push("", "## Recent Errors");
    for (const e of extracted.recentErrors) lines.push(`- ${e}`);
  }

  let summaryMd = redactSecrets(lines.join("\n").trim());
  if (utf8Bytes(summaryMd) > maxChars) {
    summaryMd = capBytes(summaryMd, Math.max(400, maxChars - 32)).text.trimEnd() + "\n\n[handoff trimmed]";
  }

  const slug =
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "")
      .slice(0, 32) || "session";
  const handoffId = `${Date.now().toString(36)}-${slug}`;
  const filePath = toPosix(path.join(HANDOFF_DIR, `${handoffId}.md`));
  await fs.mkdir(HANDOFF_DIR, { recursive: true });
  await fs.writeFile(filePath, `${sourceSig ? `${sourceSig}\n` : ""}${summaryMd}\n`, "utf8");

  const bytes = utf8Bytes(summaryMd);
  const tagsJson = JSON.stringify(finalTags);
  db.prepare(
    `INSERT INTO handoffs(id, title, project, conversation_id, file_path, summary_md, bytes, created_at, branch, tags_json)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(handoffId, title, project, resolvedConvId, filePath, summaryMd, bytes, Date.now(), branchArg, tagsJson);

  indexIntoStore(`handoff:${handoffId}`, summaryMd, DEFAULT_CHUNK_BYTES, { branch: branchArg, tags: finalTags });
  const progressPath = writeBranchProgressFile(branchArg, {
    handoffId,
    title,
    project,
    gitSnap,
    tags: finalTags,
    summaryMd,
  });

  const nextChatCommand = `${nodeCmd} "${scriptPath}" --handoff "${filePath}" --title "${title.replace(/"/g, '\\"')}"`;

  const out = JSON.stringify(
    {
      handoffId,
      conversationId: resolvedConvId,
      branch: branchArg,
      branchInferred: branchInfo.inferred,
      branchSource: branchInfo.source,
      tags: finalTags,
      tagsInferred: tagInfo.inferred,
      filePath,
      progressPath,
      bytes,
      estTokens: Math.round(bytes / 4),
      savedMemoryKeys,
      reusedCache: false,
      summaryMd,
      nextFocus,
      suggestedSkills,
      outOfScope,
      nextChatCommand,
    },
    null,
    2
  );
  const retBytes = utf8Bytes(out);
  const srcBytes = resolvedConv?.stat?.size || retBytes;
  runtime.metrics.returnedBytes += retBytes;
  recordMetricEvent("handoff", Math.max(srcBytes, retBytes), retBytes, project);
  return { isError: false, text: out };
}

