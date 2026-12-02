import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * A `#` in a table is an address: `pp attach 3` has to mean the row that said
 * 3. The two lists that can drift apart are the one a command resolves against
 * (`sessionList` / the node list) and the one a flag filters or reorders for
 * display — filtering or sorting may move rows, never renumber them.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, "bin", "pp.js");

function sandbox(text) {
  const dir = mkdtempSync(join(tmpdir(), "pp-numbers-"));
  const configPath = join(dir, "plus.yml");
  writeFileSync(configPath, text);
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  const run = (...args) =>
    spawnSync(process.execPath, [BIN, "-c", configPath, "--socket", `pp-numbers-${process.pid}`, ...args], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, XDG_STATE_HOME: state, NO_COLOR: "1" },
    });
  return { dir, configPath, run };
}

/** `#` → name, straight off the printed table. */
function numbers(stdout) {
  const map = new Map();
  for (const line of stdout.split("\n")) {
    const match = /^(\d+|—)\s{2}(\S+)/.exec(line);
    if (match) map.set(match[2], match[1]);
  }
  return map;
}

test("--sort moves the rows, it does not renumber them", () => {
  const { run } = sandbox(
    [
      "version: 1",
      "defaults:",
      "  restart: no",
      "sessions:",
      "  - name: alpha",
      "    cwd: /tmp",
      "    agent: pi",
      "    role: zeta",
      "  - name: bravo",
      "    cwd: /tmp",
      "    agent: pi",
      "    role: alpha",
      "  - name: charlie",
      "    cwd: /tmp",
      "    agent: pi",
      "    role: zeta",
      "",
    ].join("\n"),
  );
  assert.deepEqual(numbers(run("status").stdout), new Map([["alpha", "1"], ["bravo", "2"], ["charlie", "3"]]));
  const sorted = numbers(run("status", "--sort", "role").stdout);
  assert.deepEqual(sorted, new Map([["alpha", "1"], ["bravo", "2"], ["charlie", "3"]]), "role order moved the rows, numbers stayed");
  // and the number a person would type reaches the row that printed it
  const attach = run("attach", "2", "--dry-run").stdout;
  assert.match(attach, /bravo/);
});

test("a filtered node list keeps the numbers `pp node <#>` answers to", () => {
  const { run } = sandbox(
    [
      "version: 1",
      "defaults:",
      "  restart: no",
      "nodes:",
      "  - name: a",
      "    host: a.example",
      "    group: x",
      "  - name: b",
      "    host: b.example",
      "    group: y",
      "  - name: c",
      "    host: c.example",
      "    group: y",
      "sessions:",
      "  - name: alpha",
      "    cwd: /tmp",
      "    agent: pi",
      "",
    ].join("\n"),
  );
  assert.deepEqual(numbers(run("node", "ls", "--group", "y").stdout), new Map([["b", "2"], ["c", "3"]]));
});
