/**
 * Handing a file to a session.
 *
 * A terminal can only carry text: dragging a file into iTerm2 pastes its path,
 * and that path means nothing on the machine the session actually runs on. So
 * the file has to travel first and the path has to be the one that machine
 * sees — which is what this module does, in the two shapes that matter.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { sshInvocation } from "./nodes.js";
import { stateDir } from "./audit.js";

export class FileError extends Error {
  constructor(message) {
    super(message);
    this.name = "FileError";
  }
}

/** Where dropped files land on this machine (and on every node, same rule). */
export function dropDirFor(session, env = process.env) {
  return join(stateDir(env), "drops", session);
}

/** The name to use on the far side: the same one, unless something is already there. */
export function freeName(dir, name, exists = (path) => existsSync(path)) {
  const base = basename(name) || "file";
  if (!exists(join(dir, base))) return base;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const tail = dot > 0 ? base.slice(dot) : "";
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `${stem}-${index}${tail}`;
    if (!exists(join(dir, candidate))) return candidate;
  }
  throw new FileError(`cannot find a free name for ${base} in ${dir}`);
}

/**
 * Copy a local file into the drop directory of a session on this machine.
 * Returns the absolute path the agent should be told about.
 */
export function dropLocal(session, file, env = process.env) {
  if (!existsSync(file)) throw new FileError(`no such file: ${file}`);
  const stat = statSync(file);
  if (!stat.isFile()) throw new FileError(`not a regular file: ${file}`);
  const dir = dropDirFor(session, env);
  mkdirSync(dir, { recursive: true });
  const name = freeName(dir, basename(file));
  const target = join(dir, name);
  copyFileSync(file, target);
  return { path: target, name, bytes: stat.size };
}

/**
 * Copy a local file onto a machine and return the path *that machine* sees.
 *
 * `cat > file` over ssh rather than scp: it needs nothing installed on the far
 * side beyond a shell, which is the same promise the rest of pp makes.
 */
