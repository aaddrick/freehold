#!/usr/bin/env node
import React from "react";
import fs from "node:fs";
import { parseArgs } from "node:util";
import { render } from "ink";
import { Agent, formatDuration, meterText, sdkClient, type AgentEvent, type Extensions } from "./agent.js";
import { Hooks } from "./hooks.js";
import { formatBytes } from "./images.js";
import { McpManager } from "./mcp.js";
import { StartupProgress } from "./ui/startup.js";
import { colorless, noColor } from "./ui/color.js";
import { EFFORTS, loadConfig, type Config, type Effort } from "./config.js";
import { createSession, gitRoot, listSessions, loadMeta, type SessionMeta } from "./session.js";
import { agentExtensionSummary, agentOverrides, discoverAgents, missingServersText, planExtensions, resolveAgent, type AgentDefinition, type ExtensionPlan } from "./agents.js";
import { alive, childCost, exhausted, lineageFromEnv } from "./subagent.js";
import { App } from "./ui/App.js";
import { killAllJobs } from "./jobs.js";
import { allProviders, splitModel } from "./providers.js";
import { VERSION } from "./version.js";

const USAGE = `freehold — a FreeHand-style terminal coding agent

Usage
  freehold                    start a session in the current folder
  freehold -c                 continue the most recent session here
  freehold --resume ID        resume a session by id
  freehold -p "task"          headless: activity to stderr, final reply to stdout
  freehold -p -               read the task from stdin (e.g. git diff | freehold -p -)
  freehold -p -a NAME "task"  headless as an agent definition (options go anywhere)
  freehold -p "task" --json   headless, JSONL events on stdout
  freehold sessions [--all]   list sessions (--subagents to include sub-agent runs)
  freehold agents             list agent definitions

Options
  -m, --model ID              model (default claude-opus-5-5; NAME/model for openai, ollama, ...)
  -e, --effort LEVEL          ${EFFORTS.join("|")}
  -C, --cwd DIR               working folder
  -a, --agent NAME|FILE       run as an agent definition (agents/NAME.md)
  --no-mcp                    don't start the configured MCP servers
  --no-hooks                  don't run the configured hooks
  -q, --quiet                 headless: only errors on stderr (default for sub-agents)
  --max-turns N               stop after N model calls (headless default 1000)
  --max-cost USD              stop when the session costs this much
  -h, --help
  --version                   print the version

Credentials: ant auth login (or set ANTHROPIC_API_KEY); OPENAI_API_KEY for openai/ models. Data lives in ~/.freehold (FREEHOLD_HOME).`;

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
        print: { type: "boolean", short: "p" },
        json: { type: "boolean" },
        continue: { type: "boolean", short: "c" },
        resume: { type: "string" },
        model: { type: "string", short: "m" },
        effort: { type: "string", short: "e" },
        cwd: { type: "string", short: "C" },
        "max-turns": { type: "string" },
        "max-cost": { type: "string" },
        all: { type: "boolean" },
        "no-mcp": { type: "boolean" },
        "no-hooks": { type: "boolean" },
        agent: { type: "string", short: "a" },
        quiet: { type: "boolean", short: "q" },
        subagents: { type: "boolean" },
        help: { type: "boolean", short: "h" },
        version: { type: "boolean" },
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
  if (v.version) {
    process.stdout.write(VERSION + "\n");
    return 0;
  }
  const cwd = fs.realpathSync(v.cwd ?? process.cwd());

  // With -p, the positionals are the task, so options may come before or after it.
  const headless = !!v.print;
  const task = headless ? args.positionals.join(" ") : undefined;
  if (!headless && args.positionals[0] === "sessions") {
    for (const s of listSessions(v.all ? null : cwd, { subagents: !!v.subagents })) {
      const total = s.costUsd + childCost(s.id);
      const tags = [s.agent ? `[${s.agent}]` : "", s.parent ? `(sub-agent of ${s.parent})` : ""].filter(Boolean).join(" ");
      process.stdout.write(`${s.id}  ${s.updated.slice(0, 16).replace("T", " ")}  $${total.toFixed(2)}  ${s.title || "(untitled)"}${tags ? `  ${tags}` : ""}${v.all ? `  ${s.cwd}` : ""}\n`);
    }
    return 0;
  }
  if (!headless && args.positionals[0] === "agents") {
    const defs = discoverAgents(cwd, gitRoot(cwd));
    if (!defs.length) process.stdout.write("no agent definitions (put NAME.md files in .freehold/agents, .claude/agents, or ~/.freehold/agents)\n");
    for (const d of defs) {
      const ext = agentExtensionSummary(d);
      process.stdout.write(`${d.name}${d.description ? ` — ${d.description}` : ""}\n  ${d.path}${ext ? `\n  ${ext}` : ""}\n`);
    }
    return 0;
  }
  if (!headless && args.positionals.length) {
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
  if (v["max-turns"]) overrides.max_turns = Number(v["max-turns"]);
  if (v["max-cost"]) overrides.max_cost_usd = Number(v["max-cost"]);

  // Sub-agent checks: depth and the parent's remaining budget.
  const lineage = lineageFromEnv();
  const base = loadConfig();
  if (lineage.parent && lineage.depth > base.max_agent_depth) {
    process.stderr.write(`freehold: sub-agent depth limit reached (max_agent_depth ${base.max_agent_depth}); do this task in the current session\n`);
    return 3;
  }
  if ((lineage.budgetUsd !== null && lineage.budgetUsd <= 0) || exhausted(lineage.budgets)) {
    process.stderr.write("freehold: the parent session's max_cost_usd is used up; not starting a sub-agent\n");
    return 3;
  }

  // Resume first: a resumed session keeps the agent it was started with.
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
  const sessionCwd = meta?.cwd ?? cwd;
  let definition: AgentDefinition | undefined;
  const spec = v.agent ?? meta?.agent;
  if (spec) {
    try {
      definition = resolveAgent(spec, sessionCwd, gitRoot(sessionCwd));
    } catch (e) {
      if (v.agent) {
        process.stderr.write(`--agent: ${(e as Error).message}\n`);
        return 2;
      }
      process.stderr.write(`! this session ran as agent "${spec}", which is gone: ${(e as Error).message}\n`);
    }
  }
  const config = loadConfig({ ...(definition ? agentOverrides(definition) : {}), ...overrides });
  // Headless runs get a turn limit when neither the flag, the definition nor config.json sets one.
  if (headless && config.max_turns == null) config.max_turns = 1000;
  const quiet = !!v.quiet || (headless && !!lineage.parent && !v.json);

  const resumed = !!meta;
  if (meta && !v.model && meta.model) config.model = meta.model;
  // A model whose provider isn't built in or configured can never be called.
  try {
    splitModel(config.model, allProviders(config.providers));
  } catch (e) {
    process.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }
  // Remember the agent by name, or by absolute path when it was given as a file.
  const agentRef = definition ? (/[\/]|\.md$/i.test(spec!) ? definition.path : definition.name) : undefined;
  if (meta && v.agent) meta.agent = agentRef;
  meta ??= createSession(cwd, config.model, {
    parent: lineage.parent ?? undefined,
    depth: lineage.parent ? lineage.depth : undefined,
    agent: agentRef,
  });
  const plan = planExtensions(definition, config, { noMcp: !!v["no-mcp"], noHooks: !!v["no-hooks"] });
  // The TUI shows this as a notice in the scrollback instead.
  if (plan.missing.length && headless) process.stderr.write(`! ${missingServersText(definition!, plan.missing)}\n`);
  const ext = await startExtensions(config, sessionCwd, {
    plan,
    definition,
    quiet,
    // Interactive: the TUI comes up at once and shows the servers connecting.
    background: !headless && !!process.stdin.isTTY,
  });
  const agent = new Agent(meta, config, sdkClient(config.providers), ext);
  // A sub-agent obeys its own max_cost_usd and, live, every budget above it.
  if (lineage.parent && meta.parent === lineage.parent) agent.ancestorBudgets = lineage.budgets;
  // Its sub-agents run in their own process groups, so killing this one (Esc
  // in the parent) does not reach them: they stop on their own when it's gone.
  const ppid = lineage.parentPid;
  const watch: NodeJS.Timeout | null = ppid
    ? setInterval(() => {
        if (alive(ppid)) return;
        clearInterval(watch!);
        process.stderr.write("freehold: parent process is gone; stopping\n");
        agent.stop();
        setTimeout(() => process.exit(130), 3000).unref();
      }, 500).unref()
    : null;
  try {
    return await run(agent, ext, { headless, task, json: !!v.json, resumed, quiet });
  } finally {
    killAllJobs();
    if (watch) clearInterval(watch);
    await Promise.race([ext.mcp?.close(), new Promise((r) => setTimeout(r, 2000))]);
  }
}

