// MCP servers' tools as the model sees them: names, schemas, startup in
// headless runs, per-server settings, and the tool list staying fixed.
// Servers are real processes: harness/mcp-server.ts (tools add and fail) and
// harness/mcp-raw-server.ts (serves whatever tools a test gives it); servers
// reached over HTTP run in the test process (harness/mcp-http-server.ts).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { World, fakeApi, noPty, pidsWith, sleep, uniqueTag, waitGone, type Block } from "./harness/index.js";
import { mcpHttpServer } from "./harness/mcp-http-server.js";

const PROMPT = "Ask for a change"; // the input placeholder

const here = path.dirname(fileURLToPath(import.meta.url));
const tsxLoader = pathToFileURL(path.join(here, "../node_modules/tsx/dist/loader.mjs")).href;
const addServer = path.join(here, "harness/mcp-server.ts");
const rawServer = path.join(here, "harness/mcp-raw-server.ts");

/** A server config that runs a fixture; `tag` marks its process. */
const server = (fixture: string, tag: string, env: Record<string, string> = {}, more: Record<string, unknown> = {}) => ({
  command: process.execPath,
  args: ["--import", tsxLoader, fixture, tag],
  env,
  ...more,
});
/** The fake server with tools add and fail. */
const calc = (tag: string, env: Record<string, string> = {}, more: Record<string, unknown> = {}) => server(addServer, tag, env, more);
/** The raw server, serving `tools` verbatim. */
const raw = (tag: string, tools: unknown[], env: Record<string, string> = {}, more: Record<string, unknown> = {}) =>
  server(rawServer, tag, { MCP_TOOLS: JSON.stringify(tools), ...env }, more);

const obj = (properties: Record<string, unknown> = {}, required?: string[]) => ({ type: "object", properties, ...(required ? { required } : {}) });

const say = (text: string): Block[] => [{ type: "text", text }];
const call = (req: any, name: string, input: unknown): Block => ({ type: "tool_use", id: `t${req.messages.length}`, name, input });

/** A model scripted call by call: `steps[i]` answers the i-th request; past the end it says "done". */
function scripted(steps: ((req: any) => Block[] | Promise<Block[]>)[]) {
  let n = 0;
  return (req: any) => (steps[n++] ?? (() => say("done")))(req);
}

/** The tool result the model was sent last, as text. */
function lastResult(req: any): string {
  const b = req.messages.at(-1).content.find((x: any) => x.type === "tool_result");
  assert.ok(b, "the last message carries a tool result");
  return typeof b.content === "string" ? b.content : b.content.map((c: any) => c.text ?? "").join("\n");
}

const toolNames = (req: any): string[] => req.tools.map((t: any) => t.name);
const toolNamed = (req: any, name: string) => req.tools.find((t: any) => t.name === name);

