import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { COMMANDS } from "../src/help.js";

const ROOT = new URL("..", import.meta.url).pathname;
// Words that follow "pp " in prose without being commands ("pp can", "pp reads").
const PROSE = new Set(
  "a adds can cannot could does has installed keeps knows opens reads remembers saw swallows tick to uses watches will write writes wrote drives chmod cli pif script crontab".split(" "),
);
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
    if (known.has(verb) || PROSE.has(verb) || NOT_A_VERB.has(verb)) continue;
    into.push(`${label}: pp ${verb}`);
  }
  return into;
}

// What a user can be told to run is always inside a string: a hint, a usage
// line, a start-screen row, a table cell. Comments are not scanned (they talk
// about verbs in prose), literals are — that range holds every stale verb this
// guard has found so far, including four rows of the first screen and a whole
// deleted command's advice strings.
const LITERAL = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`/g;

function stringText(source) {
  return [...source.matchAll(LITERAL)].map((match) => match[0]).join("\n");
}

/** Every .js under src/ and bin/, because the sentences a user reads are written there. */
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
  for (const file of [...sourceFiles(), ...sourceFiles(join(ROOT, "bin"))]) {
    const label = file.slice(ROOT.length);
    offendersIn(stringText(readFileSync(file, "utf8")), known, label, offenders);
  }
  assert.deepEqual([...new Set(offenders)], []);
});

test("the guard itself catches a hint to a command that does not exist", () => {
  const known = verbs();
  const src = [
    'ui.error(`no role set — pp role <name> <label>`);', // exists since #4
    'ui.error(`no roles yet — pp rol <name> <label>`);', // typo: must be caught
    '["pp why <name>", "why is this one like this"],', // start-screen row: must be caught
    'ui.info("see pp status --wide");',
    '// pp plan was deleted in 79af54f', // a comment, not something a user can run
    'const file = `docs/${name}.md`;', // string literal, not a hint
  ].join("\n");
  assert.deepEqual(offendersIn(stringText(src), known, "fake.js"), ["fake.js: pp rol", "fake.js: pp why"]);
});

test("every help page names only commands that exist", () => {
  const known = verbs();
  for (const command of COMMANDS) {
    for (const target of command.see ?? []) assert.ok(known.has(target), `${command.name}: see "${target}" is not a command`);
  }
});
