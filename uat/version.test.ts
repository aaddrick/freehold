// The running version: --version, and what freehold tells MCP servers.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { World, fakeApi, waitGone, uniqueTag, sleep } from "./harness/index.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const tsxLoader = pathToFileURL(path.join(here, "../node_modules/tsx/dist/loader.mjs")).href;
const clientServer = path.join(here, "harness/mcp-client-server.ts");
// The version of the build under test is the one in its package.json.
const version: string = JSON.parse(fs.readFileSync(path.join(here, "../package.json"), "utf8")).version;

test("cli-version: --version prints the running version on stdout and exits 0", { timeout: 60_000 }, async () => {
  const w = new World();
  const r = await w.run(["--version"]);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout, `${version}\n`);
  const sessions = path.join(w.freeholdHome, "sessions");
  assert.ok(!fs.existsSync(sessions) || fs.readdirSync(sessions).length === 0, "no session is started");
});

test("cli-version: --help lists --version", { timeout: 60_000 }, async () => {
  const r = await new World().run(["--help"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /--version/);
});

test("cli-version: MCP servers are told the running version", { timeout: 60_000 }, async () => {
  const w = new World();
  const tag = uniqueTag("mcp-client");
  const report = path.join(w.freeholdHome, "client.json");
  w.configure({ mcp_servers: { who: { command: process.execPath, args: ["--import", tsxLoader, clientServer, tag], env: { MCP_CLIENT_REPORT: report } } } });
  const api = await fakeApi(() => [{ type: "text", text: "ok" }]);
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    for (let i = 0; i < 50 && !fs.existsSync(report); i++) await sleep(100);
    assert.deepEqual(JSON.parse(fs.readFileSync(report, "utf8")), { name: "freehold", version });
  } finally {
    await api.close();
    await waitGone(tag);
  }
});
