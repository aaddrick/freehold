// Release npm trust: the check the Release workflow runs before `npm publish`,
// against a local stand-in for both GitHub's OIDC token endpoint and the npm
// registry's token exchange.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "../scripts/release.mjs");

const REQUEST_TOKEN = "actions-request-token";
const ID_TOKEN = "github-id-token";
const NPM_TOKEN = "npm_short-lived-publish-token";

type Seen = { method: string; url: string; auth?: string }[];

/** A fake GitHub OIDC endpoint and npm registry. `trusted` decides the exchange's answer. */
async function fake(trusted: boolean) {
  const seen: Seen = [];
  const server = http.createServer((req, res) => {
    seen.push({ method: req.method ?? "", url: req.url ?? "", auth: req.headers.authorization });
    const url = new URL(req.url ?? "/", "http://x");
    res.setHeader("content-type", "application/json");
    if (req.method === "GET" && url.pathname === "/oidc") {
      if (req.headers.authorization !== `Bearer ${REQUEST_TOKEN}`) return res.writeHead(401).end("{}");
      return res.end(JSON.stringify({ value: ID_TOKEN }));
    }
    if (req.method === "POST" && url.pathname.startsWith("/-/npm/v1/oidc/token/exchange/package/")) {
      if (req.headers.authorization !== `Bearer ${ID_TOKEN}`) return res.writeHead(401).end(JSON.stringify({ message: "bad id token" }));
      if (!trusted) return res.writeHead(404).end(JSON.stringify({ message: "OIDC token exchange error - package not found" }));
      return res.writeHead(201).end(JSON.stringify({ token: NPM_TOKEN }));
    }
    res.writeHead(404).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, seen, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
}

/** Run `release.mjs trust` as the Release workflow would, against `base`. */
function check(base: string, withIdToken = true): Promise<{ code: number; out: string }> {
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_ACTIONS: "true", npm_config_registry: `${base}/` };
  for (const k of ["ACTIONS_ID_TOKEN_REQUEST_URL", "ACTIONS_ID_TOKEN_REQUEST_TOKEN", "NPM_CONFIG_REGISTRY", "NPM_ID_TOKEN"]) delete env[k];
  if (withIdToken) Object.assign(env, { ACTIONS_ID_TOKEN_REQUEST_URL: `${base}/oidc?api-version=2.0`, ACTIONS_ID_TOKEN_REQUEST_TOKEN: REQUEST_TOKEN });
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [script, "trust"], { cwd: os.tmpdir(), env });
    let out = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (out += d));
    const timer = setTimeout(() => child.kill(), 30_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
  });
}

test("release-npm-trust: a run npm doesn't trust fails before publishing and says why", { timeout: 60_000 }, async () => {
  const f = await fake(false);
  try {
    const r = await check(f.base);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /trusted publishing/i, r.out);
    assert.match(r.out, /@aaddrick\/freehold/, r.out);
    assert.match(r.out, /OIDC token exchange error - package not found/, `says what npm answered\n${r.out}`);
    assert.match(r.out, /release\.yml/, `says how to set it up\n${r.out}`);
    assert.doesNotMatch(r.out, /\n.*\n.*\n/, `one line, so it reads as one annotation\n${r.out}`);
    const exchange = f.seen.find((s) => s.method === "POST");
    assert.ok(exchange, "asked npm");
    assert.equal(exchange.url, "/-/npm/v1/oidc/token/exchange/package/@aaddrick%2ffreehold");
    assert.ok(!f.seen.some((s) => s.method === "PUT"), "didn't try to publish");
  } finally {
    await f.close();
  }
});

test("release-npm-trust: a run with no GitHub identity token says the job needs id-token: write", { timeout: 60_000 }, async () => {
  const f = await fake(true);
  try {
    const r = await check(f.base, false);
    assert.notEqual(r.code, 0, r.out);
    assert.match(r.out, /id-token: write/, r.out);
    assert.equal(f.seen.length, 0, "asked nobody");
  } finally {
    await f.close();
  }
});

test("release-npm-trust: a run npm trusts passes the check without printing npm's token", { timeout: 60_000 }, async () => {
  const f = await fake(true);
  try {
    const r = await check(f.base);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /@aaddrick\/freehold/, r.out);
    assert.ok(!r.out.includes(NPM_TOKEN), `doesn't print npm's token\n${r.out}`);
    assert.ok(!r.out.includes(ID_TOKEN), `doesn't print GitHub's token\n${r.out}`);
    const oidc = f.seen.find((s) => s.method === "GET");
    assert.ok(oidc, "asked GitHub for an identity token");
    assert.equal(new URL(oidc.url, "http://x").searchParams.get("audience"), "npm:127.0.0.1", "for the registry's audience");
  } finally {
    await f.close();
  }
});
