import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, sep } from "node:path";

// The unit's name is a knob so tests (and anyone running two fleets on one
// machine) cannot stop a service they do not own: `systemctl --user stop`
// takes the unit's whole cgroup with it when KillMode says so.
export function serviceName(env = process.env) {
  const name = String(env.PP_UNIT_NAME ?? "").trim();
  return name || "pi-plus";
}


export function isWsl(env = process.env) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return readFileSync("/proc/sys/kernel/osrelease", "utf8").toLowerCase().includes("microsoft");
  } catch {
    return false;
  }
}

export function autostartKind() {
  if (process.platform === "linux") return "systemd";
  if (process.platform === "darwin") return "launchd";
  return null;
}

export function systemdUserDir(env = process.env) {
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "systemd", "user");
}

export function launchAgentPath(env = process.env) {
  return join(env.HOME || homedir(), "Library", "LaunchAgents", "com.pi-plus.plist");
}

function quoteSystemd(value) {
  const v = String(value).replace(/%/g, "%%");
  return `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function xmlEscape(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Directory holding local executables the agent may need (`node_modules/.bin`), if any.
// A global npm install already has its bin dir in PATH via dirname(process.execPath).
function projectBinDir(scriptPath) {
  let dir = dirname(scriptPath);
  for (let depth = 0; depth < 6; depth += 1) {
    if (dir.endsWith(`${sep}node_modules`)) return null;
    const candidate = join(dir, "node_modules", ".bin");
    if (existsSync(candidate)) return candidate;
    const parent = dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return null;
}

export function buildServicePath(scriptPath, env = process.env) {
  const dirs = [
    dirname(process.execPath),
    projectBinDir(scriptPath),
    env.HOME ? join(env.HOME, ".local", "bin") : null,
    "/usr/local/bin",
    "/opt/homebrew/bin",
    "/home/linuxbrew/.linuxbrew/bin",
    "/usr/bin",
    "/bin",
  ].filter(Boolean);
  return [...new Set(dirs)].join(":");
}

export function renderSystemdService({ scriptPath, configPath, env = process.env, watch = false }) {
  const path = buildServicePath(scriptPath, env);
  const args = [scriptPath, "up", "--config", configPath, "--reconcile", "--quiet"]
    .map(quoteSystemd)
    .join(" ");
  // the same run also pulls what the other machines are doing, so `pp ls` and
  // `pp tui` have an answer in the cache without asking anybody live
  const sync = [scriptPath, "sync", "--config", configPath, "--quiet"].map(quoteSystemd).join(" ");
  return `[Unit]
Description=pi-plus: start pi agents in tmux
Documentation=https://github.com/HardyDou/pi-plus
After=default.target

[Service]
Type=oneshot
RemainAfterExit=${watch ? "no" : "yes"}
# tmux must outlive this unit: systemd would otherwise kill the sessions
# in this unit's cgroup as soon as the oneshot run finishes.
KillMode=none
WorkingDirectory=%h
Environment=PATH=${path}
ExecStart=/usr/bin/env node ${args}
ExecStart=/usr/bin/env node ${sync}
TimeoutStartSec=300
Nice=5

[Install]
WantedBy=default.target
`;
}

export function renderSystemdTimer({ intervalSeconds = 300, env = process.env } = {}) {
  const seconds = Math.max(30, Math.floor(intervalSeconds));
  // A oneshot service that has already exited leaves a monotonic timer with no
  // next elapse ("Trigger: n/a"), so "every N seconds" silently means "never".
  // A calendar timer does not depend on the service's state at all -- prefer it
  // whenever the interval divides into a minute, and fall back to the monotonic
  // form for odd intervals.
  const trigger =
    seconds % 60 === 0 && seconds / 60 <= 60
      ? `OnCalendar=*:0/${seconds / 60}`
      : `OnUnitInactiveSec=${seconds}s`;
  return `[Unit]
Description=pi-plus: reconcile tmux sessions

[Timer]
OnBootSec=45s
${trigger}
AccuracySec=30s
Persistent=true
Unit=${serviceName(env)}.service

[Install]
WantedBy=timers.target
`;
}

export function renderLaunchAgent({ scriptPath, configPath, env = process.env, watch = 0 }) {
  const path = buildServicePath(scriptPath, env);
  const log = join(env.HOME || homedir(), "Library", "Logs", "pi-plus.log");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pi-plus</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>${xmlEscape(scriptPath)}</string>
    <string>up</string>
    <string>--config</string>
    <string>${xmlEscape(configPath)}</string>
    <string>--reconcile</string>
    <string>--quiet</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape(path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
${watch ? `  <key>StartInterval</key><integer>${Math.max(30, Math.floor(watch))}</integer>` : ""}
  <key>ProcessType</key><string>Background</string>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
}

function run(command, args, { allowFailure = false } = {}) {
  const res = spawnSync(command, args, { encoding: "utf8" });
  if (res.error && res.error.code === "ENOENT") {
    return { status: 127, stdout: "", stderr: `${command}: not found` };
  }
  const out = { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  if (!allowFailure && out.status !== 0) {
    const detail = (out.stderr || out.stdout || "").trim();
    throw new Error(`${command} ${args.join(" ")} failed${detail ? `: ${detail}` : ""}`);
  }
  return out;
}

/**
 * Does the unit still point at files that exist? The service line and its PATH
 * both carry absolute paths, and a node upgrade moves them — after which the
 * unit stays "enabled" and "last run ok" (from before the upgrade) while every
 * boot quietly starts nothing.
 */
export function unitHealth(text, { exists = existsSync } = {}) {
  const problems = [];
  const start = /^ExecStart=(.*)$/m.exec(String(text ?? ""));
  if (!start) problems.push("the unit has no ExecStart");
  else {
    const tokens = start[1].trim().split(/\s+/).map((token) => token.replace(/^["']|["']$/g, ""));
    // ExecStart=/usr/bin/env node <script> … — the script is the first path
    const script = tokens.slice(1).find((token) => token.includes("/"));
    if (!script) problems.push("the unit does not name the pp script");
    else if (!exists(script)) problems.push(`the unit runs ${script}, which is gone`);
  }
  const env = /^Environment=PATH=(.*)$/m.exec(String(text ?? ""));
  if (env) {
    const dirs = env[1].trim().split(":").filter(Boolean);
    const found = dirs.some((dir) => exists(join(dir, "node")));
    if (!found) problems.push(`the unit's PATH has no node (${dirs[0] ?? "empty"})`);
  }
  return { ok: problems.length === 0, problems };
}