/** Waits for a file a server writes at startup and parses it. */
async function readReport(file: string): Promise<{ cwd: string; env: Record<string, string | null> }> {
  for (let i = 0; i < 100 && !fs.existsSync(file); i++) await sleep(100);
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

// ---- mcp-tools -------------------------------------------------------------

test("mcp-tools: a server's tools are offered as mcp__<server>__<tool> next to bash, and a call returns the server's result", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { calc: calc(tag) } });
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [call(r, "mcp__calc__add", { a: 20, b: 22 })],
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "add"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__calc__add", "mcp__calc__fail"]);
    assert.equal(result.trim(), "42");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a headless run waits for every server before the first model call, with a line per server", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { fast: calc(tag), slow: calc(tag, { MCP_TEST_DELAY_MS: "3000" }) } });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__fast__add", "mcp__fast__fail", "mcp__slow__add", "mcp__slow__fail"]);
    assert.match(r.stderr, /✓ fast\s+2 tools/);
    assert.match(r.stderr, /✓ slow\s+2 tools/);
    assert.ok(r.stderr.indexOf("✓ slow") < r.stderr.indexOf("done ("), "the server lines come before the turn ends");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a server that never answers is reported as failed after about 20 s, and the run goes on", { timeout: 90_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const stuckTag = uniqueTag("uat-mcp-stuck");
  const w = new World();
  w.configure({ mcp_servers: { fast: calc(tag), stuck: calc(stuckTag, { MCP_TEST_DELAY_MS: "600000" }) } });
  let result = "";
  let firstCallAt = 0;
  const api = await fakeApi(
    scripted([
      (r) => {
        firstCallAt = Date.now();
        return [call(r, "mcp__fast__add", { a: 2, b: 3 })];
      },
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const started = Date.now();
    const r = await w.run(["-p", "add"], { env: { ANTHROPIC_BASE_URL: api.url }, timeoutMs: 80_000 });
    assert.equal(r.code, 0, r.stderr);
    const waited = (firstCallAt - started) / 1000;
    assert.ok(waited >= 18 && waited < 45, `the first model call came ${waited.toFixed(1)}s after the start`);
    assert.match(r.stderr, /✗ stuck\s+.*20\s?s/);
    assert.match(r.stderr, /✓ fast\s+2 tools/);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__fast__add", "mcp__fast__fail"]);
    assert.equal(result.trim(), "5");
  } finally {
    await api.close();
    await waitGone(tag);
    // Not promised by the docs: the timed-out server may outlive the run (it never reads its stdin).
    for (const pid of await pidsWith(stuckTag)) process.kill(pid, "SIGKILL");
  }
});

test("mcp-tools: --no-mcp doesn't start the configured servers", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { calc: calc(tag) } });
  let running: number[] = [];
  const api = await fakeApi(async () => {
    running = await pidsWith(tag);
    return say("ok");
  });
  try {
    const r = await w.run(["-p", "hello", "--no-mcp"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(toolNames(api.requests[0]), ["bash"]);
    assert.deepEqual(running, [], "no server process during the turn");
    assert.doesNotMatch(r.stderr, /calc/);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a server that fails to start is reported with its last stderr line and skipped; the others work", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { broken: calc(tag, { MCP_TEST_FAIL: "boom: no token" }), fast: calc(tag) } });
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [call(r, "mcp__fast__add", { a: 1, b: 2 })],
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "add"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /✗ broken\s+.*boom: no token/);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__fast__add", "mcp__fast__fail"]);
    assert.equal(result.trim(), "3");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a server with \"disabled\": true isn't started", { timeout: 60_000 }, async () => {
  const offTag = uniqueTag("uat-mcp-off");
  const onTag = uniqueTag("uat-mcp-on");
  const w = new World();
  w.configure({ mcp_servers: { off: calc(offTag, {}, { disabled: true }), on: calc(onTag) } });
  let running: number[] = [];
  const api = await fakeApi(async () => {
    running = await pidsWith(offTag);
    return say("ok");
  });
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__on__add", "mcp__on__fail"]);
    assert.deepEqual(running, [], "the disabled server isn't running");
  } finally {
    await api.close();
    await waitGone(offTag);
    await waitGone(onTag);
  }
});

test("mcp-tools: ${VAR} in a server's env is read from the environment", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  const report = path.join(w.freeholdHome, "report.json");
  w.configure({ mcp_servers: { raw: raw(tag, [], { MCP_REPORT: report, MCP_REPORT_VARS: "THE_TOKEN", THE_TOKEN: "token-${UAT_SECRET}" }) } });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url, UAT_SECRET: "s3cret" } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await readReport(report)).env.THE_TOKEN, "token-s3cret");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a stdio server runs in the session's folder unless it sets cwd", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  const elsewhere = fs.realpathSync(fs.mkdtempSync(path.join(w.freeholdHome, "elsewhere-")));
  const hereReport = path.join(w.freeholdHome, "here.json");
  const thereReport = path.join(w.freeholdHome, "there.json");
  w.configure({
    mcp_servers: {
      here: raw(tag, [], { MCP_REPORT: hereReport }),
      there: raw(tag, [], { MCP_REPORT: thereReport }, { cwd: elsewhere }),
    },
  });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal((await readReport(hereReport)).cwd, w.cwd);
    assert.equal((await readReport(thereReport)).cwd, elsewhere);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tools: a stdio server's stderr goes to ~/.freehold/mcp-logs/<server>.log", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { chatty: raw(tag, [], { MCP_STDERR: `a line for the log ${tag}` }) } });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const log = path.join(w.freeholdHome, "mcp-logs", "chatty.log");
    let text = "";
    for (let i = 0; i < 50 && !text.includes(tag); i++) {
      text = fs.existsSync(log) ? fs.readFileSync(log, "utf8") : "";
      if (!text.includes(tag)) await sleep(100);
    }
    assert.match(text, new RegExp(`a line for the log ${tag}`));
    assert.doesNotMatch(r.stderr, new RegExp(`a line for the log`), "not mixed into freehold's own output");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

