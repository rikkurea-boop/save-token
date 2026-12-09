import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkSkillsDir, validateSkillFrontmatter } from "../scripts/check-frontmatter.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cli = join(root, "scripts/check-frontmatter.mjs");
const wrap = (body) => `---\n${body}\n---\n# Body`;
const valid = 'name: demo\ndescription: "Toolkit: fast mode"';
const repo = await checkSkillsDir(join(root, "skills"));
assert.deepEqual(repo.errors, []);
assert.ok(repo.filesChecked >= 3);
assert.ok((await stat(cli)).size < 8000);

for (const [body, message] of [
  ["description: demo", /name/],
  ["name: demo", /description/],
  [`${valid}\nname: duplicate`, /duplicate/],
  ["name: demo\ndescription: Toolkit: fast mode", /colon/],
  ...["*", "[", "&", "!", "%", "@", "`", "{", "?"].map((c) => [`name: demo\ndescription: ${c}bad`, /quote/]),
  ...["invalid", '"true"', "'false'"].map((v) => [`${valid}\ndisable-model-invocation: ${v}`, /boolean literal/]),
  ...['"unfinished', "'unfinished", '"ok" trailing', "'ok' trailing"].map((v) => [`name: demo\ndescription: ${v}`, /quotes/]),
  ...["|", ">"].map((v) => [`name: demo\ndescription: ${v}`, /indented body/]),
  ["name: demo\ndescription: |\n  first\n second", /indentation/],
  ["name: demo\ndescription: ''", /non-empty/],
  ["name: true\ndescription: demo", /non-empty/],
  ["name: 123\ndescription: demo", /quote/],
]) {
  const result = validateSkillFrontmatter(wrap(body), "fixture");
  assert.equal(result.ok, false, body);
  assert.match(result.errors.join("\n"), message, body);
  assert.ok(result.errors.every((error) => error.startsWith("fixture:")));
}
for (const content of ["# No frontmatter", "\uFEFF" + wrap(valid), `---\n${valid}`, `---\n${valid}\n--- trailing`]) {
  assert.equal(validateSkillFrontmatter(content).ok, false, content);
}
for (const [body, description] of [
  [valid, "Toolkit: fast mode"],
  ["name: demo\ndescription: 'Toolkit: fast mode'", "Toolkit: fast mode"],
  ["name: demo\ndescription: 'It''s safe'", "It's safe"],
  [`name: demo\ndescription: ${JSON.stringify('Say "hello"')}`, 'Say "hello"'],
  ["name: demo\ndescription: >\n  Line 1: safe\n  Line 2", "Line 1: safe Line 2\n"],
  ["name: demo\ndescription: |\n  Line 1: safe\n  Line 2", "Line 1: safe\nLine 2\n"],
]) {
  const result = validateSkillFrontmatter(wrap(body));
  assert.deepEqual(result.errors, [], body);
  assert.equal(result.data.description, description);
}
for (const boolean of [true, false]) {
  const result = validateSkillFrontmatter(wrap(`${valid}\ndisable-model-invocation: ${boolean}`));
  assert.equal(result.ok, true);
  assert.equal(result.data["disable-model-invocation"], boolean);
}
assert.equal(validateSkillFrontmatter(wrap(valid).replaceAll("\n", "\r\n")).ok, true);

const temp = await mkdtemp(join(tmpdir(), "frontmatter-"));
try {
  assert.deepEqual(await checkSkillsDir(temp), { filesChecked: 0, errors: [] });
  await mkdir(join(temp, "nested"));
  await writeFile(join(temp, "nested", "SKILL.md"), wrap(valid));
  assert.deepEqual(await checkSkillsDir(temp), { filesChecked: 1, errors: [] });
  await writeFile(join(temp, "SKILL.md"), wrap("name: broken"));
  const failure = await checkSkillsDir(temp);
  assert.equal(failure.filesChecked, 2);
  assert.equal(failure.errors.length, 1);
  assert.match(failure.errors[0], /description/);
  const missing = await checkSkillsDir(join(temp, "missing"));
  assert.equal(missing.filesChecked, 0);
  assert.equal(missing.errors.length, 1);
} finally {
  await rm(temp, { recursive: true, force: true });
}
console.log("ALL FRONTMATTER TESTS PASSED");
