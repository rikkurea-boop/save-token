import { normalizeBranch, normalizeTags } from "../../scripts/context-meta.mjs";
import { DEFAULT_CHUNK_BYTES } from "./runtime-state.mjs";
import { db } from "./db.mjs";
import { redactSecrets } from "./redact.mjs";
import { capBytes, clampNumber, parseTagsJson, utf8Bytes } from "./utils.mjs";

export function chunkText(text, maxBytes = DEFAULT_CHUNK_BYTES) {
  const normalized = String(text).replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  if (!normalized) return [];
  const cap = Math.max(256, maxBytes);
  const lines = normalized.split("\n");

  const blocks = [];
  const stack = [];
  let title = "";
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, text: headingText });
      title = stack.map((h) => h.text).join(" > ");
      blocks.push({ title, text: line });
      i += 1;
      continue;
    }

    const fenceMatch = line.match(/^\s{0,3}(`{3,}|~{3,})/);
    if (fenceMatch) {
      const marker = fenceMatch[1].slice(0, 3);
      const fenceLines = [line];
      i += 1;
      while (i < lines.length) {
        fenceLines.push(lines[i]);
        if (lines[i].trimStart().startsWith(marker)) {
          i += 1;
          break;
        }
        i += 1;
      }
      blocks.push({ title, text: fenceLines.join("\n") });
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    const paraLines = [];
    while (
      i < lines.length &&
      lines[i].trim() !== "" &&
      !/^(#{1,6})\s+/.test(lines[i]) &&
      !/^\s{0,3}(`{3,}|~{3,})/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ title, text: paraLines.join("\n") });
  }

  const chunks = [];
  let curTitle = "";
  let curBuf = "";

  const pushChunk = (t, body) => {
    if (!body) return;
    if (utf8Bytes(body) <= cap) {
      chunks.push({ ord: chunks.length, title: t, text: body, bytes: utf8Bytes(body) });
      return;
    }
    let acc = "";
    for (const ln of body.split("\n")) {
      const candidate = acc ? `${acc}\n${ln}` : ln;
      if (utf8Bytes(candidate) <= cap) {
        acc = candidate;
      } else {
        if (acc) {
          chunks.push({ ord: chunks.length, title: t, text: acc, bytes: utf8Bytes(acc) });
          acc = "";
        }
        if (utf8Bytes(ln) <= cap) {
          acc = ln;
        } else {
          let rest = ln;
          while (utf8Bytes(rest) > cap) {
            const slice = capBytes(rest, cap).text;
            const stepLen = slice.length > 0 ? slice.length : 1;
            chunks.push({
              ord: chunks.length,
              title: t,
              text: rest.slice(0, stepLen),
              bytes: utf8Bytes(rest.slice(0, stepLen)),
            });
            rest = rest.slice(stepLen);
          }
          acc = rest;
        }
      }
    }
    if (acc) chunks.push({ ord: chunks.length, title: t, text: acc, bytes: utf8Bytes(acc) });
  };

  for (const b of blocks) {
    if (b.title !== curTitle && curBuf) {
      pushChunk(curTitle, curBuf);
      curBuf = "";
    }
    curTitle = b.title;
    const candidate = curBuf ? `${curBuf}\n\n${b.text}` : b.text;
    if (utf8Bytes(candidate) <= cap) {
      curBuf = candidate;
    } else {
      if (curBuf) pushChunk(curTitle, curBuf);
      if (utf8Bytes(b.text) <= cap) {
        curBuf = b.text;
      } else {
        pushChunk(curTitle, b.text);
        curBuf = "";
      }
    }
  }
  if (curBuf) pushChunk(curTitle, curBuf);
  return chunks;
}

export function indexIntoStore(label, text, maxChunkBytes = DEFAULT_CHUNK_BYTES, opts = {}) {
  const cleanLabel = String(label);
  const safeText = opts.redact === false ? String(text) : redactSecrets(String(text));
  const chunks = chunkText(safeText, maxChunkBytes);
  const bytesTotal = utf8Bytes(safeText);
  const branch = normalizeBranch(opts.branch);
  const tagsJson = JSON.stringify(normalizeTags(opts.tags));

  db.exec("BEGIN IMMEDIATE");
  try {
    const existing = db.prepare("SELECT id FROM sources WHERE label = ?").get(cleanLabel);
    if (existing) {
      db.prepare("DELETE FROM chunks WHERE source_id = ?").run(existing.id);
      db.prepare("DELETE FROM chunks_tri WHERE source_id = ?").run(existing.id);
      db.prepare("DELETE FROM sources WHERE id = ?").run(existing.id);
    }
    const row = db
      .prepare(
        "INSERT INTO sources(label, bytes_total, chunk_count, created_at, branch, tags_json) VALUES (?, ?, ?, ?, ?, ?) RETURNING id"
      )
      .get(cleanLabel, bytesTotal, chunks.length, Date.now(), branch, tagsJson);
    const sourceId = Number(row.id);

    const insChunk = db.prepare("INSERT INTO chunks(source_id, ord, title, body) VALUES (?, ?, ?, ?)");
    const insTri = db.prepare("INSERT INTO chunks_tri(source_id, ord, title, body) VALUES (?, ?, ?, ?)");
    for (const c of chunks) {
      insChunk.run(sourceId, c.ord, c.title, c.text);
      insTri.run(sourceId, c.ord, c.title, c.text);
    }
    db.exec("COMMIT");
    return { sourceId, label: cleanLabel, chunkCount: chunks.length, bytesTotal, branch };
  } catch (err) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw err;
  }
}