/** Where the clipboard watcher's unit lives, per platform. */
export function clipUnitPath(env = process.env) {
  if (autostartKind(env) === "launchd") return join(env.HOME || homedir(), "Library", "LaunchAgents", "com.pi-plus.clip.plist");
  return join(env.XDG_CONFIG_HOME || join(env.HOME || homedir(), ".config"), "systemd", "user", "pi-plus-clip.service");
}

/**
 * The unit that keeps the clipboard watcher alive.
 *
 * It exists only when an upload host is configured: then a copied file becomes a
 * link with no command typed, which is the whole point of installing it.
 */
export function renderClipUnit({ scriptPath, configPath, env = process.env } = {}) {
  const path = buildServicePath(scriptPath, env);
  if (autostartKind(env) === "launchd") {
    const log = join(env.HOME || homedir(), "Library", "Logs", "pi-plus-clip.log");
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>com.pi-plus.clip</string>
  <key>ProgramArguments</key>
  <array>
    <string>/usr/bin/env</string>
    <string>node</string>
    <string>${xmlEscape(scriptPath)}</string>
    <string>clip</string>
    <string>--config</string>
    <string>${xmlEscape(configPath)}</string>
    <string>--interval</string>
    <string>1000</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>${xmlEscape(path)}</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>${xmlEscape(log)}</string>
  <key>StandardErrorPath</key><string>${xmlEscape(log)}</string>
</dict>
</plist>
`;
  }
  return `[Unit]
Description=pi-plus clipboard watcher (copied file -> link)
After=network.target

[Service]
Type=simple
ExecStart=/usr/bin/env node ${scriptPath} clip --config ${configPath} --interval 1000
Restart=always
RestartSec=5
Environment=PATH=${path}
KillMode=none

[Install]
WantedBy=default.target
`;
}

export function autostartState(kind = autostartKind()) {
  if (kind === "systemd") {
    const unitName = serviceName();
    const servicePath = join(systemdUserDir(), `${unitName}.service`);
    const unit = `${unitName}.service`;
    const timerName = `${unitName}.timer`;
    const timerPath = join(systemdUserDir(), timerName);
    const timerInstalled = existsSync(timerPath);
    const timerEnabled = timerInstalled
      ? run("systemctl", ["--user", "is-enabled", timerName], { allowFailure: true }).stdout.trim() === "enabled"
      : false;
    if (!existsSync(servicePath)) {
      return {
        kind,
        installed: false,
        enabled: false,
        active: null,
        result: null,
        path: servicePath,
        timerPath,
        timerInstalled,
        timerEnabled,
        timerActive: false,
        timerInterval: null,
      };
    }
    const enabled = run("systemctl", ["--user", "is-enabled", unit], { allowFailure: true });
    const show = run("systemctl", ["--user", "show", unit, "-p", "ActiveState", "-p", "Result"], {
      allowFailure: true,
    });
    const props = {};
    for (const line of show.stdout.split("\n")) {
      const at = line.indexOf("=");
      if (at > 0) props[line.slice(0, at)] = line.slice(at + 1).trim();
    }
    let health = { ok: true, problems: [] };
    try {
      health = unitHealth(readFileSync(servicePath, "utf8"));
    } catch {
      health = { ok: false, problems: [`cannot read ${servicePath}`] };
    }
    // A service alone only fires at boot/login. The timer is what makes the
    // machine heal itself, and "installed" without it used to read as healthy.
    let timerInterval = null;
    if (timerInstalled) {
      try {
        const match = /OnUnitActiveSec=(\d+)s/.exec(readFileSync(timerPath, "utf8"));
        if (match) timerInterval = Number(match[1]);
      } catch {
        timerInterval = null;
      }
    }
    return {
      kind,
      installed: true,
      enabled: enabled.stdout.trim() === "enabled",
      active: props.ActiveState ?? null,
      result: props.Result ?? null,
      path: servicePath,
      health,
      timerPath,
      timerInstalled,
      timerEnabled,
      timerActive: timerInstalled ? run("systemctl", ["--user", "is-active", timerName], { allowFailure: true }).stdout.trim() === "active" : false,
      timerInterval,
    };
  }
  if (kind === "launchd") {
    const plistPath = launchAgentPath();
    const installed = existsSync(plistPath);
    return { kind, installed, enabled: installed, active: null, result: null, path: plistPath };
  }
  return { kind: null, installed: false, enabled: false, active: null, result: null, path: null };
}

/** One-line summary for `pp doctor`. */
export function describeAutostart(state) {
  if (!state.kind) return "unsupported platform";
  const rel = state.path ? state.path.replace(homedir(), "~") : null;
  if (!state.installed) return `${state.kind} (not installed${rel ? `: ${rel}` : ""})`;
  const bits = [state.kind, state.enabled ? "enabled" : "disabled"];
  if (state.kind === "systemd") {
    if (state.timerEnabled && state.timerInterval) bits.push(`timer every ${state.timerInterval}s`);
    else bits.push("no timer: it only runs at boot — pp install --watch 300");
  }
  if (state.active) {
    const failed = state.result && state.result !== "success";
    bits.push(`last run ${failed ? state.result : "ok"}`);
  }
  if (state.health && !state.health.ok) bits.push(state.health.problems[0]);
  return bits.join(", ");
}

export function installAutostart({ scriptPath, configPath, watch = false, print = false, dryRun = false } = {}) {
  const kind = autostartKind();
  if (!kind) throw new Error(`no autostart support for platform ${process.platform}`);
  if (kind === "systemd") {
    const dir = systemdUserDir();
    const unitName = serviceName();
    const servicePath = join(dir, `${unitName}.service`);
    const timerPath = join(dir, `${serviceName()}.timer`);
    const service = renderSystemdService({ scriptPath, configPath, watch });
    const timer = watch ? renderSystemdTimer({ intervalSeconds: watch }) : null;
    if (print || dryRun) {
      process.stdout.write(service);
      if (timer) process.stdout.write(`\n# --- ${serviceName()}.timer ---\n${timer}`);
      return { kind, servicePath, timerPath: timer ? timerPath : null, dryRun };
    }
    if (!dryRun) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(servicePath, service, "utf8");
      if (timer) writeFileSync(timerPath, timer, "utf8");
      run("systemctl", ["--user", "daemon-reload"], { allowFailure: true });
      run("systemctl", ["--user", "enable", `${serviceName()}.service`], { allowFailure: true });
      if (timer) {
        // A oneshot left in "active (exited)" by an older unit is still "the
        // same activation" to systemd: it will neither run again nor schedule
        // the timer's next elapse. Clear that state before arming the timer.
        run("systemctl", ["--user", "stop", `${serviceName()}.service`], { allowFailure: true });
        run("systemctl", ["--user", "enable", `${serviceName()}.timer`], { allowFailure: true });
        // `enable --now` on an already-running timer keeps the *old* schedule:
        // installing over an older unit needs a restart to re-read the file.
        const started = run("systemctl", ["--user", "restart", `${serviceName()}.timer`], { allowFailure: true });
        if (started.status !== 0) {
          run("systemctl", ["--user", "start", `${serviceName()}.timer`], { allowFailure: true });
        }
      } else {
        // `restart` (not `start`): the oneshot stays "active (exited)" after a
        // run, so `start` would be a no-op when installing over an old unit —
        // which is exactly the "I ran `pp down`, then `pp install`" case.
        const restarted = run("systemctl", ["--user", "restart", `${serviceName()}.service`], { allowFailure: true });
        if (restarted.status !== 0) {
          run("systemctl", ["--user", "start", `${serviceName()}.service`], { allowFailure: true });
        }
      }
      run("loginctl", ["enable-linger", process.env.USER || ""], { allowFailure: true });
    }
    return { kind, servicePath, timerPath: timer ? timerPath : null, dryRun };
  }

  const plistPath = launchAgentPath();
  const plist = renderLaunchAgent({ scriptPath, configPath, watch });
  if (print || dryRun) {
    process.stdout.write(plist);
    return { kind, plistPath, dryRun };
  }
  if (!dryRun) {
    mkdirSync(dirname(plistPath), { recursive: true });
    writeFileSync(plistPath, plist, "utf8");
    run("launchctl", ["unload", plistPath], { allowFailure: true });
    const uid = typeof process.getuid === "function" ? process.getuid() : "";
    const boot = run("launchctl", ["bootstrap", `gui/${uid}`, plistPath], { allowFailure: true });
    if (boot.status !== 0) run("launchctl", ["load", "-w", plistPath], { allowFailure: true });
    // Run it once now, with the code that was just written — otherwise the next
    // scheduled run keeps using whatever was loaded at login.
    run("launchctl", ["kickstart", "-k", `gui/${uid}/com.pi-plus`], { allowFailure: true });
  }
  return { kind, plistPath, dryRun };
}

