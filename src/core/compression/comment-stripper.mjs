import { extname } from "node:path";

export function stripSourceComments(code, filePath = "") {
  const text = String(code ?? "").replace(/\r\n/g, "\n");
  const ext = extname(String(filePath || "")).toLowerCase();
  const isPython = ext === ".py" || ext === ".pyw";

  let out = "";
  let i = 0;
  const n = text.length;

  if (isPython) {
    let quote = "";
    let triple = false;
    while (i < n) {
      const ch = text[i];
      if (quote) {
        if (triple) {
          if (text.slice(i, i + 3) === quote.repeat(3)) {
            out += text.slice(i, i + 3);
            i += 3;
            quote = "";
            triple = false;
            continue;
          }
          out += ch;
          i += 1;
          continue;
        }
        if (ch === "\\" && i + 1 < n) {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
        out += ch;
        i += 1;
        continue;
      }

      if ((ch === '"' || ch === "'") && text.slice(i, i + 3) === ch.repeat(3)) {
        quote = ch;
        triple = true;
        out += text.slice(i, i + 3);
        i += 3;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        triple = false;
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "#") {
        while (i < n && text[i] !== "\n") i += 1;
        out = out.replace(/[ \t]+$/, "");
        continue;
      }
      out += ch;
      i += 1;
    }
  } else {
    let quote = "";
    let inBlock = false;
    while (i < n) {
      const ch = text[i];
      const next = text[i + 1] || "";
      if (inBlock) {
        if (ch === "*" && next === "/") {
          inBlock = false;
          i += 2;
          continue;
        }
        if (ch === "\n") out += "\n";
        i += 1;
        continue;
      }
      if (quote) {
        if (ch === "\\" && i + 1 < n) {
          out += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (ch === quote) quote = "";
        out += ch;
        i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        inBlock = true;
        i += 2;
        continue;
      }
      if (ch === "/" && next === "/") {
        while (i < n && text[i] !== "\n") i += 1;
        out = out.replace(/[ \t]+$/, "");
        continue;
      }
      if (ch === '"' || ch === "'" || ch === "`") {
        quote = ch;
        out += ch;
        i += 1;
        continue;
      }
      out += ch;
      i += 1;
    }
  }

  return out.replace(/\n{3,}/g, "\n\n").trim();
}

