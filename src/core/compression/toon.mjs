function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isToonPrimitive(v) {
  return v === null || v === undefined || typeof v === "string" || typeof v === "number" || typeof v === "boolean";
}

function formatToonScalar(v) {
  if (v === null || v === undefined) return "null";
  if (typeof v === "number") return Number.isFinite(v) ? String(v) : "null";
  if (typeof v === "boolean") return String(v);
  const s = String(v);
  if (
    s === "" ||
    /^\s|\s$/.test(s) ||
    /[,:\n\r"\\#\[\]{}]/.test(s) ||
    s === "null" ||
    s === "true" ||
    s === "false" ||
    /^-?\d+(?:\.\d+)?$/.test(s)
  ) {
    return JSON.stringify(s);
  }
  return s;
}

function detectUniformObjectKeys(arr) {
  if (!Array.isArray(arr) || arr.length < 2 || !arr.every(isPlainObject)) return null;
  const keys = Object.keys(arr[0]);
  if (keys.length === 0) return null;
  for (const row of arr) {
    const rKeys = Object.keys(row);
    if (rKeys.length !== keys.length) return null;
    for (const k of keys) {
      if (!Object.prototype.hasOwnProperty.call(row, k) || !isToonPrimitive(row[k])) {
        return null;
      }
    }
  }
  return keys;
}

/**
 * Lossless TOON (Token-Oriented Object Notation) encoder for uniform JSON arrays and nested objects.
 * Zero external dependencies.
 */
export function encodeToon(value, opts = {}) {
  const maxRows = Math.max(1, Number(opts?.maxRows) || 200);
  const maxDepth = Math.max(2, Number(opts?.maxDepth) || 6);
  const indentSize = Math.max(1, Number(opts?.indent) || 2);

  let target = value;
  if (typeof value === "string" && opts?.parseJson !== false) {
    const t = value.trim();
    if (/^[\[{]/.test(t)) {
      try {
        target = JSON.parse(t);
      } catch {
        target = value;
      }
    }
  }

  function emitNode(node, keyPrefix, depth) {
    const pad = " ".repeat(depth * indentSize);
    const childPad = " ".repeat((depth + 1) * indentSize);

    if (isToonPrimitive(node)) {
      const scalar = formatToonScalar(node);
      return keyPrefix ? `${pad}${keyPrefix}: ${scalar}` : `${pad}${scalar}`;
    }

    if (depth >= maxDepth) {
      const fallback = JSON.stringify(node);
      return keyPrefix ? `${pad}${keyPrefix}: ${fallback}` : `${pad}${fallback}`;
    }

    if (Array.isArray(node)) {
      if (node.length === 0) {
        return keyPrefix ? `${pad}${keyPrefix}[0]:` : `${pad}[0]:`;
      }
      const uniformKeys = detectUniformObjectKeys(node);
      if (uniformKeys) {
        const header = `${pad}${keyPrefix || ""}[${node.length}]{${uniformKeys.join(",")}}:`;
        const lines = [header];
        for (const row of node.slice(0, maxRows)) {
          lines.push(`${childPad}${uniformKeys.map((k) => formatToonScalar(row[k])).join(",")}`);
        }
        if (node.length > maxRows) {
          lines.push(`${childPad}# ... (+${node.length - maxRows} more rows)`);
        }
        return lines.join("\n");
      }

      if (node.length <= 12 && node.every(isToonPrimitive)) {
        return `${pad}${keyPrefix || ""}[${node.length}]: ${node.map(formatToonScalar).join(",")}`;
      }

      const lines = [`${pad}${keyPrefix || ""}[${node.length}]:`];
      for (const item of node.slice(0, maxRows)) {
        if (isToonPrimitive(item)) {
          lines.push(`${childPad}- ${formatToonScalar(item)}`);
        } else if (isPlainObject(item)) {
          const entries = Object.entries(item);
          if (entries.length === 0) {
            lines.push(`${childPad}- {}`);
          } else {
            const [firstKey, firstVal] = entries[0];
            if (isToonPrimitive(firstVal)) {
              lines.push(`${childPad}- ${firstKey}: ${formatToonScalar(firstVal)}`);
            } else {
              lines.push(`${childPad}- ${firstKey}:`);
              lines.push(emitNode(firstVal, "", depth + 2));
            }
            for (const [k, v] of entries.slice(1)) {
              lines.push(emitNode(v, k, depth + 2));
            }
          }
        } else {
          lines.push(`${childPad}- ${JSON.stringify(item)}`);
        }
      }
      if (node.length > maxRows) {
        lines.push(`${childPad}# ... (+${node.length - maxRows} more items)`);
      }
      return lines.join("\n");
    }

    if (isPlainObject(node)) {
      const entries = Object.entries(node);
      if (entries.length === 0) {
        return keyPrefix ? `${pad}${keyPrefix}: {}` : `${pad}{}`;
      }
      const lines = [];
      const nextDepth = keyPrefix ? depth + 1 : depth;
      if (keyPrefix) lines.push(`${pad}${keyPrefix}:`);
      for (const [k, v] of entries) {
        lines.push(emitNode(v, k, nextDepth));
      }
      return lines.join("\n");
    }

    const s = String(node);
    return keyPrefix ? `${pad}${keyPrefix}: ${s}` : `${pad}${s}`;
  }

  return emitNode(target, "", 0);
}

/**
 * Compress noisy CLI / log / git / test output deterministically.
 * @param {string} raw
 * @param {string|{kind?:string, commandHint?:string, maxChars?:number, cwd?:string, customRules?:Array}} optsOrKind
 */
