import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { findUrl, pickPath, uploadFile, uploadSettings } from "../src/upload.js";

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "pp-upload-"));
  const file = join(dir, "shot.png");
  writeFileSync(file, "not really a png");
  return file;
}

test("pickPath walks dot paths and gives up quietly", () => {
  assert.equal(pickPath({ data: { url: "https://a/1.png" } }, "data.url"), "https://a/1.png");
  assert.equal(pickPath({ data: null }, "data.url"), undefined);
  assert.equal(pickPath(null, "data.url"), undefined);
  assert.equal(pickPath({ data: { url: "x" } }, ""), undefined);
});

test("findUrl looks in the places hosts actually put it", () => {
  assert.equal(findUrl({ data: { url: "https://a/1.png" } }), "https://a/1.png");
  assert.equal(findUrl({ result: [{ link: "https://b/2.png" }] }), "https://b/2.png");
  assert.equal(findUrl("uploaded: https://c/3.png ok"), "https://c/3.png");
  assert.equal(findUrl({ nope: "nothing here" }), undefined);
});

test("uploadSettings needs a command or a url, and defaults the rest", () => {
  assert.equal(uploadSettings({}), null);
  assert.equal(uploadSettings({ upload: {} }), null);
  const settings = uploadSettings({ upload: { url: "https://x/up" } });
  assert.equal(settings.field, "file");
  assert.equal(settings.header, "Authorization");
  assert.equal(settings.timeout, 60000);
  assert.equal(uploadSettings({ upload: { command: "echo hi" } }).command, "echo hi");
});

test("a command host prints the URL and gets the file quoted", async () => {
  const file = fixture();
  const seen = [];
  const run = (cmd, argv) => {
    seen.push(argv[1]);
    return { status: 0, stdout: `https://img/abc.png\n`, stderr: "" };
  };
  const shown = await uploadFile(file, uploadSettings({ upload: { command: "uploader {file}" } }), { run });
  assert.equal(shown.url, "https://img/abc.png");
  assert.match(seen[0], /^uploader (?:\x27.*\x27|\S*shot\.png)$/);
});

test("a command that fails says why, instead of pretending", async () => {
  const file = fixture();
  const run = () => ({ status: 2, stdout: "", stderr: "quota exceeded" });
  await assert.rejects(
    () => uploadFile(file, uploadSettings({ upload: { command: "uploader {file}" } }), { run }),
    /exited 2: quota exceeded/,
  );
  const silent = () => ({ status: 0, stdout: "no link here", stderr: "" });
  await assert.rejects(
    () => uploadFile(file, uploadSettings({ upload: { command: "uploader {file}" } }), { run: silent }),
    /printed no URL/,
  );
});

test("a POST host reads the URL from the reply, via path when given", async () => {
  const file = fixture();
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, header: init.headers });
    return { ok: true, status: 200, text: async () => JSON.stringify({ data: { url: "https://sm/1.png" } }) };
  };
  const host = uploadSettings({ upload: { url: "https://sm.ms/api/v2/upload", field: "smfile", token: "abc", path: "data.url" } });
  const shown = await uploadFile(file, host, { fetch });
  assert.equal(shown.url, "https://sm/1.png");
  assert.equal(calls[0].header.Authorization, "abc");
  const broken = async () => ({ ok: false, status: 413, text: async () => "too big" });
  await assert.rejects(() => uploadFile(file, host, { fetch: broken }), /said 413: too big/);
});

test("a file that is not a file is refused before any network", async () => {
  await assert.rejects(() => uploadFile("/tmp/definitely-not-here-pp", uploadSettings({ upload: { command: "true" } })), /is not a file/);
});

test("a JSON body template gets the path escaped, not pasted", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pp-upload-json-"));
  const file = join(dir, "a b\"c.png");
  writeFileSync(file, "bytes");
  let body = null;
  const fetch = async (url, init) => {
    body = { url, sent: init.body, headers: init.headers };
    return { ok: true, status: 200, text: async () => JSON.stringify({ success: true, result: ["https://i.example/abc.png"] }) };
  };
  const host = uploadSettings({ upload: { url: "http://127.0.0.1:36677/upload", json: '{"list":["{file}"]}', path: "result.0" } });
  const shown = await uploadFile(file, host, { fetch });
  assert.equal(shown.url, "https://i.example/abc.png");
  assert.equal(body.headers["content-type"], "application/json");
  assert.deepEqual(JSON.parse(body.sent), { list: [file] }, "the JSON stays valid whatever the path contains");
});
