// Upload a file to an image/file host and hand back the URL.
//
// Two shapes, because every host is different and nobody agrees on anything:
//   upload.command  a shell command with {file} in it that prints the URL
//   upload.url      a multipart POST (field, optional token) whose response
//                   holds the URL at upload.path (dot path) or, when it looks
//                   like plain text, is the URL itself
// Zero dependencies: node's fetch/FormData for POST, sh for the command.

import { spawnSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { basename } from "node:path";
import { shellQuote } from "./config.js";

export class UploadError extends Error {
  constructor(message) {
    super(message);
    this.name = "UploadError";
  }
}

/** Walk `data.url` style paths; returns undefined when the path is not there. */
export function pickPath(value, path) {
  if (!path) return undefined;
  let current = value;
  for (const part of String(path).split(".").filter(Boolean)) {
    if (current === null || typeof current !== "object") return undefined;
    current = current[part];
  }
  return current;
}

/** The first thing that looks like an http(s) URL in `value`. */
export function findUrl(value) {
  if (typeof value === "string") {
    const hit = value.match(/https?:\/\/[^\s"'<>]+/);
    return hit ? hit[0] : undefined;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findUrl(item);
      if (found) return found;
    }
    return undefined;
  }
  if (value && typeof value === "object") {
    // hosts disagree on which key wins; try the usual suspects first
    const ordered = ["url", "link", "src", "image", "location", "result", "data", "files", "file"];
    for (const key of ordered) {
      if (key in value) {
        const found = findUrl(value[key]);
        if (found) return found;
      }
    }
    for (const item of Object.values(value)) {
      const found = findUrl(item);
      if (found) return found;
    }
  }
  return undefined;
}

/** The `upload:` block from a config, or null when the host is not configured. */
export function uploadSettings(config) {
  const raw = config?.upload;
  if (!raw || typeof raw !== "object") return null;
  const settings = {
    command: raw.command ? String(raw.command) : null,
    url: raw.url ? String(raw.url) : null,
    field: raw.field ? String(raw.field) : "file",
    token: raw.token ? String(raw.token) : null,
    header: raw.header ? String(raw.header) : "Authorization",
    path: raw.path ? String(raw.path) : null,
    json: raw.json ? String(raw.json) : null,
    timeout: Number(raw.timeout) > 0 ? Number(raw.timeout) : 60000,
    public: raw.public !== false,
  };
  return settings.command || settings.url ? settings : null;
}

/**
 * Upload `file` and return the URL the host gave back.
 *
 * `options.run` lets a test supply the shell; `options.fetch` the HTTP client.
 */
export async function uploadFile(file, settings, options = {}) {
  if (!settings) throw new UploadError("no upload host configured — add `upload:` to the config");
  try {
    if (!statSync(file).isFile()) throw new Error("not a file");
  } catch {
    throw new UploadError(`${file} is not a file`);
  }
  if (settings.command) {
    const run = options.run ?? spawnSync;
    const command = settings.command.split("{file}").join(shellQuote(file));
    const result = run("sh", ["-c", command], { encoding: "utf8", timeout: settings.timeout });
    if (result.error) throw new UploadError(`the upload command failed: ${result.error.message}`);
    if (result.status !== 0) {
      const said = String(result.stderr ?? "").trim().split("\n")[0];
      throw new UploadError(`the upload command exited ${result.status}${said ? `: ${said}` : ""}`);
    }
    const url = findUrl(String(result.stdout ?? "")) ?? findUrl(String(result.stderr ?? ""));
    if (!url) throw new UploadError("the upload command printed no URL");
    return { url, bytes: statSync(file).size, file };
  }
  const doFetch = options.fetch ?? globalThis.fetch;
  if (settings.json) {
    // PicList and PicGo speak {"list":["/path"]}; the template keeps that shape
    // in the config, so spaces and quotes in the path stay JSON-escaped.
    const body = settings.json.split('"{file}"').join(JSON.stringify(file)).split("{file}").join(JSON.stringify(file).slice(1, -1));
    const headers = { "content-type": "application/json" };
    if (settings.token) headers[settings.header] = settings.token;
    let response;
    try {
      response = await doFetch(settings.url, { method: "POST", body, headers, signal: AbortSignal.timeout(settings.timeout) });
    } catch (error) {
      throw new UploadError(`${settings.url} did not answer: ${error?.message ?? error}`);
    }
    const text = await response.text();
    if (!response.ok) throw new UploadError(`${settings.url} said ${response.status}: ${text.slice(0, 160)}`);
    let parsed = null;
    try {
      parsed = JSON.parse(text);
    } catch {
      // fall through to the text scan
    }
    const url = pickPath(parsed, settings.path) ?? findUrl(parsed) ?? findUrl(text);
    if (!url) throw new UploadError(`${settings.url} answered, but no URL in it: ${text.slice(0, 160)}`);
    return { url, bytes: statSync(file).size, file };
  }
  const form = new FormData();
  const bytes = readFileSync(file);
  form.append(settings.field, new Blob([bytes]), basename(file));
  const headers = {};
  if (settings.token) headers[settings.header] = settings.token;
  let response;
  try {
    response = await doFetch(settings.url, {
      method: "POST",
      body: form,
      headers,
      signal: AbortSignal.timeout(settings.timeout),
    });
  } catch (error) {
    throw new UploadError(`${settings.url} did not answer: ${error?.message ?? error}`);
  }
  const text = await response.text();
  if (!response.ok) throw new UploadError(`${settings.url} said ${response.status}: ${text.slice(0, 120)}`);
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    // hosts that answer with the URL in the body
  }
  const url = pickPath(parsed, settings.path) ?? findUrl(parsed) ?? findUrl(text);
  if (!url) {
    throw new UploadError(
      settings.path
        ? `${settings.url} answered, but nothing at "${settings.path}": ${text.slice(0, 120)}`
        : `${settings.url} answered, but no URL in it: ${text.slice(0, 120)}`,
    );
  }
  return { url, bytes: bytes.length, file };
}
