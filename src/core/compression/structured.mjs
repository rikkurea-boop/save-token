function computeArrayInvariants(items) {
  const keyCounts = new Map();
  const numStats = new Map();
  const enumStats = new Map();
  const nullCounts = {};

  for (const item of items) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    for (const [k, v] of Object.entries(item)) {
      keyCounts.set(k, (keyCounts.get(k) || 0) + 1);
      if (v === null || v === undefined) {
        nullCounts[k] = (nullCounts[k] || 0) + 1;
      } else if (typeof v === "number" && Number.isFinite(v)) {
        const cur = numStats.get(k) || { min: v, max: v };
        if (v < cur.min) cur.min = v;
        if (v > cur.max) cur.max = v;
        numStats.set(k, cur);
      } else if (typeof v === "string" || typeof v === "boolean") {
        let map = enumStats.get(k);
        if (!map) {
          map = new Map();
          enumStats.set(k, map);
        }
        if (map.size <= 8) {
          const sv = String(v).slice(0, 48);
          map.set(sv, (map.get(sv) || 0) + 1);
        }
      }
    }
  }

  const numericRanges = {};
  for (const [k, st] of numStats.entries()) numericRanges[k] = st;
  const smallEnums = {};
  for (const [k, map] of enumStats.entries()) {
    if (map.size >= 1 && map.size <= 6 && items.length >= 3) {
      smallEnums[k] = [...map.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([val, count]) => `${val}(${count})`);
    }
  }

  return {
    omitted: items.length,
    sampleKeys: [...keyCounts.keys()].slice(0, 12),
    ...(Object.keys(numericRanges).length ? { numericRanges } : {}),
    ...(Object.keys(smallEnums).length ? { smallEnums } : {}),
    ...(Object.keys(nullCounts).length ? { nullCounts } : {}),
  };
}

function shrinkJsonNodeInvariants(node, { headCount = 3, tailCount = 2, minArrayLen = 12, maxDepth = 3 } = {}, depth = 0) {
  if (Array.isArray(node)) {
    const alreadyElided = node.some((el) => el && typeof el === "object" && Object.hasOwn(el, "__elided__"));
    if (alreadyElided) return node;
    if (node.length < minArrayLen) {
      return depth < maxDepth
        ? node.map((el) => shrinkJsonNodeInvariants(el, { headCount, tailCount, minArrayLen, maxDepth }, depth + 1))
        : node;
    }
    const h = Math.min(headCount, node.length);
    const t = Math.min(tailCount, Math.max(0, node.length - h));
    const omitted = node.slice(h, node.length - t);
    const marker = {
      __elided__: omitted.length,
      __invariants__: {
        total: node.length,
        ...computeArrayInvariants(omitted),
      },
    };
    const recurse = (el) =>
      depth < maxDepth ? shrinkJsonNodeInvariants(el, { headCount, tailCount, minArrayLen, maxDepth }, depth + 1) : el;
    return [...node.slice(0, h).map(recurse), marker, ...node.slice(node.length - t).map(recurse)];
  }
  if (node && typeof node === "object" && depth < maxDepth) {
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      out[k] = shrinkJsonNodeInvariants(v, { headCount, tailCount, minArrayLen, maxDepth }, depth + 1);
    }
    return out;
  }
  return node;
}

function splitDelimitedRow(line, sep) {
  if (sep === "\t") return line.split("\t").map((s) => s.trim());
  const cells = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === sep && !inQuotes) {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function summarizeDelimitedTable(text, sep) {
  const lines = text.split(/\r?\n/).filter((ln) => ln.trim() !== "");
  if (lines.length < 15) return text;
  const headers = splitDelimitedRow(lines[0], sep);
  const colCount = headers.length;
  if (colCount < 2) return text;

  const dataRows = lines.slice(1);
  const colStats = headers.slice(0, 12).map((h) => ({ name: h, nums: [], vals: new Map() }));
  const flaggedLines = [];

  for (let rIdx = 0; rIdx < dataRows.length; rIdx += 1) {
    const row = splitDelimitedRow(dataRows[rIdx], sep);
    if (/\b(?:error|fail|failed|fatal|nan|exception)\b/i.test(dataRows[rIdx]) && flaggedLines.length < 5) {
      flaggedLines.push(`[L${rIdx + 2}] ${dataRows[rIdx].slice(0, 180)}`);
    }
    for (let c = 0; c < Math.min(colCount, 12); c += 1) {
      const val = row[c] ?? "";
      const st = colStats[c];
      if (val !== "" && !Number.isNaN(Number(val))) {
        st.nums.push(Number(val));
      } else if (val !== "" && st.vals.size <= 16) {
        st.vals.set(val.slice(0, 40), (st.vals.get(val.slice(0, 40)) || 0) + 1);
      }
    }
  }

  const statLines = colStats.map((st) => {
    if (st.nums.length > 0 && st.vals.size === 0) {
      let min = st.nums[0];
      let max = st.nums[0];
      for (const n of st.nums) {
        if (n < min) min = n;
        if (n > max) max = n;
      }
      return `- ${st.name}: num [${min}..${max}] (${st.nums.length})`;
    }
    const topVals = [...st.vals.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 4)
      .map(([v, cnt]) => `${v}(${cnt})`)
      .join(", ");
    return `- ${st.name}: ${st.vals.size > 16 ? "16+" : st.vals.size} uniq${topVals ? ` [${topVals}]` : ""}`;
  });

  const out = [
    `Tabular summary: ${dataRows.length} rows, ${colCount} columns (${headers.join(", ")})`,
    "Columns:",
    ...statLines,
    "Head (5):",
    ...dataRows.slice(0, 5),
    ...(flaggedLines.length ? ["Flagged lines:", ...flaggedLines] : []),
    "Tail (3):",
    ...dataRows.slice(-3),
  ];
  return out.join("\n").trim();
}

/**
 * Caveman-grade structural compressor for large JSON arrays and CSV/TSV datasets.
 * Always returns valid JSON for JSON inputs (idempotent) and schema+invariants summary for CSV/TSV.
 */
export function compactStructuredData(raw, opts = {}) {
  const kind = String(opts?.kind || "auto").toLowerCase();
  const isObjInput = raw !== null && typeof raw === "object";
  const rawText = isObjInput ? JSON.stringify(raw, null, 2) : String(raw ?? "");
  const trimmed = rawText.trim();

  if (kind === "json" || (kind === "auto" && (isObjInput || /^[\[{]/.test(trimmed)))) {
    try {
      const parsed = isObjInput ? raw : JSON.parse(trimmed);
      const shrunk = shrinkJsonNodeInvariants(parsed, opts);
      return JSON.stringify(shrunk, null, 2);
    } catch {
      if (kind === "json") return rawText;
    }
  }

  if (kind === "csv" || kind === "tsv" || kind === "auto") {
    const sample = trimmed.split(/\r?\n/).slice(0, 8);
    if (sample.length >= 6) {
      const tabCols = sample[0].split("\t").length;
      if (tabCols >= 2 && sample.every((ln) => ln.split("\t").length === tabCols)) {
        return summarizeDelimitedTable(trimmed, "\t");
      }
      const commaCols = splitDelimitedRow(sample[0], ",").length;
      if (commaCols >= 2 && sample.filter((ln) => splitDelimitedRow(ln, ",").length === commaCols).length >= 5) {
        return summarizeDelimitedTable(trimmed, ",");
      }
    }
  }

  return rawText;
}

/**
 * RTK-style string-aware source comment stripper (never corrupts `"""` Python strings or string literals).
 */
