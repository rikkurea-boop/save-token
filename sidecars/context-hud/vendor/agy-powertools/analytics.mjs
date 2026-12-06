import { resolveRequestSpeed } from './dashboard.mjs';

function buildTranscriptRequests(steps, conversationId) {
  if (!Array.isArray(steps) || !steps.length) return [];
  const reqs = [];
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (!s || (s.type !== 'PLANNER_RESPONSE' && s.type !== 'ERROR_MESSAGE')) continue;
    const inTok = Number(s.input_tokens || 0);
    const cacheTok = Number(s.cache_read_tokens || 0);
    const outTok = Number(s.output_tokens || 0);
    const thinkTok = Number(s.thinking_tokens || 0);
    const model = s.model || '';
    if (!model && !inTok && !cacheTok && !outTok && s.type !== 'ERROR_MESSAGE') continue;
    const ts = s.created_at ? Date.parse(s.created_at) : null;
    const totalIn = inTok + cacheTok;
    reqs.push({
      stepIndex: s.step_index ?? i,
      id: `transcript-${conversationId}-${s.step_index ?? i}`,
      conversationId,
      timestampMs: Number.isFinite(ts) ? ts : null,
      model,
      role: '',
      inputTokens: inTok,
      cacheReadTokens: cacheTok,
      outputTokens: outTok,
      cacheHitPercent: totalIn > 0 ? Number(((cacheTok / totalIn) * 100).toFixed(1)) : null,
      thinkingTokens: thinkTok,
      responseTokens: Math.max(0, outTok - thinkTok),
      ttftMs: null,
      streamingMs: null,
      durationMs: null,
      tpsDurationMs: null,
      tps: null,
      wholeTps: null,
      tpsMode: 'transcript',
      error: s.type === 'ERROR_MESSAGE' ? (s.content || 'error') : '',
      status: s.type === 'ERROR_MESSAGE' ? 'error' : outTok > 0 ? 'success' : 'recorded',
      retries: 0,
      retryErrors: [],
    });
  }
  return reqs;
}

export function requestEvents(database, conversationId, steps = null) {
  const generations = (database?.generations || []).filter(g => g.modelName || g.error || g.outputTokens);
  if (!generations.length && Array.isArray(steps) && steps.length) {
    return buildTranscriptRequests(steps, conversationId);
  }
  const knownExecutionEnum = generations.find(g => g.executionModelEnum)?.executionModelEnum || null;
  return generations.map(g => {
    const times = g.stepIndices.map(index => database.times.get(index)).filter(Boolean);
    const created = times.map(t => t.createdMs).filter(Number.isFinite);
    const timestampMs = created.length ? Math.min(...created) : null;
    const role = g.role || (knownExecutionEnum && g.modelEnum ? (g.modelEnum === knownExecutionEnum ? 'execution' : 'planner') : '');
    // Exclude TTFT for genuine streamed responses so slow prefill/queueing doesn't distort decode speed,
    // while keeping whole-request fallback for buffered providers and extreme short-tail buffered flushes.
    const { durationMs, tpsDurationMs, tps, wholeTps, tpsMode } = resolveRequestSpeed({
      outputTokens: g.outputTokens,
      ttftMs: g.ttftMs,
      streamingMs: g.streamingMs
    });
    const stepIndex = g.stepIndices.reduce((first, index) => Number.isInteger(index) && (first == null || index < first) ? index : first, null);
    return { stepIndex, id: g.requestId || `${g.executionId}:${g.index}:${timestampMs}:${g.modelName}`, conversationId, timestampMs,
      model: g.modelName, role, inputTokens: g.inputTokens, cacheReadTokens: g.cacheReadTokens, outputTokens: g.outputTokens,
      cacheHitPercent: g.inputTokens + g.cacheReadTokens > 0 ? Number((g.cacheReadTokens / (g.inputTokens + g.cacheReadTokens) * 100).toFixed(1)) : null,
      thinkingTokens: g.thinkingTokens, responseTokens: g.responseTokens, ttftMs: g.ttftMs, streamingMs: g.streamingMs,
      durationMs, tpsDurationMs, tps, wholeTps, tpsMode,
      error: g.error || '', status: g.error ? 'error' : g.outputTokens > 0 ? 'success' : 'recorded', retries: g.retries, retryErrors:g.retryErrors||[] };
  });
}
