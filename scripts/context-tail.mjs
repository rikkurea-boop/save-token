import { closeSync, openSync, readSync, statSync, readFileSync } from "node:fs";

const TAIL_BYTES = 65536;

export function readTailRecords(filePath, maxBytes = TAIL_BYTES) {
  const st = statSync(filePath);
  const size = st.size;
  if (!size) return [];

  let text = "";
  if (size <= maxBytes) {
    text = readFileSync(filePath, "utf8");
  } else {
    const fd = openSync(filePath, "r");
    try {
      const start = size - maxBytes;
      const buf = Buffer.allocUnsafe(maxBytes);
      const bytesRead = readSync(fd, buf, 0, maxBytes, start);
      text = buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.indexOf("\n");
      text = nl >= 0 ? text.slice(nl + 1) : "";
    } finally {
      closeSync(fd);
    }
  }

  const records = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj && typeof obj === "object") records.push(obj);
    } catch {
      // Skip partial/malformed trailing lines safely.
    }
  }
  return records;
}

export function inspectTranscriptTail(records) {
  let lastPlannerPos = -1;
  let lastStepIdx = 0;
  let ctxTokens = 0;

  for (let i = records.length - 1; i >= 0; i -= 1) {
    const r = records[i];
    if (r.type !== "PLANNER_RESPONSE") continue;
    const inTok = Number(r.input_tokens || 0);
    const cacheTok = Number(r.cache_read_tokens || 0);
    if (inTok + cacheTok <= 0) continue;
    lastPlannerPos = i;
    lastStepIdx = Number.isFinite(Number(r.step_index)) ? Number(r.step_index) : i;
    ctxTokens = inTok + cacheTok;
    break;
  }

  if (lastPlannerPos < 0) return null;

  const hasTrailingCheckpoint = records
    .slice(lastPlannerPos + 1)
    .some((r) => r.type === "CHECKPOINT");

  return { lastStepIdx, ctxTokens, hasTrailingCheckpoint };
}

