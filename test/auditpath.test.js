import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * There is one place where a config write is audited, checked for readability
 * and rolled back when it loses a session: `auditedWrite`. A command that writes
 * the file on its own skips all three — `pp rename` did exactly that until
 * 2026-12-02. Nobody remembers that rule; this test does.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SOURCE = readFileSync(join(ROOT, "src", "commands.js"), "utf8");

/** The spans of every `auditedWrite( ... )` call, parentheses balanced. */
function auditedSpans(source) {
  const spans = [];
  const opener = /\bauditedWrite\(/g;
  let found;
  while ((found = opener.exec(source)) !== null) {
    let depth = 0;
    let index = found.index + "auditedWrite".length;
    for (; index < source.length; index += 1) {
      const char = source[index];
      if (char === "(") depth += 1;
      else if (char === ")") {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    spans.push([found.index, index]);
  }
  return spans;
}

/** The body of `function auditedWrite` itself — its own write is the audit. */
function bodySpan(source) {
  const start = source.indexOf("export function auditedWrite(");
  assert.ok(start > 0, "auditedWrite moved: update this test, do not delete it");
  // skip the destructured parameter list: the body starts after `) {`
  let depth = 0;
  let index = source.indexOf(") {", start);
  assert.ok(index > start, "auditedWrite's signature changed: update this test");
  index += 2;
  const open = index;
  for (; index < source.length; index += 1) {
    if (source[index] === "{") depth += 1;
    else if (source[index] === "}") {
      depth -= 1;
      if (depth === 0) break;
    }
  }
  return [open, index];
}

/** Writes that either replace the file or can drop a session. */
const UNGUARDED = [
  "writeFileSync(config.path",
  "writeFileSync(configPath",
  "renameSessionInFile(",
  "removeSessionFromFile(",
  "removeSessionBlock(",
];

test("every config write in the command layer goes through auditedWrite", () => {
  const spans = [bodySpan(SOURCE), ...auditedSpans(SOURCE)];
  const inside = (offset) => spans.some(([start, end]) => offset > start && offset < end);
  const offenders = [];
  let seen = 0;
  for (const needle of UNGUARDED) {
    let at = SOURCE.indexOf(needle);
    while (at !== -1) {
      seen += 1;
      if (!inside(at)) {
        const line = SOURCE.slice(0, at).split("\n").length;
        offenders.push(`src/commands.js:${line}: ${needle.replace(/\($/, "")}`);
      }
      at = SOURCE.indexOf(needle, at + 1);
    }
  }
  assert.ok(seen >= 3, `the scan found ${seen} write sites — the matcher is broken, not the code`);
  assert.deepEqual(offenders, [], `these writes skip auditedWrite (no audit, no rollback):\n${offenders.join("\n")}`);
});
