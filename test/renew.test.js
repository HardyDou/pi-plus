import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, "bin", "pp.js");
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function sandbox() {
  const dir = mkdtempSync(join(tmpdir(), "pp-renew-"));
  const cwd = join(dir, "work");
  mkdirSync(cwd);
  const state = join(dir, "state");
  mkdirSync(state);
  const configPath = join(dir, "plus.yml");
  writeFileSync(
    configPath,
    [
      "version: 1",
      "sessions:",
      "  - name: api",
      "    cwd: " + cwd,
      "    agent: pi",
      "    role: dev",
      "    pi_session: 01a1e833-6bdc-7139-abc2-bdb6706d849d",
      "    restart: no",
      "",
    ].join("\n"),
  );
  const socket = `pp-renew-${process.pid}-${Math.random().toString(16).slice(2)}`;
  const pp = (args, extraEnv = {}) =>
    spawnSync(process.execPath, [BIN, "-c", configPath, "--socket", socket, ...args], {
      cwd,
      encoding: "utf8",
      timeout: 15000,
      env: { ...process.env, XDG_STATE_HOME: state, NO_COLOR: "1", ...extraEnv },
    });
  const cleanup = () => spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
  return { dir, cwd, configPath, socket, pp, cleanup };
}

test("renew --dry-run reports the new id and writes nothing", () => {
  const s = sandbox();
  const before = readFileSync(s.configPath, "utf8");
  const res = s.pp(["renew", "api", "--dry-run", "--json"]);
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.old, "01a1e833-6bdc-7139-abc2-bdb6706d849d");
  assert.match(out.new, UUID);
  assert.equal(out.running, false);
  assert.equal(readFileSync(s.configPath, "utf8"), before);
});

test("renew rotates pi_session in the config and keeps the rest of the entry", () => {
  const s = sandbox();
  const res = s.pp(["renew", "api"]);
  assert.equal(res.status, 0, res.stderr);
  const text = readFileSync(s.configPath, "utf8");
  const matched = /pi_session: (\S+)/.exec(text);
  assert.ok(matched, text);
  assert.match(matched[1], UUID);
  assert.notEqual(matched[1], "01a1e833-6bdc-7139-abc2-bdb6706d849d");
  assert.match(res.stdout, /was 01a1e833-6bdc-7139-abc2-bdb6706d849d/);
  assert.match(res.stdout, /pp bind api --id 01a1e833-6bdc-7139-abc2-bdb6706d849d/);
  assert.match(text, /role: dev/);
  assert.match(text, /name: api/);
  // a second renew moves again
  const again = s.pp(["renew", "api", "--json"]);
  assert.equal(again.status, 0, again.stderr);
  const out = JSON.parse(again.stdout);
  assert.equal(out.old, matched[1]);
  assert.match(out.new, UUID);
  assert.notEqual(out.new, matched[1]);
  assert.match(readFileSync(s.configPath, "utf8"), new RegExp(`pi_session: ${out.new}`));
});

test("renew restarts a running session on the new id", () => {
  const s = sandbox();
  const fakeBin = join(s.dir, "bin");
  mkdirSync(fakeBin);
  const argsFile = join(s.dir, "pi-args");
  const fakePi = join(fakeBin, "pi");
  writeFileSync(fakePi, `#!/bin/sh\necho "$@" > ${JSON.stringify(argsFile)}\nexec sleep 60\n`);
  chmodSync(fakePi, 0o755);
  const started = spawnSync("tmux", ["-L", s.socket, "new-session", "-d", "-s", "api", "-c", s.cwd, "sleep 60"], {
    encoding: "utf8",
  });
  assert.equal(started.status, 0, started.stderr);
  try {
    const res = s.pp(["renew", "api"], { PATH: `${fakeBin}:${process.env.PATH}` });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    const out = JSON.parse(s.pp(["renew", "api", "--dry-run", "--json"]).stdout);
    const newId = /^\s*pi_session: (\S+)$/m.exec(readFileSync(s.configPath, "utf8"))[1];
    assert.match(newId, UUID);
    assert.equal(out.old, newId);
    const args = readFileSync(argsFile, "utf8");
    assert.match(args, new RegExp(`--session-id ${newId}`));
    const live = spawnSync("tmux", ["-L", s.socket, "has-session", "-t", "=api"], { encoding: "utf8" });
    assert.equal(live.status, 0);
  } finally {
    s.cleanup();
  }
});

test("renew refuses sessions that do not run pi", () => {
  const s = sandbox();
  writeFileSync(
    s.configPath,
    ["version: 1", "sessions:", "  - name: sh", "    cwd: " + s.cwd, "    agent: bash", "    restart: no", ""].join("\n"),
  );
  const res = s.pp(["renew", "sh"]);
  assert.equal(res.status, 2);
  assert.match(res.stderr, /does not run pi/);
  assert.doesNotMatch(readFileSync(s.configPath, "utf8"), /pi_session/);
});
