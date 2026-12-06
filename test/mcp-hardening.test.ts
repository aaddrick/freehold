import { test } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { fakeClient, text, tmpHome } from "./helpers.js";

const home = tmpHome();
const { Agent } = await import("../src/agent.js");
const { DEFAULT_CONFIG } = await import("../src/config.js");
const { createSession } = await import("../src/session.js");
const { McpManager, mcpToolName, normalizeInputSchema } = await import("../src/mcp.js");
const { mcpSummary, statusLine } = await import("../src/ui/startup.js");

const here = path.dirname(fileURLToPath(import.meta.url));
const tsx = path.resolve(here, "../node_modules/.bin/tsx");
const messy = path.join(here, "fixtures/mcp-messy-server.ts");
const long = "x".repeat(70);

test("mcpToolName is stable, valid, and only hashes names that lose information", () => {
  assert.equal(mcpToolName("calc", "add"), "mcp__calc__add");
  const dotted = mcpToolName("s", "a.b");
  assert.match(dotted, /^mcp__s__a_b_[0-9a-f]{8}$/);
  assert.notEqual(dotted, mcpToolName("s", "a_b"));
  assert.equal(dotted, mcpToolName("s", "a.b"), "same input, same name");
  const l1 = mcpToolName("s", `${long}1`);
  const l2 = mcpToolName("s", `${long}2`);
  assert.notEqual(l1, l2);
  for (const n of [dotted, l1, l2]) assert.match(n, /^[a-zA-Z0-9_-]{1,64}$/);
});

test("input schemas are normalized or rejected with a reason", () => {
  assert.deepEqual(normalizeInputSchema(undefined), { schema: { type: "object", properties: {} } });
  assert.deepEqual(normalizeInputSchema({ properties: { a: {} } }), { schema: { type: "object", properties: { a: {} } } });
  assert.deepEqual(normalizeInputSchema({ type: ["object", "null"], properties: null, required: null }), { schema: { type: "object" } });
  const kept = { type: "object", properties: { a: { type: "string" } }, required: ["a"], additionalProperties: false };
  assert.deepEqual(normalizeInputSchema(kept), { schema: kept });
  for (const bad of [{ type: "string" }, [], "x", { type: "object", properties: [] }, { type: "object", required: "a" }, { type: "object", n: 1n }]) {
    assert.ok("error" in normalizeInputSchema(bad), JSON.stringify(bad, (_, v) => (typeof v === "bigint" ? `${v}n` : v)));
  }
});

test("top-level allOf is merged into one object", () => {
  const r = normalizeInputSchema({
    type: "object",
    properties: { a: { type: "string" } },
    allOf: [
      { properties: { b: { type: "number" } }, required: ["b"] },
      { type: "object", properties: { a: { maxLength: 3 }, c: { $ref: "#/$defs/C" } }, required: ["a"] },
    ],
    $defs: { C: { type: "string" } },
  });
  assert.deepEqual(r, {
    schema: {
      type: "object",
      properties: { a: { allOf: [{ type: "string" }, { maxLength: 3 }] }, b: { type: "number" }, c: { $ref: "#/$defs/C" } },
      required: ["b", "a"],
      $defs: { C: { type: "string" } },
    },
  });
});

test("top-level anyOf/oneOf is flattened and the alternatives are described", () => {
  const branches = [
    { type: "object", properties: { kind: { const: "id" }, id: { type: "number" } }, required: ["kind", "id"] },
    { $ref: "#/definitions/ByName" },
  ];
  const definitions = { ByName: { type: "object", properties: { kind: { const: "name" }, name: { type: "string" } }, required: ["kind", "name"] } };
  const any = normalizeInputSchema({ anyOf: branches, definitions }) as any;
  assert.deepEqual(any.schema, {
    type: "object",
    properties: { kind: { anyOf: [{ const: "id" }, { const: "name" }] }, id: { type: "number" }, name: { type: "string" } },
    required: ["kind"],
    definitions,
  });
  assert.equal(any.note, "Input must match at least one of these alternatives: (1) required: kind, id; (2) required: kind, name.");
  const one = normalizeInputSchema({ type: "object", oneOf: [{ properties: { x: {} } }, { properties: { y: {} }, required: ["y"] }] }) as any;
  assert.deepEqual(one.schema, { type: "object", properties: { x: {}, y: {} } });
  assert.match(one.note, /exactly one of these alternatives: \(1\) no required keys; \(2\) required: y\./);
  for (const k of ["allOf", "anyOf", "oneOf"]) assert.ok(!(k in any.schema) && !(k in one.schema));
});

