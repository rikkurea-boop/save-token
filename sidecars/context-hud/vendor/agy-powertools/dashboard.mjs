export function modelIdentity(label='') {
  const raw=String(label||'').trim();
  const effort=raw.match(/\((low|medium|high|xhigh|extra\s+high|max|minimal|thinking)\)|[-_\s](low|medium|high|xhigh|extra\s+high|max|minimal)$/i);
  const depth=(effort?.[1]||effort?.[2]||'').toLowerCase().replace(/^extra\s+high$/,'xhigh');
  const orch=raw.match(/^orchestrator(?:\s*\(([^)]+)\)|\s+(.+))?$/i);
  if(orch){
    const tail=(orch[1]||orch[2]||'').replace(/\([^)]*\)/g,'').replace(/\s+(low|medium|high|xhigh|extra\s+high|max|minimal|thinking)$/i,'').trim().toLowerCase();
    if(/claude/i.test(tail)){
      const norm=tail.replace(/\s+/g,'-').replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/,'$1-$2');
      return {id:`orchestrator-${norm}`,effort:depth};
    }
    const g4=tail.match(/(?:gemini[\s-]*4[\s-]*)?(neon|carbon|argon|hydrogen)$/);
    const variant=g4?g4[1]:tail.replace(/\s+/g,'-');
    const id=!variant||variant==='carbon'?'gemini-pro-orchestrator':`gemini-pro-orchestrator-${variant}`;
    return {id,effort:depth};
  }
  let id=raw.toLowerCase().replace(/\([^)]*\)/g,'').trim().replace(/\s+/g,'-').replace(/-(low|medium|high|xhigh|extra-high|max|minimal)$/,'');
  id=id.replace(/(claude-(?:opus|sonnet|haiku)-\d+)\.(\d+)/,'$1-$2');
  return {id,effort:depth};
}
export function isBufferedTailFlush(outputTokens, streamingMs, durationMs) {
  return Boolean(
    durationMs > 0 &&
    streamingMs != null &&
    streamingMs < 1500 &&
    (streamingMs / durationMs) < 0.06 &&
    outputTokens >= 500
  );
}

export function resolveRequestSpeed({ outputTokens, ttftMs, streamingMs, durationMs } = {}) {
  const outTok = Number.isFinite(outputTokens) ? outputTokens : 0;
  const resolvedDurationMs = durationMs != null
    ? durationMs
    : (ttftMs != null && streamingMs != null ? ttftMs + streamingMs : null);
  const bufferedTail = isBufferedTailFlush(outTok, streamingMs, resolvedDurationMs);
  const isStreamed = Boolean(
    streamingMs != null &&
    streamingMs >= 500 &&
    outTok >= 20 &&
    !bufferedTail
  );
  const tpsDurationMs = isStreamed ? streamingMs : resolvedDurationMs;
  const tps = tpsDurationMs != null && tpsDurationMs > 0 ? Number((outTok * 1000 / tpsDurationMs).toFixed(1)) : null;
  const wholeTps = resolvedDurationMs != null && resolvedDurationMs > 0 ? Number((outTok * 1000 / resolvedDurationMs).toFixed(1)) : null;
  const tpsMode = tps == null ? null : (isStreamed ? 'stream' : 'whole');
  return { durationMs: resolvedDurationMs, tpsDurationMs, tps, wholeTps, tpsMode, isStreamed };
}

export function robustPeakTps(rows, { minStreamMs = 3000, minOutputTokens = 100, iqrFactor = 1.5, minSamplesForFence = 5 } = {}) {
  if (!Array.isArray(rows) || !rows.length) return null;
  const valid = [];
  for (const r of rows) {
    if (!r) continue;
    const outTok = Number(r.outputTokens);
    if (!(outTok > 0)) continue;
    const fullDur = Number.isFinite(r.durationMs) && r.durationMs > 0
      ? r.durationMs
      : (r.ttftMs != null && r.streamingMs != null && (r.ttftMs + r.streamingMs) > 0 ? r.ttftMs + r.streamingMs : null);
    const bufferedTail = (r.tpsMode === 'stream' || (r.tpsMode == null && r.tpsDurationMs != null && r.streamingMs != null && r.tpsDurationMs === r.streamingMs))
      && isBufferedTailFlush(outTok, r.streamingMs, fullDur);
    const tpsMode = bufferedTail ? 'whole' : r.tpsMode;
    const speedDur = bufferedTail ? fullDur : (r.tpsDurationMs > 0 ? r.tpsDurationMs : fullDur);
    if (!(speedDur > 0)) continue;
    const wholeTps = Number.isFinite(r.wholeTps) && r.wholeTps > 0
      ? r.wholeTps
      : (fullDur > 0 ? Number((outTok * 1000 / fullDur).toFixed(1)) : null);
    const tps = bufferedTail
      ? wholeTps
      : (Number.isFinite(r.tps) ? r.tps : outTok * 1000 / speedDur);
    if (!(tps > 0) || !Number.isFinite(tps)) continue;
    valid.push({ outputTokens: outTok, streamingMs: r.streamingMs, tpsMode, tps, wholeTps });
  }
  if (!valid.length) return null;
  const sustained = valid.filter(r =>
    r.streamingMs != null &&
    r.streamingMs >= minStreamMs &&
    r.outputTokens >= minOutputTokens &&
    r.tpsMode !== 'whole'
  );
  const pool = sustained.length ? sustained : valid;
  const maxOf = list => {
    let peak = -Infinity;
    for (const item of list) if (item.tps > peak) peak = item.tps;
    return Number.isFinite(peak) ? peak : null;
  };
  if (pool.length < minSamplesForFence) return maxOf(pool);
  const sorted = pool.map(r => r.tps).sort((a, b) => a - b);
  const quantile = p => {
    const pos = (sorted.length - 1) * p;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return lo === hi ? sorted[lo] : sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
  };
  const q1 = quantile(0.25);
  const q3 = quantile(0.75);
  const fence = Math.max(q3 + iqrFactor * (q3 - q1), q3 * 1.25);
  const accepted = pool.filter(r => r.tps <= fence || (r.wholeTps != null && r.wholeTps >= r.tps * 0.5));
  return accepted.length ? maxOf(accepted) : sorted.at(-1);
}
