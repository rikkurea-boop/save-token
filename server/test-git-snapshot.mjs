import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  captureGitSnapshot, formatGitSnapshotTag, buildStalenessNotice,
} from "../src/core/git-snapshot.mjs";

const root = mkdtempSync(join(tmpdir(), "save-token-git-snapshot-"));
try {
  for (const cwd of [join(root, "missing"), "", "   ", null, undefined, 42, root]) {
    assert.equal(captureGitSnapshot(cwd), null);
  }
  const repo = join(root, "repo");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", timeout: 10000,
    stdio: ["ignore", "pipe", "ignore"], windowsHide: true,
  }).trim();
  git("init", "--initial-branch=main");
  git("config", "user.name", "Snapshot Test");
  git("config", "user.email", "snapshot@example.invalid");
  assert.equal(captureGitSnapshot(repo), null, "unborn HEAD");
  const readme = join(repo, "README.md");
  writeFileSync(readme, "Snapshot test\n");
  assert.equal(captureGitSnapshot(readme), null, "file is not a directory");
  git("add", "README.md");
  git("-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", "commit", "-m", "Test fixture");
  const clean = captureGitSnapshot(repo);
  assert.ok(clean);
  assert.match(clean.sha, /^[0-9a-f]{7,}$/);
  assert.deepEqual(clean, {
    branch: "main", sha: git("rev-parse", "--short", "HEAD"), dirty: false, dirtyCount: 0,
  });
  writeFileSync(readme, "Modified snapshot test\n");
  writeFileSync(join(repo, "untracked.txt"), "Untracked\n");
  const dirty = captureGitSnapshot(repo);
  assert.equal(dirty.dirty, true);
  assert.ok(dirty.dirtyCount >= 1);
  assert.equal(formatGitSnapshotTag(clean), `\`main@${clean.sha}\` (clean)`);
  assert.equal(formatGitSnapshotTag(dirty), `\`main@${dirty.sha}\` (dirty: ${dirty.dirtyCount})`);
  assert.equal(formatGitSnapshotTag(null), "");
  assert.equal(formatGitSnapshotTag({}), "");

  const createdIso = "2026-12-09T00:00:00.000Z";
  const reminder = "facts were true then; verify branch, commits, PRs, and files before acting.";
  const compact = (notice) => {
    assert.ok(notice.startsWith("> Historical snapshot ("));
    assert.ok(notice.length <= 180);
    assert.doesNotMatch(notice, /[\r\n\u2028\u2029]/);
    assert.ok(notice.endsWith(reminder));
  };
  for (const gitSnap of [undefined, {}, clean, dirty]) {
    const notice = buildStalenessNotice({ createdIso: ` ${createdIso} `, gitSnap });
    compact(notice);
    assert.ok(notice.includes(createdIso));
    const metadata = gitSnap?.sha
      ? `${createdIso}, ${gitSnap.branch}@${gitSnap.sha}, ${gitSnap.dirty ? `dirty:${gitSnap.dirtyCount}` : "clean"}`
      : createdIso;
    assert.equal(notice, `> Historical snapshot (${metadata}): ${reminder}`);
  }
  const defaultNotice = buildStalenessNotice();
  compact(defaultNotice);
  assert.match(defaultNotice, /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/);
  compact(buildStalenessNotice({ createdIso, gitSnap: { ...clean, branch: "feature/".repeat(100) } }));
  compact(buildStalenessNotice({ createdIso: "timestamp\n".repeat(100) }));
  git("checkout", "--detach", "HEAD");
  assert.equal(captureGitSnapshot(repo), null, "detached HEAD");
  console.log("ALL GIT SNAPSHOT & STALENESS NOTICE TESTS PASSED");
} finally {
  rmSync(root, { recursive: true, force: true });
}
