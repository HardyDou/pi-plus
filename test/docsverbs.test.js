import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../src/help.js";

const ROOT = new URL("..", import.meta.url).pathname;
// Words that follow "pp " in prose without being commands ("pp can", "pp reads").
const PROSE = new Set(
  "can cannot could does will installed opens reads remembers saw swallows uses watches drives chmod cli pif a to knows script crontab".split(" "),
);
// Real commands that `pp help` does not list: `pp validate` is dispatched at
// src/commands.js:8348 but has no help page, so it cannot be found in COMMANDS.
const UNDOCUMENTED = new Set(["validate"]);
// `pp` written right before a filename or a package name, not a verb.
const NOT_A_VERB = new Set(["js", "yml", "yaml", "md", "sh", "bash", "zsh", "json", "log", "txt"]);

function verbs() {
  const known = new Set();
  for (const command of COMMANDS) {
    known.add(command.name);
    for (const alias of command.aliases ?? []) known.add(alias);
  }
  return known;
}

/**
 * Every `pp <word>` in one text that no command answers to. Exported by being a
 * plain function so the self-check below can run it over a fake source: a guard
 * that can only find real bugs is a guard that silently stops working when the
 * regex or the file list breaks.
 */
function offendersIn(text, known, label, into = []) {
  for (const match of text.matchAll(/\bpp ([a-z][a-z0-9-]*)\b/g)) {
    const verb = match[1];
    if (known.has(verb) || PROSE.has(verb) || NOT_A_VERB.has(verb) || UNDOCUMENTED.has(verb)) continue;
    into.push(`${label}: pp ${verb}`);
  }
  return into;
}

// The sentences a user reads: the arguments of the calls that print them. A
// whole-file scan drowns in prose ("pp keeps", "pp needs"), which is why the
// range stops at the calls the user actually sees (issue #6 allows this).
const HINT_CALL = /\b(?:ui\.(?:error|warn|info|notify)|problems\.push)\s*\(/g;

function hintText(source) {
  const parts = [];
  for (const match of source.matchAll(HINT_CALL)) {
    let i = match.index + match[0].length;
    let depth = 1;
    let quote = null;
    const start = i;
    while (i < source.length && depth > 0) {
      const ch = source[i];
      if (quote) {
        if (ch === "\\") i += 1;
        else if (ch === quote) quote = null;
        // `${…}` inside a template literal is still code, but the words around
        // it are what a reader sees and they are scanned either way
      } else if (ch === '"' || ch === "'" || ch === "`") quote = ch;
      else if (ch === "(") depth += 1;
      else if (ch === ")") depth -= 1;
      i += 1;
    }
    parts.push(source.slice(start, i));
  }
  return parts.join("\n");
}

/** Every .js under src/, because the sentences a user reads are written there. */
function sourceFiles(dir = join(ROOT, "src")) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".js") ? [path] : [];
  });
}

/**
 * Documentation that names a command nobody can run is worse than no
 * documentation: it sends people to a dead end (this is how `pp node exec` and
 * `pp node drain` survived a release after they were deleted).
 *
 * src/ is scanned too: `pp role <name> <label>` appeared in two error messages
 * for releases without a `pp role` command at all, and a docs-only scan stayed
 * green through all of them (issue #6). The next such hint lands in a string
 * literal, not in a .md file.
 */
test("every pp <verb> in the docs and in src strings is a command that exists", () => {
  const known = verbs();
  const docs = ["README.md", "src/help.js", ...["architecture", "autostart", "cli", "configuration", "cron", "development", "extension", "from-a-mac", "nodes", "todo", "troubleshooting"].map((name) => `docs/${name}.md`)];
  const offenders = [];
  for (const file of docs) offendersIn(readFileSync(join(ROOT, file), "utf8"), known, file, offenders);
  for (const file of sourceFiles()) {
    const label = file.slice(ROOT.length);
    offendersIn(hintText(readFileSync(file, "utf8")), known, label, offenders);
  }
  assert.deepEqual([...new Set(offenders)], []);
});

test("the guard itself catches a hint to a command that does not exist", () => {
  const known = verbs();
  const src = [
    'ui.error(`no role set — pp role <name> <label>`);', // exists since #4
    'ui.error(`no roles yet — pp rol <name> <label>`);', // typo: must be caught
    'ui.info("see pp status --wide");',
    'const file = `docs/${name}.md`;', // string literal, not a hint
  ].join("\n");
  assert.deepEqual(offendersIn(src, known, "fake.js"), ["fake.js: pp rol"]);
});

test("every help page names only commands that exist", () => {
  const known = verbs();
  for (const command of COMMANDS) {
    for (const target of command.see ?? []) assert.ok(known.has(target), `${command.name}: see "${target}" is not a command`);
  }
});
