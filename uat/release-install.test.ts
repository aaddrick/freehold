// Release install check: what the Release workflow runs after `npm publish`,
// with the real npm against a local stand-in for the npm registry. Like the
// real one, the stand-in tells clients to cache package metadata for five
// minutes, and it can hold a new version back for a while after publishing.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "../scripts/release.mjs");
const NAME = "@aaddrick/freehold";

/** A package tarball whose `freehold` prints `prints` for --version. */
function tarball(dir: string, version: string, prints: string): Buffer {
  const pkg = path.join(dir, `pkg-${version}`, "package");
  fs.mkdirSync(pkg, { recursive: true });
  fs.writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ name: NAME, version, bin: { freehold: "cli.js" } }));
  fs.writeFileSync(path.join(pkg, "cli.js"), `#!/usr/bin/env node\nif (process.argv[2] === "--version") console.log(${JSON.stringify(prints)});\n`, { mode: 0o755 });
  const out = path.join(dir, `pkg-${version}.tgz`);
  execFileSync("tar", ["-czf", out, "-C", path.dirname(pkg), "package"]);
  return fs.readFileSync(out);
}

/**
 * A fake npm registry with 0.1.0 published and `version` just published. The
 * new version shows up in the metadata only from the `hideFor`+1-th request on
 * (Infinity: never), and its `freehold --version` prints `prints`.
 */
async function registry(dir: string, version: string, opts: { hideFor: number; prints?: string }) {
  const tgz = { "0.1.0": tarball(dir, "0.1.0", "0.1.0"), [version]: tarball(dir, version, opts.prints ?? version) };
  let metadataRequests = 0;
  const server = http.createServer((req, res) => {
    const url = decodeURIComponent(req.url ?? "/");
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    if (url === `/${NAME}`) {
      metadataRequests++;
      const shown = Object.keys(tgz).filter((v) => v !== version || metadataRequests > opts.hideFor);
      const versions = Object.fromEntries(
        shown.map((v) => [v, { name: NAME, version: v, bin: { freehold: "cli.js" }, dist: { tarball: `${base}/${NAME}/-/freehold-${v}.tgz` } }]),
      );
      const latest = shown[shown.length - 1];
      res.writeHead(200, { "content-type": "application/json", "cache-control": "public, max-age=300", etag: `"${metadataRequests}"` });
      return res.end(JSON.stringify({ name: NAME, "dist-tags": { latest }, versions }));
    }
    const m = url.match(/\/-\/freehold-(.+)\.tgz$/);
    if (m && tgz[m[1]]) {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      return res.end(tgz[m[1]]);
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "Not found" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  return { base, requests: () => metadataRequests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** An npm environment of its own: its own cache and config, against `base`. */
function npmEnv(dir: string, base: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const k of Object.keys(env)) if (/^npm_/i.test(k)) delete env[k];
  fs.writeFileSync(path.join(dir, "npmrc"), "");
  return { ...env, npm_config_registry: base, npm_config_cache: path.join(dir, "npm-cache"), npm_config_userconfig: path.join(dir, "npmrc"), npm_config_update_notifier: "false" };
}

/** Run `release.mjs installed VERSION` as the workflow would, after the publish step asked npm about the version. */
async function check(base: string, version: string, waitSeconds: number): Promise<{ code: number; out: string }> {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "freehold-install-")));
  const env = npmEnv(dir, base);
  // The publish step's `npm view`, before publishing, leaves the metadata
  // without the new version in npm's cache.
  // (Not execFileSync: the fake registry runs in this process.)
  await new Promise((resolve) => spawn("npm", ["view", `${NAME}@${version}`, "version"], { cwd: dir, env, stdio: "ignore" }).on("close", resolve));
  Object.assign(env, { RELEASE_INSTALL_WAIT: String(waitSeconds), RELEASE_INSTALL_EVERY: "1" });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "installed", version], { cwd: dir, env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      fs.rmSync(dir, { recursive: true, force: true });
      resolve({ code: code ?? 1, out });
    });
  });
}

test("release-install-check: a version npm can't install for a while is checked once it can, in the same run", { timeout: 150_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-registry-"));
  const r = await registry(dir, "0.2.0", { hideFor: 4 });
  try {
    const res = await check(r.base, "0.2.0", 90);
    assert.equal(res.code, 0, res.out);
    assert.ok(r.requests() > 4, `kept asking npm, ${r.requests()} metadata requests\n${res.out}`);
    const failures = res.out.split("\n").filter((l) => /0\.2\.0/.test(l) && /ETARGET|No matching version/i.test(l));
    assert.ok(failures.length >= 2, `each failed attempt says why, with npm's answer\n${res.out}`);
    assert.match(res.out.trim().split("\n").at(-1) ?? "", /0\.2\.0/, `ends saying the version installed and runs\n${res.out}`);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("release-install-check: a version that never becomes installable fails saying what npm answered", { timeout: 150_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-registry-"));
  const r = await registry(dir, "0.2.0", { hideFor: Infinity });
  try {
    const res = await check(r.base, "0.2.0", 4);
    assert.notEqual(res.code, 0, res.out);
    const last = res.out.trim().split("\n").at(-1) ?? "";
    assert.match(last, /0\.2\.0/, `the last line says which version\n${res.out}`);
    assert.match(last, /ETARGET|No matching version/i, `and what npm answered\n${res.out}`);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("release-install-check: a published version that doesn't report its version fails saying so", { timeout: 150_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "freehold-registry-"));
  const r = await registry(dir, "0.2.0", { hideFor: 0, prints: "0.0.0-development" });
  try {
    const res = await check(r.base, "0.2.0", 30);
    assert.notEqual(res.code, 0, res.out);
    const last = res.out.trim().split("\n").at(-1) ?? "";
    assert.match(last, /0\.0\.0-development/, `says what it reported\n${res.out}`);
    assert.match(last, /0\.2\.0/, `and what it should have\n${res.out}`);
  } finally {
    await r.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
