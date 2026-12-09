import { existsSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function captureGitSnapshot(cwd, { timeoutMs = 1500 } = {}) {
  if (typeof cwd !== "string" || !cwd.trim() || !existsSync(cwd)) return null;
  try {
    if (!statSync(cwd).isDirectory()) return null;
    const git = (...args) => execFileSync("git", args, {
      cwd, timeout: timeoutMs, encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
    }).trim();
    if (git("rev-parse", "--is-inside-work-tree") !== "true") return null;
    const branch = git("rev-parse", "--abbrev-ref", "HEAD");
    const sha = git("rev-parse", "--short", "HEAD");
    if (!branch || branch === "HEAD" || !sha) return null;
    const dirtyCount = git("status", "--porcelain").split(/\r?\n/).filter(Boolean).length;
    return { branch, sha, dirty: dirtyCount > 0, dirtyCount };
  } catch {
    return null;
  }
}

export function formatGitSnapshotTag(snap) {
  if (!snap || !snap.sha) return "";
  return `\`${snap.branch}@${snap.sha}\` (${snap.dirty ? `dirty: ${snap.dirtyCount}` : "clean"})`;
}

export function buildStalenessNotice({ createdIso, gitSnap } = {}) {
  const iso = createdIso ? String(createdIso).trim() : new Date().toISOString();
  const state = gitSnap?.dirty ? `dirty:${gitSnap.dirtyCount}` : "clean";
  let metadata = (gitSnap?.sha ? `${iso}, ${gitSnap.branch}@${gitSnap.sha}, ${state}` : iso)
    .replace(/[\r\n\u2028\u2029]+/g, " ");
  const prefix = "> Historical snapshot (";
  const suffix = "): facts were true then; verify branch, commits, PRs, and files before acting.";
  // Bound metadata so long branch names cannot crowd out the verification reminder.
  const budget = 180 - prefix.length - suffix.length;
  if (metadata.length > budget) metadata = `${metadata.slice(0, budget - 1)}…`;
  return `${prefix}${metadata}${suffix}`;
}