export function uninstallAutostart({ dryRun = false } = {}) {
  const kind = autostartKind();
  if (kind === "systemd") {
    const dir = systemdUserDir();
    const unitName = serviceName();
    const servicePath = join(dir, `${unitName}.service`);
    const timerPath = join(dir, `${serviceName()}.timer`);
    if (!dryRun) {
      run("systemctl", ["--user", "disable", "--now", `${serviceName()}.timer`], { allowFailure: true });
      run("systemctl", ["--user", "disable", "--now", `${serviceName()}.service`], { allowFailure: true });
      for (const p of [servicePath, timerPath]) {
        if (existsSync(p)) rmSync(p, { force: true });
      }
      run("systemctl", ["--user", "daemon-reload"], { allowFailure: true });
    }
    return { kind, removed: [servicePath, timerPath], dryRun };
  }
  if (kind === "darwin") {
    const plistPath = launchAgentPath();
    if (!dryRun) {
      run("launchctl", ["unload", plistPath], { allowFailure: true });
      const uid = typeof process.getuid === "function" ? process.getuid() : "";
      run("launchctl", ["bootout", `gui/${uid}`, plistPath], { allowFailure: true });
      if (existsSync(plistPath)) rmSync(plistPath, { force: true });
    }
    return { kind, removed: [plistPath], dryRun };
  }
  throw new Error(`no autostart support for platform ${process.platform}`);
}
