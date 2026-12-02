import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { clipboardFile, clipboardImage, clipboardProbes, confirmUpload, pasteText } from "../src/files.js";

function fakeRun(table) {
  return (command, args) => {
    const key = `${command} ${args.join(" ")}`;
    const hit = Object.entries(table).find(([prefix]) => key.startsWith(prefix));
    if (!hit) return { status: 1, stdout: "", stderr: "not found" };
    const value = hit[1];
    return typeof value === "string" ? { status: 0, stdout: value, stderr: "" } : value;
  };
}

test("on macOS the file on the clipboard comes from osascript first", () => {
  // what Finder puts there: a file URL; osascript turns it into a POSIX path
  const dir = mkdtempSync(join(tmpdir(), "pp-clip-"));
  const file = join(dir, "shot.png");
  writeFileSync(file, "x");
  const run = fakeRun({ "osascript ": `${file}\n` });
  assert.equal(clipboardFile({ HOME: dir }, run, "darwin"), file);
  assert.deepEqual(clipboardProbes("darwin")[0][0], "osascript");
});

test("on macOS a plain path from pbpaste works too", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-clip-"));
  const file = join(dir, "a b.png");
  writeFileSync(file, "x");
  // osascript refused (permission), pbpaste has the path as text
  const run = fakeRun({
    "osascript ": { status: 1, stdout: "", stderr: "not authorized" },
    "pbpaste ": `${file}\n`,
  });
  assert.equal(clipboardFile({ HOME: dir }, run, "darwin"), file);
});

test("a path that does not exist is not a file on the clipboard", () => {
  const run = fakeRun({ "osascript ": "/nowhere/missing.png\n" });
  assert.equal(clipboardFile({ HOME: "/tmp" }, run, "darwin"), null);
});

test("on linux wl-paste is asked first, then xclip", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-clip-"));
  const file = join(dir, "x.png");
  writeFileSync(file, "x");
  const run = fakeRun({
    "wl-paste ": { status: 1, stdout: "", stderr: "no display" },
    "xclip -selection clipboard -t text/uri-list -o": `file://${file}\n`,
  });
  assert.equal(clipboardFile({ HOME: dir }, run, "linux"), file);
});

test("a link on the clipboard is not a file (macOS writes URLs as «class furl»)", () => {
  // the bug: `osascript set the clipboard to "https://…"` coerces to a file
  // reference, whose POSIX path is "/" — a directory that exists
  const run = fakeRun({
    "osascript ": "file Macintosh HD:https://image.example/2026/11/30/x.png\n",
    "pbpaste ": "https://image.example/2026/11/30/x.png\n",
  });
  assert.equal(clipboardFile({ HOME: "/tmp" }, run, "darwin"), null);
});

test("a directory is never the file to send", () => {
  const run = fakeRun({ "osascript ": "/\n" });
  assert.equal(clipboardFile({ HOME: "/tmp" }, run, "darwin"), null);
});

test("pasteText returns the clipboard text, minus the trailing newline", () => {
  const run = (command) => (command === "pbpaste" ? { status: 0, stdout: "hello\nworld\n", stderr: "" } : { status: 1, stdout: "", stderr: "" });
  assert.equal(pasteText({ HOME: "/tmp" }, run, "darwin"), "hello\nworld");
  assert.equal(pasteText({ HOME: "/tmp" }, () => ({ status: 0, stdout: "  \n", stderr: "" }), "darwin"), null);
});

test("an image copied as data becomes a temp png (macOS)", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-img-"));
  const png = join(dir, "clip.png");
  writeFileSync(png, "png");
  // no file on the clipboard, but JXA can dump the image data
  const run = (command, args) => {
    if (command === "osascript" && args.includes("JavaScript")) return { status: 0, stdout: `${png}\n`, stderr: "" };
    return { status: 1, stdout: "", stderr: "" };
  };
  assert.equal(clipboardFile({ HOME: dir, TMPDIR: dir }, run, "darwin"), png);
});

test("no image data, no file: null (not an empty string)", () => {
  const run = (command, args) => (args.includes("JavaScript") ? { status: 0, stdout: "none\n", stderr: "" } : { status: 1, stdout: "", stderr: "" });
  assert.equal(clipboardFile({ HOME: "/tmp", TMPDIR: "/tmp" }, run, "darwin"), null);
});

test("an image on the clipboard becomes a file we can upload", () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-clip-"));
  const saved = join(dir, "clip-123.png");
  writeFileSync(saved, "png");
  const env = { HOME: "/home/me", TMPDIR: dir };
  const ran = [];
  const run = (command, args) => {
    ran.push([command, ...args].join(" "));
    if (command === "osascript" && args.includes("JavaScript")) return { status: 0, stdout: `${saved}\n` };
    return { status: 0, stdout: "" };
  };
  // the probe says "no file", so the image branch has to answer
  const wrote = [];
  const path = clipboardFile(env, (command, args, options) => {
    const out = run(command, args, options);
    if (command === "osascript" && args.includes("JavaScript")) wrote.push(out.stdout.trim());
    return out;
  }, "darwin");
  assert.equal(path, saved);
  assert.ok(wrote.length >= 1);
});

test("an image probe that fails says why, instead of pretending there was nothing", () => {
  const image = clipboardImage({ TMPDIR: "/tmp" }, () => ({ status: 0, stdout: "none:types=public.utf8-plain-text\n" }), "darwin");
  assert.equal(image.path, null);
  assert.match(image.reason, /public\.utf8-plain-text/);
});

test("the upload dialog only appears on macOS, and only Upload says yes", () => {
  const never = () => {
    throw new Error("must not run a dialog here");
  };
  assert.equal(confirmUpload("/tmp/shot.png", { platform: "linux", run: never }), true);
  const asked = [];
  const ok = (cmd, args) => {
    asked.push(`${cmd} ${args.join(" ")}`);
    return { status: 0, stdout: "", stderr: "" };
  };
  assert.equal(confirmUpload("/tmp/shot.png", { platform: "darwin", run: ok }), true);
  assert.match(asked[0], /osascript -e display dialog "Upload shot\.png\?"/);
  const cancelled = () => ({ status: 1, stdout: "", stderr: "User canceled." });
  assert.equal(confirmUpload("/tmp/shot.png", { platform: "darwin", run: cancelled }), false);
});