async function startExtensions(
  config: Config,
  cwd: string,
  o: { plan: ExtensionPlan; definition?: AgentDefinition; quiet: boolean; background: boolean },
): Promise<Extensions> {
  const ext: Extensions = { hooks: new Hooks(o.plan.hooks ? config.hooks : {}), definition: o.definition, plan: o.plan };
  const configs = o.plan.servers;
  const servers = Object.keys(configs);
  if (servers.length === 0) return ext;
  ext.mcp = new McpManager(configs);
  const timeoutMs = McpManager.DEFAULT_TIMEOUT_MS;
  if (o.background) {
    // The agent waits for these before its first model call, then fixes the tool list.
    void ext.mcp.connect({ cwd, timeoutMs }).catch(() => {});
    return ext;
  }
  const progress = new StartupProgress(servers, timeoutMs, noColor() ? colorless(process.stderr) : process.stderr, o.quiet);
  // Ctrl-C while waiting: restore the cursor and leave (the TUI isn't up yet).
  const onSig = () => {
    progress.finish();
    process.stderr.write("\n");
    process.exit(130);
  };
  process.once("SIGINT", onSig);
  try {
    await ext.mcp.connect({ cwd, timeoutMs, onProgress: (s) => progress.update(s) });
  } finally {
    progress.finish();
    process.off("SIGINT", onSig);
  }
  return ext;
}

