import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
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

function sourceFiles(dir = join(ROOT, "src")) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".js") ? [path] : [];
  });
}

const SOURCE = new Map(sourceFiles().map((path) => [path.slice(ROOT.length + 1), readFileSync(path, "utf8")]));

/**
 * The allowlist, with the reason written down — an entry without a reason is
 * permission, not a decision.
 *
 * src/config.js holds the file-layer primitives (renameSessionInFile,
 * removeSessionBlock, removeSessionFromFile): they ARE the write, they cannot
 * call back into auditedWrite (which reads and diffs the same file through
 * them), and every command-layer caller of them is checked by this test below.
 * A new primitive belongs there and needs a line here; a call to one of them
 * from anywhere else does not.
 */
const PRIMITIVES = new Set(["src/config.js"]);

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
  if (start < 0) return [0, 0];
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

test("every config write in src/ goes through auditedWrite", () => {
  const offenders = [];
  let seen = 0;
  for (const [file, source] of SOURCE) {
    if (PRIMITIVES.has(file)) continue;
    const spans = [bodySpan(source), ...auditedSpans(source)];
    const inside = (offset) => spans.some(([start, end]) => offset > start && offset < end);
    for (const needle of UNGUARDED) {
      let at = source.indexOf(needle);
      while (at !== -1) {
        seen += 1;
        if (!inside(at)) {
          const line = source.slice(0, at).split("\n").length;
          offenders.push(`${file}:${line}: ${needle.replace(/\($/, "")}`);
        }
        at = source.indexOf(needle, at + 1);
      }
    }
  }
  assert.ok(seen >= 3, `the scan found ${seen} write sites — the matcher is broken, not the code`);
  assert.deepEqual(offenders, [], `these writes skip auditedWrite (no audit, no rollback):\n${offenders.join("\n")}`);
});
