import { readdir, readFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export function validateSkillFrontmatter(content, label = "SKILL.md") {
  const errors = [];
  const data = {};
  const fail = (message) => errors.push(`${label}: ${message}`);
  const result = () => ({ ok: errors.length === 0, errors, data });
  if (!/^---\r?\n/.test(content)) {
    fail("must start with a --- frontmatter line");
    return result();
  }
  const lines = content.split(/\r?\n/);
  const end = lines.indexOf("---", 1);
  if (end < 0) {
    fail("unclosed frontmatter");
    return result();
  }
  const seen = new Set();
  // shortcut: flat scalar YAML only; use a YAML parser if nested metadata becomes required.
  for (let i = 1; i < end; i++) {
    if (!lines[i].trim() || lines[i].trimStart().startsWith("#")) continue;
    const entry = /^([A-Za-z_][\w-]*):(?:[ \t]+(.*))?$/.exec(lines[i]);
    if (!entry) {
      fail(`line ${i + 1}: expected a top-level key: value entry`);
      continue;
    }
    const [, key, raw = ""] = entry;
    if (seen.has(key)) fail(`duplicate key: ${key}`);
    seen.add(key);
    let value = raw.trim();
    const booleanLiteral = /^(true|false)(?:\s+#.*)?$/.test(value);
    if (value === "|" || value === ">") {
      const body = [];
      let indent;
      while (i + 1 < end && (/^ /.test(lines[i + 1]) || !lines[i + 1].trim())) {
        const line = lines[++i];
        if (line.trim()) {
          const width = /^ */.exec(line)[0].length;
          indent ??= width;
          if (width < indent || line.slice(width).startsWith("\t")) {
            fail(`${key}: invalid block indentation`);
          }
        }
        body.push(line);
      }
      if (!body.some((line) => line.trim())) fail(`${key}: block scalar needs an indented body`);
      value = body.map((line) => line.slice(indent ?? 0)).join(value === ">" ? " " : "\n") + "\n";
    } else if (value.startsWith('"')) {
      // JSON-style escapes are the supported subset of YAML double-quoted escapes.
      const quoted = /^"(?:[^"\\]|\\.)*"(?=\s*(?:#.*)?$)/.exec(value);
      try {
        if (!quoted) throw new Error();
        value = JSON.parse(quoted[0]);
      } catch {
        fail(`${key}: unbalanced quotes or unsupported quoted escape`);
      }
    } else if (value.startsWith("'")) {
      const quoted = /^'((?:[^']|'')*)'\s*(?:#.*)?$/.exec(value);
      if (!quoted) fail(`${key}: unbalanced quotes`);
      else value = quoted[1].replaceAll("''", "'");
    } else {
      value = value.replace(/\s+#.*$/, "").trim();
      if (/:\s/.test(value) || /^[*&!%@`\[\{?\]|>]/.test(value) || /^-(?:\s|$)/.test(value)) {
        fail(`${key}: quote YAML indicators and values containing colon + space`);
      }
      if (/^(?:null|~|[-+]?\d+(?:\.\d+)?)$/i.test(value)) {
        fail(`${key}: expected a string or boolean, quote this scalar`);
      }
      if (booleanLiteral) value = value === "true";
    }
    if (key === "disable-model-invocation" && !booleanLiteral) {
      fail(`${key}: must be the boolean literal true or false`);
    }
    Object.defineProperty(data, key, { value, enumerable: true, configurable: true });
  }
  for (const key of ["name", "description"]) {
    if (typeof data[key] !== "string" || !data[key].trim()) fail(`${key}: required non-empty string`);
  }
  return result();
}

export async function checkSkillsDir(skillsRoot) {
  let filesChecked = 0;
  const errors = [];
  async function walk(dir) {
    try {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) await walk(path);
        else if (entry.isFile() && entry.name === "SKILL.md") {
          filesChecked++;
          try {
            errors.push(...validateSkillFrontmatter(await readFile(path, "utf8"), path).errors);
          } catch (error) {
            errors.push(`${path}: ${error.message}`);
          }
        }
      }
    } catch (error) {
      errors.push(`${dir}: ${error.message}`);
    }
  }
  await walk(skillsRoot);
  return { filesChecked, errors };
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url))) {
  const root = process.argv[2] ?? resolve(dirname(fileURLToPath(import.meta.url)), "../skills");
  const { filesChecked, errors } = await checkSkillsDir(root);
  if (!filesChecked) errors.push(`${root}: no SKILL.md files found`);
  if (errors.length) {
    console.error(errors.join("\n"));
    process.exitCode = 1;
  } else {
    console.log(`All SKILL.md frontmatter checks passed (${filesChecked} files).`);
  }
}