/**
 * Start the TUI at the top of a clear screen without erasing anything. From
 * the cursor's row r, rows-1 newlines scroll exactly the r-1 lines above it
 * into scrollback, then the cursor goes home and the rest of the screen is
 * erased. Unlike \x1b[2J, which many terminals erase in place, this keeps the
 * shell output in scrollback on every terminal.
 */
function clearScreenKeepScrollback(): void {
  if (!process.stdout.isTTY || process.env.TERM === "dumb") return;
  const rows = process.stdout.rows || 24;
  process.stdout.write("\n".repeat(Math.max(0, rows - 1)) + "\x1b[H\x1b[J");
}

async function run(agent: Agent, ext: Extensions, o: { headless: boolean; task?: string; json: boolean; resumed: boolean; quiet: boolean }): Promise<number> {
  const headless = o.headless;
  const resumed = o.resumed;
  const v = { print: o.task, json: o.json };

  if (headless) {
    let task = v.print ?? "";
    if (task === "-" || (!task && !process.stdin.isTTY)) task = await readStdin();
    if (!task.trim()) {
      process.stderr.write("empty task\n");
      return 2;
    }
    return runHeadless(agent, task, !!v.json, o.quiet);
  }

  if (!process.stdin.isTTY) {
    process.stderr.write("interactive mode needs a terminal; use -p for headless runs\n");
    return 2;
  }
  clearScreenKeepScrollback();
  // Ink turns on raw mode in an effect after its first draw. Until then the
  // terminal turns Ctrl-C into SIGINT, which would quit on a single press.
  // Raw mode from here on means an early Ctrl-C waits in stdin as a keypress.
  process.stdin.setRawMode?.(true);
  // /new and /resume switch sessions; the resume hint names the one open at quit.
  let current = agent;
  const app = render(<App initial={agent} resumed={resumed} makeClient={() => sdkClient(agent.config.providers)} ext={ext} onSwitch={(a) => (current = a)} />, {
    exitOnCtrlC: false,
    // NO_COLOR: drop color from everything Ink draws (see ui/color.ts).
    stdout: noColor() ? colorless(process.stdout) : process.stdout,
    stderr: noColor() ? colorless(process.stderr) : process.stderr,
  });
  await app.waitUntilExit();
  process.stdout.write(`\nsession ${current.meta.id} · resume with: freehold --resume ${current.meta.id}\n`);
  return 0;
}

async function runHeadless(agent: Agent, task: string, json: boolean, quiet = false): Promise<number> {
  const out = (o: object) => process.stdout.write(JSON.stringify(o) + "\n");
  const err = (s: string) => process.stderr.write(s + "\n");
  let finalText = "";
  if (json) out({ type: "session", version: 1, id: agent.meta.id, cwd: agent.meta.cwd, model: agent.config.model });
  agent.on((e: AgentEvent) => {
    if (json) {
      out(e);
      return;
    }
    if (quiet) {
      if (e.type === "text_done") finalText = e.text;
      else if (e.type === "notice") err(`${e.level === "error" ? "✗" : "!"} ${e.text}`);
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
        if (e.result.jobId) err(`  ↳ background job ${e.result.jobId}`);
        else if (e.result.exitCode !== 0) err(`  ✗ exit ${e.result.exitCode}`);
        break;
      case "job":
        if (e.state === "finished") err(`● job ${e.job.id} finished (${e.job.signal ?? `exit ${e.job.exitCode}`})`);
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
      case "image":
        err(e.by === "model" ? `  ↳ looked at image ${e.path} (${formatBytes(e.bytes)})` : `● attached image ${e.path} (${formatBytes(e.bytes)})`);
        break;
    }
    if (e.type === "text_done") finalText = e.text;
  });
  // First Ctrl-C stops the turn cleanly; a second one quits at once.
  let interrupts = 0;
  const onSig = () => {
    if (++interrupts > 1) {
      err("interrupted");
      process.exit(130);
    }
    err("stopping (Ctrl-C again to quit now)");
    agent.stop();
  };
  process.on("SIGINT", onSig);
  agent.headless = true;
  const end = await agent.runTurn(task);
  process.off("SIGINT", onSig);
  // Nobody is left to hear about background jobs once the final turn ends.
  const killed = agent.killJobs();
  if (killed.length) {
    err(`! killed ${killed.length} background job${killed.length === 1 ? "" : "s"} still running: ${killed.map((j) => `${j.id} (${j.description || j.command})`).join(", ")}`);
  }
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
