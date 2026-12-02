import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { auditedWrite } from "../src/commands.js";

/**
 * A config write may add a session, edit one, or remove the one it names. It may
 * never drop a different one: on 2026-12-02 `ops-01` left `~/.pi/plus.yml` with
 * no error, no audit line, and nobody noticed until the next restart. The guard
 * is in `auditedWrite` because every writer goes through it.
 */

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN = join(ROOT, "bin", "pp.js");

const TWO = "version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n  - name: b\n    cwd: /tmp\n";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "pp-loss-"));
  const path = join(dir, "plus.yml");
  writeFileSync(path, TWO);
  const env = { ...process.env, XDG_STATE_HOME: join(dir, "state") };
  delete env.PP_AUDIT_FILE;
  mkdirSync(env.XDG_STATE_HOME, { recursive: true });
  return { dir, path, env, config: { path } };
}

test("a write that drops a session nobody named is rolled back", () => {
  const { dir, path, config } = scratch();
  assert.throws(
    () => auditedWrite({ config, action: "config.changed", target: "a" }, () => writeFileSync(path, "version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n")),
    (error) => error.rolledBack === true && /would have deleted b/.test(error.message),
  );
  assert.equal(readFileSync(path, "utf8"), TWO, "the previous file is back");
  rmSync(dir, { recursive: true, force: true });
});

test("a removal the command names is kept, and the audit line says so", () => {
  const { dir, path, env, config } = scratch();
  const before = process.env.XDG_STATE_HOME;
  process.env.XDG_STATE_HOME = env.XDG_STATE_HOME;
  try {
    auditedWrite({ config, action: "config.changed", target: "b" }, () => writeFileSync(path, "version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n"));
  } finally {
    if (before === undefined) delete process.env.XDG_STATE_HOME;
    else process.env.XDG_STATE_HOME = before;
  }
  assert.ok(!readFileSync(path, "utf8").includes("name: b"), "the named session is gone");
  const log = readFileSync(join(env.XDG_STATE_HOME, "pi-plus", "audit.log"), "utf8");
  assert.match(log, /-sessions\.b/, "a deletion nobody can find in the audit is a deletion nobody can appeal");
  rmSync(dir, { recursive: true, force: true });
});

/** A rename drops one name and adds another: the audit has to show both halves. */
test("a rename writes both halves of the change to the audit", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-loss-"));
  const path = join(dir, "plus.yml");
  const env = { ...process.env, XDG_STATE_HOME: join(dir, "state") };
  delete env.PP_AUDIT_FILE;
  mkdirSync(env.XDG_STATE_HOME, { recursive: true });
  writeFileSync(path, "version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n    agent: bash\n");
  const socket = `pp-loss-rn-${process.pid}`;
  const pp = (args) => spawnSync(process.execPath, [BIN, "-c", path, "--socket", socket, ...args], { encoding: "utf8", env });
  try {
    pp(["up"]);
    const rename = pp(["rename", "a", "b"]);
    assert.equal(rename.status, 0, `rename exited ${rename.status}: ${rename.stderr}`);
    assert.match(readFileSync(path, "utf8"), /name: b/);
    const log = readFileSync(join(env.XDG_STATE_HOME, "pi-plus", "audit.log"), "utf8");
    assert.match(log, /-sessions\.a/, "the name that went away is in the audit");
    assert.match(log, /\+sessions\.b/, "and the name that arrived");
  } finally {
    spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The one command that can change the whole session set says so in the audit. */
test("a restore records itself, with how many sessions landed", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-loss-"));
  const path = join(dir, "plus.yml");
  const env = { ...process.env, XDG_STATE_HOME: join(dir, "state"), HOME: dir };
  delete env.PP_AUDIT_FILE;
  mkdirSync(env.XDG_STATE_HOME, { recursive: true });
  writeFileSync(path, "version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n  - name: b\n    cwd: /tmp\n");
  const pp = (args) => spawnSync(process.execPath, [BIN, "-c", path, "--socket", `pp-loss-bk-${process.pid}`, ...args], { encoding: "utf8", env });
  try {
    assert.equal(pp(["backup"]).status, 0);
    const restore = pp(["restore", "--force"]);
    assert.equal(restore.status, 0, `restore exited ${restore.status}: ${restore.stderr}`);
    const log = readFileSync(join(env.XDG_STATE_HOME, "pi-plus", "audit.log"), "utf8");
    assert.match(log, /"action":"restore"/, "a restore that cannot be found in the audit cannot be argued with");
    assert.match(log, /2 sessions/, "and it says how many sessions it brought back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** The incident itself: restarting one session must leave the config alone. */
/** Deleting a session must leave the way back in the audit, not in someone's memory. */
test("pp rm writes the pi session it detached into the audit", () => {
  const { dir, path, env } = scratch();
  const id = "01a2327b-023d-710b-b506-6a26560c3a98";
  writeFileSync(path, `version: 1\nsessions:\n  - name: a\n    cwd: /tmp\n    pi_session: ${id}\n  - name: b\n    cwd: /tmp\n`);
  const socket = `pp-loss-${process.pid}`;
  const pp = (args) => spawnSync(process.execPath, [BIN, "-c", path, "--socket", socket, ...args], { encoding: "utf8", env });
  try {
    const rm = pp(["rm", "a", "--force"]);
    assert.equal(rm.status, 0, `rm exited ${rm.status}: ${rm.stderr}`);
    const log = readFileSync(join(env.XDG_STATE_HOME, "pi-plus", "audit.log"), "utf8");
    assert.match(log, new RegExp(`resume: a=${id}`), "the config entry is gone; the conversation id has to survive somewhere");
  } finally {
    spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restarting one session leaves every other session in the config", () => {
  const { dir, path, env } = scratch();
  const socket = `pp-loss-${process.pid}`;
  const pp = (args) => spawnSync(process.execPath, [BIN, "-c", path, "--socket", socket, ...args], { encoding: "utf8", env });
  try {
    pp(["up"]);
    const restart = pp(["restart", "a"]);
    assert.equal(restart.status, 0, `restart exited ${restart.status}: ${restart.stderr}`);
    const after = readFileSync(path, "utf8");
    assert.equal(after, TWO, "restart rewrote the config");
    assert.equal(after.match(/^  - name:/gm)?.length, 2, "both sessions are still written down");
    assert.ok(existsSync(path));
  } finally {
    spawnSync("tmux", ["-L", socket, "kill-server"], { encoding: "utf8" });
    rmSync(dir, { recursive: true, force: true });
  }
});