// ---- mcp-tool-names --------------------------------------------------------

test("mcp-tool-names: a name that fits is kept as is; others are cut to [a-zA-Z0-9_-] and 64 characters with a hash", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const long = "t".repeat(100);
  const w = new World();
  w.configure({ mcp_servers: { raw: raw(tag, [{ name: "plain_name-1", inputSchema: obj() }, { name: "has.dot", inputSchema: obj() }, { name: long, inputSchema: obj() }]) } });
  const results: string[] = [];
  const api = await fakeApi(
    scripted([
      (r) => {
        const dotted = toolNames(r).find((n) => n.startsWith("mcp__raw__has_dot"))!;
        return [call(r, dotted, {})];
      },
      (r) => {
        results.push(lastResult(r));
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const names = toolNames(api.requests[0]);
    assert.equal(names.length, 4, names.join(", "));
    assert.ok(names.includes("mcp__raw__plain_name-1"), names.join(", "));
    const dotted = names.find((n) => n.startsWith("mcp__raw__has_dot"));
    assert.match(dotted ?? "", /^mcp__raw__has_dot_[0-9a-f]{8}$/);
    const cut = names.find((n) => n.startsWith("mcp__raw__ttt"));
    assert.ok(cut, names.join(", "));
    assert.equal(cut.length, 64);
    assert.match(cut, /^mcp__raw__t+_[0-9a-f]{8}$/);
    for (const n of names) assert.match(n, /^[a-zA-Z0-9_-]{1,64}$/);
    assert.match(results[0]!, /called has\.dot with/, "the call reaches the tool under its original name");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tool-names: two tools that would get the same name both get a hash and stay apart", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  // Server "a__b" with tool "c" and server "a" with tool "b__c" are both mcp__a__b__c.
  w.configure({ mcp_servers: { a__b: raw(tag, [{ name: "c", inputSchema: obj() }]), a: raw(tag, [{ name: "b__c", inputSchema: obj() }]) } });
  const results: string[] = [];
  const api = await fakeApi(
    scripted([
      (r) => [call(r, toolNames(r)[1]!, {})],
      (r) => {
        results.push(lastResult(r));
        return [call(r, toolNames(r)[2]!, {})];
      },
      (r) => {
        results.push(lastResult(r));
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const names = toolNames(api.requests[0]).slice(1);
    assert.equal(names.length, 2, names.join(", "));
    assert.notEqual(names[0], names[1]);
    for (const n of names) assert.match(n, /^mcp__a__b__c_[0-9a-f]{8}$/);
    assert.deepEqual(results.map((t) => t.match(/called (\S+) with/)?.[1]).sort(), ["b__c", "c"], "each name reaches its own tool");
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tool-names: names are the same from run to run", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  const tools = [{ name: "has.dot", inputSchema: obj() }, { name: "x".repeat(80), inputSchema: obj() }, { name: "ok", inputSchema: obj() }];
  w.configure({ mcp_servers: { "my server": raw(tag, tools), other: raw(tag, [{ name: "ok", inputSchema: obj() }]) } });
  const api = await fakeApi(() => say("ok"));
  try {
    for (let i = 0; i < 2; i++) {
      const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
      assert.equal(r.code, 0, r.stderr);
    }
    assert.equal(api.requests.length, 2);
    assert.equal(toolNames(api.requests[0]).length, 5);
    assert.deepEqual(toolNames(api.requests[1]), toolNames(api.requests[0]));
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

// ---- mcp-tool-schemas ------------------------------------------------------

test("mcp-tool-schemas: a tool whose schema isn't an object schema is skipped with a warning; the others work", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({
    mcp_servers: {
      raw: raw(tag, [
        { name: "listy", inputSchema: { type: "array", items: { type: "string" } } },
        { name: "good", inputSchema: obj({ x: { type: "string" } }) },
      ]),
    },
  });
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [call(r, "mcp__raw__good", { x: "hi" })],
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__raw__good"]);
    assert.match(r.stderr, /⚠.*listy/);
    assert.match(result, /called good with \{"x":"hi"\}/);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tool-schemas: /mcp shows the warning for a skipped tool", { skip: noPty, timeout: 90_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { raw: raw(tag, [{ name: "listy", inputSchema: { type: "array" } }, { name: "good", inputSchema: obj() }]) } });
  const t = w.term();
  try {
    await t.waitFor("the MCP summary", () => t.frame().includes(PROMPT) && /MCP: 1\/1 servers connected, 1 tool/.test(t.text()));
    const mark = t.raw.length;
    await t.submit("/mcp");
    await t.waitFor("the warning in /mcp", () => /⚠ raw: .*listy/.test(t.text(mark)));
    assert.equal(await t.quit(), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
  }
});

test("mcp-tool-schemas: a missing type is filled in, and a top-level allOf is merged", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({
    mcp_servers: {
      raw: raw(tag, [
        { name: "untyped", inputSchema: { properties: { y: { type: "number" } }, required: ["y"] } },
        { name: "merged", inputSchema: { allOf: [obj({ a: { type: "string" } }, ["a"]), obj({ b: { type: "number" } }, ["b"])] } },
      ]),
    },
  });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const untyped = toolNamed(api.requests[0], "mcp__raw__untyped").input_schema;
    assert.equal(untyped.type, "object");
    assert.deepEqual(untyped.properties, { y: { type: "number" } });
    const merged = toolNamed(api.requests[0], "mcp__raw__merged").input_schema;
    assert.equal(merged.type, "object");
    assert.equal(merged.allOf, undefined);
    assert.deepEqual(merged.properties, { a: { type: "string" }, b: { type: "number" } });
    assert.deepEqual([...merged.required].sort(), ["a", "b"]);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tool-schemas: a top-level anyOf/oneOf becomes one object; only keys every branch requires stay required", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  const branches = [obj({ id: { type: "string" }, path: { type: "string" } }, ["id", "path"]), obj({ url: { type: "string" }, path: { type: "string" } }, ["url", "path"])];
  w.configure({
    mcp_servers: {
      raw: raw(tag, [
        { name: "either", description: "Fetch a thing.", inputSchema: { anyOf: branches } },
        { name: "one", description: "Fetch one thing.", inputSchema: { oneOf: branches } },
      ]),
    },
  });
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [call(r, "mcp__raw__either", { url: "u", path: "p" })],
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    for (const name of ["mcp__raw__either", "mcp__raw__one"]) {
      const tool = toolNamed(api.requests[0], name);
      assert.ok(tool, `${name} is offered`);
      const s = tool.input_schema;
      assert.equal(s.type, "object");
      assert.equal(s.anyOf, undefined);
      assert.equal(s.oneOf, undefined);
      assert.deepEqual(Object.keys(s.properties).sort(), ["id", "path", "url"]);
      assert.deepEqual(s.required, ["path"]);
      // The description lists each alternative's required keys.
      assert.match(tool.description, /id, path/);
      assert.match(tool.description, /url, path/);
    }
    assert.match(result, /called either with \{"url":"u","path":"p"\}/);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

test("mcp-tool-schemas: tool descriptions are capped at 4000 characters", { timeout: 60_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { raw: raw(tag, [{ name: "wordy", description: "w".repeat(10_000), inputSchema: obj() }]) } });
  const api = await fakeApi(() => say("ok"));
  try {
    const r = await w.run(["-p", "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const d = toolNamed(api.requests[0], "mcp__raw__wordy").description;
    assert.ok(d.length <= 4000, `${d.length} characters`);
    assert.ok(d.length > 3000, `the description is kept up to the cap (${d.length} characters)`);
  } finally {
    await api.close();
    await waitGone(tag);
  }
});

// ---- mcp-tools-fixed -------------------------------------------------------

test("mcp-tools-fixed: a server that connects after the first model call isn't added; /mcp says so", { skip: noPty, timeout: 120_000 }, async () => {
  const tag = uniqueTag("uat-mcp");
  const w = new World();
  w.configure({ mcp_servers: { fast: calc(tag), slow: calc(tag, { MCP_TEST_DELAY_MS: "8000" }) } });
  let n = 0;
  const api = await fakeApi(() => say(`reply number ${++n}`));
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("fast connected, slow pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · slow starting…/.test(t.frame()));
    await t.submit("first");
    await t.waitFor("the waiting line", () => /Waiting for MCP servers: slow/.test(t.frame()));
    t.send("\x1b");
    await t.waitFor("the first reply", () => t.text().includes("reply number 1"));
    assert.deepEqual(toolNames(api.requests[0]), ["bash", "mcp__fast__add", "mcp__fast__fail"]);

    // The slow server finishes starting, but stays out of the session.
    await t.waitFor("slow connected late", () => /slow: connected after the tool list was fixed/.test(t.text()), 60_000);
    await t.submit("second");
    await t.waitFor("the second reply", () => t.text().includes("reply number 2"));
    assert.deepEqual(toolNames(api.requests[1]), ["bash", "mcp__fast__add", "mcp__fast__fail"]);

    const mark = t.raw.length;
    await t.submit("/mcp");
    await t.waitFor("/mcp on the late server", () => /slow\s+2 tools .*not used this session/.test(t.text(mark)));
    assert.equal(await t.quit(), 0);
    await waitGone(tag);
  } finally {
    await t.kill();
    await api.close();
  }
});

// ---- mcp-remote-servers ----------------------------------------------------

/** Runs `-p` against a model that calls mcp__<server>__echo once; returns the run and the tool result. */
async function echoThrough(w: World, server: string, env: Record<string, string> = {}) {
  let result = "";
  const api = await fakeApi(
    scripted([
      (r) => [call(r, `mcp__${server}__echo`, { text: "over the wire" })],
      (r) => {
        result = lastResult(r);
        return say("ok");
      },
    ]),
  );
  try {
    const r = await w.run(["-p", "echo"], { env: { ANTHROPIC_BASE_URL: api.url, ...env } });
    return { r, result, tools: api.requests.length ? toolNames(api.requests[0]) : [] };
  } finally {
    await api.close();
  }
}

test("mcp-remote-servers: a server with a url is reached over streamable HTTP by default, and its tools work", { timeout: 60_000 }, async () => {
  const srv = await mcpHttpServer();
  const w = new World();
  w.configure({ mcp_servers: { remote: { url: srv.url }, typed: { type: "http", url: srv.url } } });
  try {
    const { r, result, tools } = await echoThrough(w, "remote");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(tools, ["bash", "mcp__remote__echo", "mcp__typed__echo"]);
    assert.match(r.stderr, /✓ remote\s+1 tool/);
    assert.match(r.stderr, /✓ typed\s+1 tool/);
    assert.equal(result.trim(), "echo: over the wire");
    assert.ok(srv.requests.some((q) => q.path === "/mcp" && q.method === "POST"), "the server got POSTs at its url");
    assert.ok(!srv.requests.some((q) => q.path === "/sse"), "SSE isn't used");
  } finally {
    await srv.close();
  }
});

test("mcp-remote-servers: a server with type sse is reached over SSE, and its tools work", { timeout: 60_000 }, async () => {
  const srv = await mcpHttpServer();
  const w = new World();
  w.configure({ mcp_servers: { old: { type: "sse", url: srv.sseUrl } } });
  try {
    const { r, result, tools } = await echoThrough(w, "old");
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(tools, ["bash", "mcp__old__echo"]);
    assert.equal(result.trim(), "echo: over the wire");
    assert.ok(srv.requests.some((q) => q.path === "/sse" && q.method === "GET"), "the event stream was opened");
    assert.ok(srv.requests.some((q) => q.path === "/messages" && q.method === "POST"), "messages were posted");
    assert.ok(!srv.requests.some((q) => q.path === "/mcp"), "streamable HTTP isn't used");
  } finally {
    await srv.close();
  }
});

test("mcp-remote-servers: headers are sent with the server's requests, with ${VAR} read from the environment", { timeout: 60_000 }, async () => {
  const http = await mcpHttpServer();
  const sse = await mcpHttpServer();
  const w = new World();
  const headers = { Authorization: "Bearer ${UAT_DOCS_TOKEN}", "X-Uat-Plain": "plain-value" };
  w.configure({ mcp_servers: { docs: { type: "http", url: http.url, headers }, old: { type: "sse", url: sse.sseUrl, headers } } });
  try {
    const { r, result } = await echoThrough(w, "docs", { UAT_DOCS_TOKEN: "tok-123" });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(result.trim(), "echo: over the wire");
    for (const [name, srv] of [["http", http], ["sse", sse]] as const) {
      assert.ok(srv.requests.length > 0, `the ${name} server got requests`);
      for (const q of srv.requests) {
        assert.equal(q.headers.authorization, "Bearer tok-123", `${name} ${q.method} ${q.path}`);
        assert.equal(q.headers["x-uat-plain"], "plain-value", `${name} ${q.method} ${q.path}`);
      }
    }
  } finally {
    await http.close();
    await sse.close();
  }
});

// ---- mcp-resumed-session ---------------------------------------------------

/** The ids of the sessions stored in the world. */
const sessionIds = (w: World): string[] => fs.readdirSync(path.join(w.freeholdHome, "sessions"));

for (const how of ["--resume ID", "-c"] as const) {
  test(`mcp-resumed-session: a session resumed with ${how} connects MCP servers in the background; the first message waits, Esc skips them`, { skip: noPty, timeout: 120_000 }, async () => {
    const tag = uniqueTag("uat-mcp");
    const w = new World();
    let n = 0;
    const api = await fakeApi(() => say(`reply number ${++n}`));
    // An earlier session, made without servers.
    const first = await w.run(["-p", "remember the word walnut"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(first.code, 0, first.stderr);
    const [id] = sessionIds(w);
    assert.ok(id, "the first run stored a session");
    w.mcpServers({ fast: { tag }, stuck: { tag, env: { MCP_TEST_DELAY_MS: "600000" } } });
    const t = w.term(how === "-c" ? ["-c"] : ["--resume", id], { env: { ANTHROPIC_BASE_URL: api.url } });
    try {
      await t.waitFor("the resumed prompt with fast connected, stuck pending", () => t.frame().includes(PROMPT) && /MCP 1\/2 · stuck starting…/.test(t.frame()));
      await t.submit("hello again");
      await t.waitFor("the waiting line", () => /Waiting for MCP servers: stuck starting…/.test(t.frame()));
      await sleep(500);
      assert.equal(api.requests.length, 1, "no model call while waiting");
      t.send("\x1b");
      await t.waitFor("the reply", () => t.text().includes("reply number 2"));
      assert.match(t.text(), /skipped stuck \(still starting\); left out of this session/);
      const req = api.requests[1];
      assert.deepEqual(toolNames(req), ["bash", "mcp__fast__add", "mcp__fast__fail"]);
      assert.match(JSON.stringify(req.messages), /walnut/, "it's the resumed conversation");
      assert.deepEqual(sessionIds(w), [id], "no new session");
      assert.equal(await t.quit(), 0);
      await waitGone(tag);
    } finally {
      await t.kill();
      await api.close();
    }
  });
}
