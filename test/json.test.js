import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * The `--json` surfaces are contracts: somebody's script parses them.
 *
 * These tests pin the *keys and their types*, never the values — a new key is a
 * deliberate edit here (and a release note), a missing one is a red build
 * instead of a script that breaks at 3am in someone else's on-call.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, "bin", "pp.js");

const TYPES = {
  string: (v) => typeof v === "string",
  number: (v) => typeof v === "number",
  boolean: (v) => typeof v === "boolean",
  object: (v) => v !== null && typeof v === "object" && !Array.isArray(v),
  array: (v) => Array.isArray(v),
  "string|null": (v) => v === null || typeof v === "string",
  "number|null": (v) => v === null || typeof v === "number",
  "object|null": (v) => v === null || (typeof v === "object" && !Array.isArray(v)),
  any: () => true,
};

function sandbox() {
  const root = mkdtempSync(join(tmpdir(), "pp-json-"));
  const socket = `pp-json-${process.pid}`;
  const configPath = join(root, "plus.yml");
  writeFileSync(
    configPath,
    [
      "version: 1",
      "defaults:",
      '  restart: "no"',
      "sessions:",
      "  - name: ja",
      "    cwd: /tmp",
      "    agent: bash",
      "    role: pm",
      "  - name: jb",
      "    cwd: /tmp",
      "    agent: bash",
      "",
    ].join("\n"),
  );
  const env = { ...process.env, XDG_STATE_HOME: join(root, "state") };
  delete env.PP_AUDIT_FILE;
  delete env.TMUX;
  mkdirSync(env.XDG_STATE_HOME, { recursive: true });
  const pp = (args) => {
    const result = spawnSync(process.execPath, [BIN, "-c", configPath, "--socket", socket, ...args], { encoding: "utf8", env });
    return { status: result.status, text: result.stdout, stderr: result.stderr };
  };
  const json = (args) => {
    const result = pp([...args, "--json"]);
    assert.equal(result.status, 0, `${args.join(" ")} --json exited ${result.status}: ${result.stderr}`);
    return JSON.parse(result.text);
  };
  pp(["up"]);
  return { root, socket, pp, json, stop: () => spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" }) };
}

/**
 * Same as `shape`, but extra keys are allowed — for entries where `detail` and
 * `node` only appear when a command had something to say.
 */
function shapePart(value, contract, where) {
  shape(value, "object", where);
  for (const [key, sub] of Object.entries(contract)) {
    assert.ok(Object.prototype.hasOwnProperty.call(value, key), `${where}: missing ${key}`);
    shape(value[key], sub, `${where}.${key}`);
  }
}

function shape(value, contract, where) {
  assert.equal(TYPES[contract] !== undefined || typeof contract === "object", true, `${where}: unknown contract ${contract}`);
  if (typeof contract === "string") {
    assert.ok(TYPES[contract](value), `${where}: expected ${contract}, got ${Array.isArray(value) ? "array" : typeof value}`);
    return;
  }
  shape(value, "object", where);
  assert.deepEqual(Object.keys(value).sort(), Object.keys(contract).sort(), `${where}: keys drifted`);
  for (const [key, sub] of Object.entries(contract)) shape(value[key], sub, `${where}.${key}`);
}

test("pp duty / pp role: one line written to the file, read back by status --json", () => {
  const box = sandbox();
  try {
    const duty = '负责 api: 值班与发布，他说 "好"';
    assert.equal(box.pp(["duty", "ja", duty]).status, 0);
    assert.equal(box.pp(["role", "ja", "backend"]).status, 0);
    const row = box.json(["status"]).sessions.find((session) => session.name === "ja");
    assert.equal(row.duty, duty);
    assert.equal(row.role, "backend");
    // the file, not a cache: quoted because `: ` would make it invalid YAML
    const text = readFileSync(join(box.root, "plus.yml"), "utf8");
    assert.ok(text.includes(`duty: ${JSON.stringify(duty)}`), text);
    assert.equal(box.pp(["duty", "ja"]).text.trim(), `ja  ${duty}`);
    assert.equal(box.pp(["duty", "ja", "--json"]).text.trim(), JSON.stringify({ name: "ja", duty }));
    // nothing to write and no value to show is a usage error, not a silence
    assert.equal(box.pp(["duty", "ja", "--clear"]).status, 0);
    assert.equal(box.json(["status"]).sessions.find((session) => session.name === "ja").duty, null);
    assert.equal(box.pp(["role", "ja", "bad!!"]).status, 2);
    assert.equal(box.json(["status"]).sessions.find((session) => session.name === "ja").role, "backend");
  } finally {
    box.stop();
  }
});

test("status --json: one row per session, plus the drift block", () => {
  const box = sandbox();
  try {
    const payload = box.json(["status"]);
    // counts where a number is the whole answer, lists where the names are the
    // point: `down` has `reasons` to explain itself, `stray` has to be named
    shape(payload, {
      sessions: "array",
      drift: { down: "number", unmanaged: "number", stray: "array", reasons: "array" },
    }, "status");
    shape(payload.sessions[0], {
      index: "number",
      name: "string",
      role: "string|null",
      duty: "string|null",
      node: "string",
      tmux: "string",
      todos: "number",
      state: "string",
      reason: "string",
      restart: "string",
      pid: "string",
      command: "string",
      cwd: "string",
      pi: "boolean",
      piSession: "string",
      piSessionName: "string",
      activity: "number",
      idleSeconds: "number|null",
      idle: "string",
      remotePiName: "string",
      cron: "string",
      cwdMissing: "boolean",
      lastStart: "object|null",
      restarts: "array",
      client: "string",
    }, "status.sessions[0]");
  } finally {
    box.stop();
  }
});



test("doctor --json: every check carries the command that fixes it", () => {
  const box = sandbox();
  try {
    const result = box.pp(["doctor", "--json"]);
    // 1 is a legitimate exit code here: doctor exits 1 when a check fails, and a
    // CI runner has no tmux/pi/autostart. The contract under test is the shape.
    assert.ok([0, 1].includes(result.status), `doctor --json exited ${result.status}: ${result.stderr}`);
    assert.notEqual(result.text.trim(), "", `doctor --json printed nothing (stderr: ${result.stderr})`);
    const payload = JSON.parse(result.text);
    shape(payload, { checks: "array", failed: "array", warnings: "array" }, "doctor");
    for (const check of payload.checks) shape(check, { label: "string", ok: "boolean", detail: "string", fix: "string|null" }, `doctor.checks[${check.label}]`);
    // `failed` is *sorted by what unblocks the most*, so compare as a set: the
    // order is a design decision that differs from declaration order on a
    // machine where several checks fail (CI always is one)
    assert.deepEqual(
      payload.failed.slice().sort(),
      payload.checks.filter((check) => !check.ok).map((check) => check.label).sort(),
      "failed must be the labels of the checks that are not ok",
    );
  } finally {
    box.stop();
  }
});




test("doctor prints its table even where tmux is missing — that is what it is for", () => {
  // reproduce the CI runner: node, and nothing else on PATH
  const box = sandbox();
  try {
    const bare = mkdtempSync(join(tmpdir(), "pp-bare-"));
    symlinkSync(process.execPath, join(bare, "node"));
    const result = spawnSync(process.execPath, [BIN, "-c", join(box.root, "plus.yml"), "doctor", "--json"], {
      encoding: "utf8",
      env: { ...process.env, PATH: bare, XDG_STATE_HOME: join(box.root, "bare-state") },
    });
    assert.ok([0, 1].includes(result.status), `exited ${result.status}: ${result.stderr}`);
    const payload = JSON.parse(result.stdout);
    const tmux = payload.checks.find((check) => check.label === "tmux");
    assert.equal(tmux.ok, false);
    assert.match(tmux.fix, /install tmux/);
    assert.ok(payload.failed.includes("tmux"));
  } finally {
    box.stop();
  }
});

test("cron dryrun --json: one entry per job, with the plan or the reason", () => {
  const box = sandbox();
  try {
    const added = box.pp(["cron", "add", "--session", "ja", "--every", "10m", "ping"]);
    const id = (added.text.match(/scheduled ([0-9a-f]+)/) ?? [])[1];
    assert.ok(id, `no job id in: ${added.text}${added.stderr}`);
    const payload = box.json(["cron", "dryrun", id]);
    shape(payload, "array", "cron.dryrun");
    const entry = payload[0];
    assert.ok("plan" in entry || "verdict" in entry, `neither plan nor verdict in ${JSON.stringify(entry)}`);
    if (entry.plan) shapePart(entry.plan, { targets: "array", note: "any" }, "cron.dryrun[0].plan");
  } finally {
    box.stop();
  }
});



test("todo answer --node dry-run names the ssh command, not a local send", async () => {
  // the answer has to reach the machine that holds the todo: a local send-keys
  // would type into a session name that only exists over there
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const root = mkdtempSync(`${tmpdir()}/pp-node-answer-`);
  const state = `${root}/state/pi-plus`;
  mkdirSync(state, { recursive: true });
  writeFileSync(
    `${state}/node-live.json`,
    JSON.stringify({
      far: {
        at: new Date().toISOString(),
        tmux: true,
        sessions: {},
        todos: [{ id: "aa11bb", session: "api", kind: "prompt", title: "pick a branch", state: "new" }],
      },
    }),
  );
  writeFileSync(
    `${root}/plus.yml`,
    ["version: 1", "defaults:", "  agent: pi", "nodes:", "  - name: far", "    host: box@127.0.0.1", "sessions: []", ""].join("\n"),
  );
  const out = execFileSync("node", [BIN, "-c", `${root}/plus.yml`, "todo", "answer", "1", "use main", "--node", "far", "--dry-run"], {
    env: { ...process.env, XDG_STATE_HOME: `${root}/state`, HOME: root },
    encoding: "utf8",
  });
  assert.match(out, /\[dry-run\] ssh box@127\.0\.0\.1 pp todo answer aa11bb 'use main'/);
});