export function buildFtsMatches(query) {
  const raw = String(query ?? "").trim();
  if (!raw) return { porterAnd: null, porterOr: null, trigramAnd: null, trigramOr: null };

  const wordTokens = raw.match(/[\p{L}\p{N}_]+/gu) ?? [];
  const quotedWords = [...new Set(wordTokens)].map((t) => `"${t}"`);
  const porterAnd = quotedWords.length > 0 ? quotedWords.join(" AND ") : null;
  const porterOr = quotedWords.length > 1 ? quotedWords.join(" OR ") : null;

  const triParts = raw
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 3)
    .map((t) => `"${t.replace(/"/g, '""')}"`);
  const trigramAnd = triParts.length > 0 ? triParts.join(" AND ") : null;
  const trigramOr = triParts.length > 1 ? triParts.join(" OR ") : null;

  return { porterAnd, porterOr, trigramAnd, trigramOr };
}

export function queryStore(query, { source, branch, tags, limit = 5, sourceId } = {}) {
  const lim = clampNumber(limit, 1, 20, 5);
  const cleanBranch = typeof branch === "string" && branch.trim() ? normalizeBranch(branch) : null;
  const reqTags = normalizeTags(tags);
  const fetchLimit = reqTags.length > 0 ? Math.min(80, lim * 4) : lim;
  const { porterAnd, porterOr, trigramAnd, trigramOr } = buildFtsMatches(query);
  const seen = new Set();
  const hits = [];

  const addRows = (rows, tier) => {
    for (const r of rows) {
      const k = `${r.source_id}:${r.ord}`;
      if (seen.has(k)) continue;
      const rowTags = parseTagsJson(r.tags_json);
      if (reqTags.length > 0 && !reqTags.every((t) => rowTags.includes(t))) continue;
      seen.add(k);
      hits.push({
        sourceId: Number(r.source_id),
        source: r.label,
        branch: r.branch || "main",
        tags: rowTags,
        ord: Number(r.ord),
        title: r.title || "",
        body: r.body,
        score: Number(r.score ?? 0),
        tier,
      });
      if (hits.length >= lim) break;
    }
  };

  const runPorter = (expr) => {
    if (!expr) return [];
    try {
      return db
        .prepare(
          `SELECT c.source_id, c.ord, c.title, c.body, s.label, s.branch, s.tags_json,
                  -bm25(chunks, 0, 0, 1.0, 1.0) AS score
           FROM chunks c
           JOIN sources s ON s.id = c.source_id
           WHERE chunks MATCH ?
             AND (? IS NULL OR s.label = ?)
             AND (? IS NULL OR c.source_id = ?)
             AND (? IS NULL OR s.branch = ?)
           ORDER BY score DESC, c.source_id DESC, c.ord ASC
           LIMIT ?`
        )
        .all(expr, source ?? null, source ?? null, sourceId ?? null, sourceId ?? null, cleanBranch, cleanBranch, fetchLimit);
    } catch {
      return [];
    }
  };

  const runTrigram = (expr) => {
    if (!expr) return [];
    try {
      return db
        .prepare(
          `SELECT t.source_id, t.ord, t.title, t.body, s.label, s.branch, s.tags_json,
                  -bm25(chunks_tri, 0, 0, 1.0, 1.0) AS score
           FROM chunks_tri t
           JOIN sources s ON s.id = t.source_id
           WHERE chunks_tri MATCH ?
             AND (? IS NULL OR s.label = ?)
             AND (? IS NULL OR t.source_id = ?)
             AND (? IS NULL OR s.branch = ?)
           ORDER BY score DESC, t.source_id DESC, t.ord ASC
           LIMIT ?`
        )
        .all(expr, source ?? null, source ?? null, sourceId ?? null, sourceId ?? null, cleanBranch, cleanBranch, fetchLimit);
    } catch {
      return [];
    }
  };

  if (porterAnd) addRows(runPorter(porterAnd), "porter");
  if (hits.length < lim && trigramAnd) addRows(runTrigram(trigramAnd), "trigram");
  if (hits.length < lim && porterOr) addRows(runPorter(porterOr), "porter_or");
  if (hits.length < lim && trigramOr) addRows(runTrigram(trigramOr), "trigram_or");

  return hits;
}

export function selectChunksForBudget(sourceId, intent, budgetChars) {
  let picked = [];
  if (intent && intent.trim()) {
    const ranked = queryStore(intent, { sourceId, limit: 20 });
    let used = 0;
    for (const h of ranked) {
      const cost = h.body.length + (picked.length > 0 ? 2 : 0);
      if (used + cost <= budgetChars) {
        picked.push(h);
        used += cost;
      }
    }
    if (picked.length === 0 && ranked.length > 0) {
      const top = ranked[0];
      picked.push({ ...top, body: top.body.slice(0, Math.max(200, budgetChars)) });
    }
    picked.sort((a, b) => a.ord - b.ord);
  }

  if (picked.length === 0) {
    const rows = db
      .prepare("SELECT source_id, ord, title, body FROM chunks WHERE source_id = ? ORDER BY ord ASC")
      .all(sourceId);
    let used = 0;
    for (const r of rows) {
      const cost = r.body.length + (picked.length > 0 ? 2 : 0);
      if (used + cost <= budgetChars) {
        picked.push({ ord: Number(r.ord), title: r.title, body: r.body });
        used += cost;
      } else {
        break;
      }
    }
    if (picked.length === 0 && rows.length > 0) {
      picked.push({ ord: 0, title: rows[0].title, body: rows[0].body.slice(0, Math.max(200, budgetChars)) });
    }
  }

  return picked.map((p) => p.body).join("\n\n");
}

// ── Structural JSON Truncation ───────────────────────────────────────

