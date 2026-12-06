#!/usr/bin/env node
import React from "react";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { render } from "ink";
import { Agent, formatDuration, meterText, sdkClient, type AgentEvent } from "./agent.js";
import { EFFORTS, loadConfig, type Config, type Effort } from "./config.js";
import { createSession, listSessions, loadMeta, type SessionMeta } from "./session.js";
import { App } from "./ui/App.js";

const USAGE = `freehold — a FreeHand-style terminal coding agent

Usage
  freehold                    start a session in the current folder
  freehold -c                 continue the most recent session here
  freehold --resume ID        resume a session by id
  freehold -p "task"          headless: activity to stderr, final reply to stdout
  freehold -p -               read the task from stdin (e.g. git diff | freehold -p -)
  freehold -p "task" --json   headless, JSONL events on stdout
  freehold sessions [--all]   list sessions

Options
  -m, --model ID              model (default claude-opus-5-5)
  -e, --effort LEVEL          ${EFFORTS.join("|")}
  -C, --cwd DIR               working folder
  --max-turns N               stop after N model calls (headless default 1000)
  --max-cost USD              stop when the session costs this much
  -h, --help

Credentials: ant auth login (or set ANTHROPIC_API_KEY). Data lives in ~/.freehold (FREEHOLD_HOME).`;

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

async function main(): Promise<number> {
  let args;
  try {
    args = parseArgs({
      allowPositionals: true,
      options: {
        print: { type: "string", short: "p" },
        json: { type: "boolean" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string" },
        model: { type: "string", short: "m" },
        effort: { type: "string", short: "e" },
        cwd: { type: "string", short: "C" },
        "max-turns": { type: "string" },
        "max-cost": { type: "string" },
        all: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}\n`);
    return 2;
  }
  const v = args.values;
  if (v.help) {
    process.stdout.write(USAGE + "\n");
    return 0;
  }
  const cwd = fs.realpathSync(v.cwd ?? process.cwd());

  if (args.positionals[0] === "sessions") {
    for (const s of listSessions(v.all ? null : cwd)) {
      process.stdout.write(`${s.id}  ${s.updated.slice(0, 16).replace("T", " ")}  $${s.costUsd.toFixed(2)}  ${s.title || "(untitled)"}${v.all ? `  ${s.cwd}` : ""}\n`);
    }
    return 0;
  }
  if (args.positionals.length) {
    process.stderr.write(`unknown command: ${args.positionals[0]}\n\n${USAGE}\n`);
    return 2;
  }

  const overrides: Partial<Config> = {};
  if (v.model) overrides.model = v.model;
  if (v.effort) {
    if (!EFFORTS.includes(v.effort as Effort)) {
      process.stderr.write(`--effort must be one of ${EFFORTS.join(", ")}\n`);
      return 2;
    }
    overrides.reasoning_effort = v.effort as Effort;
  }
  const headless = v.print !== undefined;
  if (v["max-turns"]) overrides.max_turns = Number(v["max-turns"]);
  else if (headless) overrides.max_turns = 1000;
  if (v["max-cost"]) overrides.max_cost_usd = Number(v["max-cost"]);
  const config = loadConfig(overrides);

  let meta: SessionMeta | null = null;
  if (v.resume) {
    meta = loadMeta(v.resume);
    if (!meta) {
      process.stderr.write(`no session ${v.resume}\n`);
      return 2;
    }
  } else if (v.continue) {
    meta = listSessions(cwd)[0] ?? null;
    if (!meta) process.stderr.write("no earlier session in this folder; starting a new one\n");
  }
  const resumed = !!meta;
  if (meta && !v.model && meta.model) config.model = meta.model;
  meta ??= createSession(cwd, config.model);
  const agent = new Agent(meta, config, sdkClient());

  if (headless) {
    let task = v.print!;
    if (task === "-") task = await readStdin();
    if (!task.trim()) {
      process.stderr.write("empty task\n");
      return 2;
    }
    return runHeadless(agent, task, !!v.json);
  }

  if (!process.stdin.isTTY) {
    process.stderr.write("interactive mode needs a terminal; use -p for headless runs\n");
    return 2;
  }
  const app = render(<App initial={agent} resumed={resumed} makeClient={sdkClient} />, { exitOnCtrlC: false });
  await app.waitUntilExit();
  process.stdout.write(`\nsession ${agent.meta.id} · resume with: freehold --resume ${agent.meta.id}\n`);
  return 0;
}

async function runHeadless(agent: Agent, task: string, json: boolean): Promise<number> {
  const out = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  const err = (s: string) => process.stderr.write(s + "\n");
  let finalText = "";
  if (json) out({ type: "session", version: 1, id: agent.meta.id, cwd: agent.meta.cwd, model: agent.config.model });
  agent.on((e: AgentEvent) => {
    if (json) {
      out(e);
      return;
    }
    switch (e.type) {
      case "text_done":
        finalText = e.text;
        break;
      case "tool_start":
        err(`● ${e.description}`);
        break;
      case "tool_end":
        if (e.result.exitCode !== 0) err(`  ✗ exit ${e.result.exitCode}`);
        break;
      case "context_edit":
        err(`✎ context edited (${e.note})`);
        break;
      case "meter":
        err(`  ${meterText(e.meter)}`);
        break;
      case "retry":
        err(`! retry ${e.attempt}: ${e.error}`);
        break;
      case "notice":
        err(`${e.level === "error" ? "✗" : "!"} ${e.text}`);
        break;
    }
    if (e.type === "text_done") finalText = e.text;
  });
  const onSig = () => agent.stop();
  process.once("SIGINT", onSig);
  const end = await agent.runTurn(task);
  process.off("SIGINT", onSig);
  if (json) {
    out({ type: "result", reason: end.reason, text: finalText, meter: agent.meter() });
  } else {
    if (finalText) process.stdout.write(finalText.replace(/\s*$/, "\n"));
    err(`done (${end.reason}) in ${formatDuration(agent.meter().elapsedMs)} · session ${agent.meta.id}`);
  }
  if (end.reason === "aborted") return 130;
  return end.reason === "done" ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    process.stderr.write(`${e?.stack ?? e}\n`);
    process.exit(2);
  },
);