export function dropRemote(node, session, file, { env = process.env, timeout = 120000 } = {}) {
  if (!existsSync(file)) throw new FileError(`no such file: ${file}`);
  const stat = statSync(file);
  if (!stat.isFile()) throw new FileError(`not a regular file: ${file}`);
  const name = basename(file) || "file";
  const dir = dropDirFor(session, env);
  const remote = `mkdir -p ${JSON.stringify(dir)} && cat > ${JSON.stringify(join(dir, name))}`;
  const inv = sshInvocation(node, [remote], { env, batch: true });
  const fd = spawnSync("sh", ["-c", `cat ${JSON.stringify(file)}`], { stdio: ["ignore", "pipe", "ignore"] });
  const result = spawnSync(inv.command, inv.argv, {
    input: fd.stdout ?? "",
    env: { ...process.env, ...(inv.env ?? {}) },
    encoding: "utf8",
    timeout,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw new FileError(`could not reach ${node.name}: ${result.error.message}`);
  if (result.status !== 0) {
    const said = String(result.stderr ?? "").trim().split("\n").slice(-1)[0] || `exit ${result.status}`;
    throw new FileError(`${node.name} refused it: ${said}`);
  }
  return { path: join(dir, name), name, bytes: stat.size };
}

/**
 * The file on the clipboard, if the desktop can tell us.
 *
 * Copying a file in Finder or Files puts a *reference* on the clipboard, not
 * the bytes — which is exactly what we need: pp copies it afterwards. Reading
 * the clipboard is the only platform-specific part, so it is isolated here and
 * simply returns null where there is no desktop to ask.
 */
export function clipboardProbes(platform = process.platform) {
  if (platform === "darwin") {
    return [
      ["osascript", ["-e", "POSIX path of (the clipboard as «class furl»)"]],
      ["pbpaste", []],
    ];
  }
  return [
    ["wl-paste", ["--no-newline"]],
    ["xclip", ["-selection", "clipboard", "-t", "text/uri-list", "-o"]],
    ["xclip", ["-selection", "clipboard", "-o"]],
  ];
}

/** The clipboard as plain text, for the "paste, but upload files" binding. */
export function pasteText(env = process.env, run = spawnSync, platform = process.platform) {
  const command = platform === "darwin" ? "pbpaste" : "xclip";
  const args = platform === "darwin" ? [] : ["-selection", "clipboard", "-o"];
  const result = run(command, args, { encoding: "utf8", timeout: 5000, env });
  if (result.error || result.status !== 0) return null;
  const text = String(result.stdout ?? "");
  return text.length > 0 && !/^\s*$/.test(text) ? text.replace(/\n$/, "") : null;
}

/**
 * An image that is on the clipboard as data, not as a file — copying a picture
 * out of a browser looks like this. JXA talks to NSPasteboard directly, so no
 * extra tool is needed on a stock macOS.
 */
export function clipboardImage(env = process.env, run = spawnSync, platform = process.platform) {
  if (platform !== "darwin") return { path: null, reason: null };
  const dir = join(env.TMPDIR || tmpdir(), "pp-clipboard");
  mkdirSync(dir, { recursive: true });
  const base = join(dir, `clip-${Date.now()}`);
  const saidOf = (result) => (result.error || result.status !== 0 ? "" : String(result.stdout ?? "").trim().split("\n").pop() ?? "");
  const problems = [];
  const accepted = (path) => {
    try {
      return statSync(path).isFile() ? path : null;
    } catch {
      return null;
    }
  };

  // AppleScript first. It is the oldest bridge on the machine, and the JXA one
  // has bitten us twice: -representationUsingType:properties: and
  // -writeToFile:atomically: are both missing there, so raw bytes go through AS.
  let written = null;
  for (const [kind, ext] of [["PNGf", "png"], ["TIFF", "tiff"], ["JPEG", "jpg"], ["8BPS", "psd"]]) {
    const target = `${base}.${ext}`;
    const script = `set out to "${target}"
try
  set f to (open for access POSIX file out with write permission)
  set eof f to 0
  write (the clipboard as «class ${kind}») to f
  close access f
  return out
on error errMsg
  try
    close access POSIX file out
  end try
  return "none:" & errMsg
end try`;
    const result = run("osascript", ["-e", script], { encoding: "utf8", timeout: 8000, env });
    const got = saidOf(result);
    if (got && !got.startsWith("none:") && accepted(got)) { written = got; break; }
    problems.push(`${kind}: ${(got || String(result.stderr ?? "").trim().split("\n")[0] || "no answer").replace(/^none:?/, "").slice(0, 160)}`);
  }

  if (!written) {
    // Then JXA, with the selectors spelled both ways: some bridges want the
    // argument wrapped in $(), some do not, and only a real Mac can tell us.
    const jxa = `ObjC.import("AppKit");
const pb = $.NSPasteboard.generalPasteboard;
const types = ObjC.deepUnwrap(pb.types) || [];
function save(type, path) {
  const data = pb.dataForType(type);
  if (!data) return null;
  for (const arg of [path, $(path)]) {
    try {
      if (data.writeToFileAtomically(arg, true)) return path;
    } catch (error) {
      // next spelling
    }
  }
  return null;
}
let out = save("public.png", "${base}.png");
if (!out) out = save("public.tiff", "${base}.tiff");
if (!out) out = save("public.jpeg", "${base}.jpg");
out || ("none:types=" + types.join(","));`;
    const result = run("osascript", ["-l", "JavaScript", "-e", jxa], { encoding: "utf8", timeout: 10000, env });
    const got = saidOf(result);
    if (got && !got.startsWith("none:") && accepted(got)) written = got;
    else problems.push(`jxa: ${(got || String(result.stderr ?? "").trim().split("\n")[0] || "no answer").replace(/^none:?/, "").slice(0, 160)}`);
  }

  if (!written) return { path: null, reason: problems.join("; ") || "no image on the clipboard" };

  let path = written;
  if (!path.toLowerCase().endsWith(".png")) {
    // Image hosts take png/jpg/gif; tiff/psd need a hop through sips, which ships
    // with macOS and needs no bridge at all.
    const png = `${base}.png`;
    const converted = run("sips", ["-s", "format", "png", path, "--out", png], { encoding: "utf8", timeout: 8000, env });
    if (!converted.error && converted.status === 0) {
      const ok = accepted(png);
      if (ok) path = ok;
      else problems.push("sips: said ok but wrote nothing");
    } else {
      problems.push(`sips: ${String(converted.stderr ?? "").trim().split("\n")[0] || `exit ${converted.status}`}`);
    }
  }
  const ok = accepted(path);
  return ok ? { path: ok, reason: null } : { path: null, reason: `${path} was not written` };
}

/**
 * The file a copy left on the clipboard. macOS hands Finder copies over as a
 * file reference, but a screenshot or a "copy image" from a browser carries the
 * bytes instead — so the file branch falls through to the image branch.
 */
export function clipboardFile(env = process.env, run = spawnSync, platform = process.platform) {
  const attempts = clipboardProbes(platform);
  for (const [command, args] of attempts) {
    const result = run(command, args, { encoding: "utf8", timeout: 5000, env });
    if (result.error || result.status !== 0) continue;
    const said = String(result.stdout ?? "").trim();
    if (!said) continue;
    for (const line of said.split("\n").map((item) => item.trim()).filter(Boolean)) {
      // A clip that is a link is not a file — and a «class furl» pointing at a
      // URL comes back as "file ...:https://..." whose POSIX path is "/".
      if (/^https?:\/\//i.test(line)) continue;
      const path = line.startsWith("file://") ? decodeURIComponent(new URL(line).pathname) : line;
      if (path.startsWith("/") || path.startsWith("~")) {
        const expanded = path.startsWith("~") ? join(env.HOME || "", path.slice(1)) : path;
        try {
          // a directory is not something to send; "/" came up in the wild
          if (statSync(expanded).isFile()) return expanded;
        } catch {
          // missing: not a file on the clipboard
        }
      }
    }
  }
  const image = clipboardImage(env, run, platform);
  if (image?.path) return image.path;
  lastClipboardReason = image?.reason ?? null;
  return null;
}

let lastClipboardReason = null;

/** Why the last clipboard read came up empty — for `pp upload --explain`. */
export function clipboardReason() {
  return lastClipboardReason;
}

export function pastedPath(chunk, { exists = (path) => existsSync(path), home = process.env.HOME } = {}) {
  let text = String(chunk ?? "");
  if (!text) return null;
  text = text.replace(/\u001b\[200~/g, "").replace(/\u001b\[201~/g, "");
  text = text.replace(/[\r\n]+$/, "");
  if (!text || /[\u0000-\u001f\u007f]/.test(text)) return null;
  let candidate = text.trim();
  if (
    (candidate.startsWith('"') && candidate.endsWith('"')) ||
    (candidate.startsWith("'") && candidate.endsWith("'"))
  ) {
    candidate = candidate.slice(1, -1);
  }
  // a shell escape (iTerm2 quotes spaces with backslashes) is still a path
  candidate = candidate.replace(/\\(.)/g, "$1");
  if (candidate.startsWith("file://")) {
    try {
      candidate = decodeURIComponent(new URL(candidate).pathname);
    } catch {
      return null;
    }
  }
  if (!candidate.startsWith("/") && !candidate.startsWith("~")) return null;
  const expanded = candidate.startsWith("~") ? join(home || "", candidate.slice(1)) : candidate;
  // existence is the whole test: it separates "a file was dropped" from
  // "somebody typed slashes". A dropped path may contain spaces, quotes, or
  // backslash escapes — all of which are still just a path to a file.
  if (!exists(expanded)) return null;
  return expanded;
}

/**
 * Ask before an upload a key press started. Only macOS can put a dialog on the
 * screen; on other platforms the key press is the consent.
 */
export function confirmUpload(file, { run = spawnSync, platform = process.platform } = {}) {
  if (platform !== "darwin") return true;
  const name = basename(file).replace(/["\\]/g, "");
  const script = `display dialog "Upload ${name}?" buttons {"Cancel", "Upload"} default button "Upload" with title "pp"`;
  const result = run("osascript", ["-e", script], { encoding: "utf8", timeout: 60000 });
  return !result.error && result.status === 0;
}

/** Put text on the clipboard, so the next paste is already the right thing. */
export function writeClipboard(text, env = process.env, run = spawnSync) {
  // pbcopy, not `osascript set the clipboard to "..."`: AppleScript coerces a
  // string that looks like a URL into a «class furl», which then reads back as a
  // file path — the clipboard would contain a "file" called https://...
  const attempts =
    process.platform === "darwin"
      ? [["pbcopy", []]]
      : [
          ["wl-copy", [text]],
          ["xclip", ["-selection", "clipboard", text]],
        ];
  for (const [command, args] of attempts) {
    const result = run(command, args, { encoding: "utf8", timeout: 5000, env, input: command === "pbcopy" ? text : undefined });
    if (!result.error && result.status === 0) return true;
  }
  return false;
}