test("a non-object branch or an unresolvable $ref makes the schema unusable", () => {
  assert.match((normalizeInputSchema({ anyOf: [{ type: "object" }, { type: "string" }] }) as any).error, /anyOf branch 2 has type "string"/);
  assert.match((normalizeInputSchema({ allOf: [true] }) as any).error, /allOf branch 1 is not an object schema/);
  assert.match((normalizeInputSchema({ oneOf: [{ $ref: "https://x/y" }] }) as any).error, /can't be resolved/);
  assert.match((normalizeInputSchema({ anyOf: [] }) as any).error, /not a non-empty list/);
});

test("colliding MCP tools get unique names and dispatch to the right tool; bad schemas are skipped", { timeout: 30_000 }, async () => {
  const mcp = new McpManager({
    messy: { command: tsx, args: [messy] },
    // "mcp__a__b__c" both ways unless the manager tells them apart
    a: { command: tsx, args: [messy, "b__c"] },
    a__b: { command: tsx, args: [messy, "c"] },
  });
  const status = await mcp.connect({ cwd: home });
  try {
    assert.deepEqual(status.map((s) => s.state), ["connected", "connected", "connected"]);
    const st = status.find((s) => s.name === "messy")!;
    assert.deepEqual(st.tools, ["a.b", "a_b", `${long}1`, `${long}2`, "no_type", "no_schema", "union"]);
    assert.equal(st.warnings?.length, 3);
    assert.match(st.warnings![0]!, /skipped tool "bad_type": input schema has type "string", not "object"/);
    assert.match(st.warnings![1]!, /skipped tool "bad_props": .*properties/);
    assert.match(st.warnings![2]!, /skipped tool "bad_union": input schema oneOf branch 2 has type "string"/);
    assert.match(statusLine(st, { nameWidth: 5, frame: 0, now: 0, timeoutMs: 0, color: false }), /7 tools .* ⚠ 3 warnings$/);
    const summary = mcpSummary(status)!;
    assert.equal(summary.level, "warn");
    assert.match(summary.text, /⚠ messy: skipped tool "bad_type"/);

    const tools = mcp.tools();
    const names = tools.map((t) => t.name);
    assert.equal(new Set(names).size, names.length, "no duplicate tool names");
    for (const t of tools) {
      assert.match(t.name, /^[a-zA-Z0-9_-]{1,64}$/);
      assert.equal(t.input_schema.type, "object");
      assert.ok(t.description!.length <= 4000);
    }
    assert.ok(names.includes("mcp__messy__a_b"));
    const union = tools.find((t) => t.name === "mcp__messy__union")!;
    assert.deepEqual(union.input_schema, { type: "object", properties: { id: { type: "number" }, name: { type: "string" } } });
    assert.match(union.description!, /by id or by name\nInput must match at least one of these alternatives: \(1\) required: id; \(2\) required: name\.$/);
    assert.match(tools.find((t) => t.name === "mcp__messy__no_schema")!.description!, /… \(truncated\)$/);
    assert.ok(!names.includes("mcp__a__b__c"), "the cross-server clash is hashed on both sides");
    assert.deepEqual(mcp.describe(mcpToolName("messy", "a.b")), { server: "messy", tool: "a.b" });

    // Same config again: same names (resumed sessions keep working).
    const again = new McpManager({ a__b: { command: tsx, args: [messy, "c"] }, a: { command: tsx, args: [messy, "b__c"] }, messy: { command: tsx, args: [messy] } });
    await again.connect({ cwd: home });
    try {
      assert.deepEqual(again.tools().map((t) => t.name), names);
    } finally {
      await again.close();
    }

    const pick = (server: string, tool: string) => names.find((n) => mcp.describe(n)?.server === server && mcp.describe(n)?.tool === tool)!;
    const calls: [string, string][] = [
      ["messy", "a.b"],
      ["messy", "a_b"],
      ["messy", `${long}1`],
      ["messy", `${long}2`],
      ["messy", "no_type"],
      ["messy", "union"],
      ["a", "b__c"],
      ["a__b", "c"],
    ];
    const meta = createSession(home, DEFAULT_CONFIG.model);
    const fake = fakeClient([
      () => ({ content: calls.map(([s, t], i) => ({ type: "tool_use" as const, id: `m${i}`, name: pick(s, t), input: { v: s } })) }),
      () => ({ content: [text("done")] }),
    ]);
    const agent = new Agent(meta, DEFAULT_CONFIG, fake.client, { mcp });
    await agent.runTurn("go");
    const results = agent.messages.flatMap((m: any) => (Array.isArray(m.content) ? m.content.filter((b: any) => b.type === "tool_result") : []));
    assert.deepEqual(
      results.map((r: any) => r.content[0].text),
      calls.map(([s, t]) => `${t}:${JSON.stringify({ v: s })}`),
    );
    assert.ok(results.every((r: any) => r.is_error === false));
    assert.equal(new Set((fake.requests[0] as any).tools.map((t: any) => t.name)).size, (fake.requests[0] as any).tools.length);
  } finally {
    await mcp.close();
  }
});
