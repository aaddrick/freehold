import { agentExtensionSummary, agentOverrides, discoverAgents, extensionStatus, missingServersText, resolveAgent, type AgentDefinition } from "../agents.js";
import { childCost, childReports } from "../subagent.js";
import React, { useCallback, useEffect, useRef, useState } from "react";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { Box, Static, Text, useApp, useInput, usePaste, useWindowSize, type Key } from "ink";
import { Agent, formatDuration, formatTokens, type AgentEvent, type Extensions, type Meter, type ModelClient } from "../agent.js";
import { runBash } from "../bash.js";
import { formatBytes } from "../images.js";
import { EFFORTS, type Config, type Effort } from "../config.js";
import { costOf, MODELS } from "../pricing.js";
import { allProviders, providerModels, splitModel } from "../providers.js";
import { createSession, gitRoot, listSessions, loadMeta, saveMeta, sessionPaths, type SessionMeta } from "../session.js";
import { HOOK_EVENTS } from "../config.js";
import { discoverSkills, skillInvocation } from "../skills.js";
import { DoublePress, splitCtrlKeys } from "./keys.js";
import { formatJobs, jobStatus, jobsBadge } from "../jobs.js";
import { mcpProgress, mcpSummary, statusLine as mcpStatusLine } from "./startup.js";
import { McpManager } from "../mcp.js";
import * as E from "./editor.js";
import { COMMANDS, completingWord, complete, fill, LISTED, type Completion } from "./complete.js";
import { History } from "./history.js";
import { ItemView, ToolGroup } from "./ItemView.js";
import { lastLines, transcriptToItems, type Item, type ToolCall } from "./items.js";
import { Picker, type PickerProps } from "./Picker.js";

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export const SHORTCUTS = `Keys
  Enter            send (while working: delivered at the next step)
  Alt+Enter, Ctrl-J  newline
  ↑/↓              history (↑ on empty input while working takes back a queued message)
  Ctrl-R           search history
  Esc              stop the turn (the model keeps its partial text)
  Ctrl-C           stop the turn, or clear the input
  Ctrl-C Ctrl-C    quit
  Esc Esc          clear input
  Ctrl-O           toggle full output of the running/last command
  Ctrl-B           move the running command to the background (see /jobs)
  Ctrl-G           edit input in $VISUAL/$EDITOR
  Alt-P            switch model
  Ctrl-L           redraw
  Ctrl-D           quit (press twice while working)
  ?                this list (on empty input)
Prefixes
  /command   see /help       !cmd  run and share output with the model       !!cmd  run without sharing`;

export const HELP = `Commands
  /model [id]      switch model           /effort [level]   reasoning effort
  /thinking        toggle thinking text   /context          open the transcript in $EDITOR
  /status          session, tokens, cost  /resume           pick a past session (Ctrl-A all folders, Ctrl-D delete)
  /new, /clear     start a new session    /rename <title>   rename the session
  /copy            copy the last reply    /export [file]    write the conversation as Markdown
  /diff            git diff --stat        /help             this list
  /mcp             MCP servers and tools  /skills           list skills (run one with /<name> [args])
  /hooks           configured hooks       /agents           agent definitions (for --agent and sub-agents)
  /jobs            background jobs        /jobs kill ID|all stop a background job
  /quit, /exit     quit`;

type Status = "idle" | "thinking" | "writing" | "running";

interface RunningTool {
  id: string;
  description: string;
  command: string;
  start: number;
  output: string;
}

function startupNotices(ext: Extensions): Item[] {
  // Servers still starting in the background get their summary once they settle.
  const m = ext.mcp && ext.mcp.starting.length === 0 ? mcpSummary(ext.mcp.status) : null;
  const out: Item[] = m ? [{ kind: "notice", level: m.level, text: m.text }] : [];
  if (ext.plan?.missing.length && ext.definition) out.push({ kind: "notice", level: "warn", text: missingServersText(ext.definition, ext.plan.missing) });
  return out;
}

function banner(meta: SessionMeta, config: Config, resumed: boolean): Item {
  return {
    kind: "banner",
    head: `${config.model} · effort ${config.reasoning_effort}${meta.agent ? ` · agent ${meta.agent}` : ""}`,
    text: `${meta.cwd}\n${resumed ? `resumed session ${meta.id}` : `session ${meta.id}`} · ? for shortcuts · /help for commands`,
  };
}

function editorCmd(): string {
  return process.env.VISUAL || process.env.EDITOR || "vi";
}

function copyToClipboard(text: string): boolean {
  const cmds: [string, string[]][] =
    process.platform === "darwin" ? [["pbcopy", []]] : [["wl-copy", []], ["xclip", ["-selection", "clipboard"]], ["xsel", ["-b", "-i"]]];
  for (const [c, a] of cmds) {
    const r = spawnSync(c, a, { input: text });
    if (r.status === 0) return true;
  }
  return false;
}

/**
 * What the input is completing to: the built-in commands, plus the skills that
 * would run as `/<name>` here. The disk is read only while the input is a slash
 * command, which is when the list is shown.
 */
export function completions(text: string, cursor: number, cwd: string, root: string | null): { word: string | null; options: Completion[] } {
  const word = completingWord(text, cursor);
  if (word === null) return { word: null, options: [] };
  const skills: Completion[] = discoverSkills(cwd, root).map((k) => ({ name: k.name, hint: k.description, skill: true }));
  return { word, options: complete(word, [...COMMANDS, ...skills]) };
}

export interface AppProps {
  initial: Agent;
  resumed: boolean;
  makeClient: () => ModelClient;
  /** MCP servers and hooks, shared by every session this process opens. */
  ext?: Extensions;
  /** Called when /new or /resume makes another session the current one. */
  onSwitch?: (agent: Agent) => void;
}

export function App({ initial, resumed, makeClient, ext = {}, onSwitch }: AppProps) {
  const { exit, suspendTerminal } = useApp();
  const { columns } = useWindowSize();
  const [agent, setAgent] = useState(initial);
  const [items, setItems] = useState<Item[]>(() => [
    banner(initial.meta, initial.config, resumed),
    ...startupNotices(ext),
    ...(resumed ? transcriptToItems(initial.messages) : []),
  ]);
  const [staticKey, setStaticKey] = useState(0);
  const [streaming, setStreaming] = useState("");
  const [thinking, setThinking] = useState("");
  const [group, setGroup] = useState<ToolCall[]>([]);
  const [tool, setTool] = useState<RunningTool | null>(null);
  const [lastOutput, setLastOutput] = useState<string>("");
  const [status, setStatus] = useState<Status>("idle");
  const [turnStart, setTurnStart] = useState(0);
  const [meter, setMeter] = useState<Meter>(initial.meter());
  const [ed, setEdState] = useState<E.EditorState>(E.empty);
  // The input as of the last key, not the last render: one read from the
  // terminal can carry several keys, and each must see what the ones before it did.
  const edRef = useRef(ed);
  const setEd = useCallback((next: E.EditorState | ((s: E.EditorState) => E.EditorState)) => {
    edRef.current = typeof next === "function" ? next(edRef.current) : next;
    setEdState(edRef.current);
  }, []);
  const [showFull, setShowFull] = useState(false);
  const [overlay, setOverlay] = useState<string | null>(null);
  const [picker, setPicker] = useState<PickerProps<any> | null>(null);
  const [search, setSearch] = useState<{ query: string; index: number } | null>(null);
  /** The repo root, for finding skills: it shells out to git, so only once per folder. */
  const [root, setRoot] = useState<string | null>(() => gitRoot(agent.meta.cwd));
  /**
   * The Tab cycle: the word as it was typed, the input as it was before the
   * last Tab, and the match that Tab filled in. Tab steps on to the next match
   * of the same word.
   */
  const completion = useRef<{ typed: string; text: string; cursor: number; index: number } | null>(null);
  const [queued, setQueued] = useState<readonly string[]>([]);
  const [frame, setFrame] = useState(0);
  const [hint, setHint] = useState<string | null>(null);
  /** The first model call is waiting for MCP servers. */
  const [mcpWait, setMcpWait] = useState(false);
  const [, setMcpRev] = useState(0);
  const [jobsRunning, setJobsRunning] = useState(0);
  const history = useRef(new History());
  const histPos = useRef<number | null>(null);
  const draft = useRef("");
  const lastEsc = useRef(0);
  const lastCtrlD = useRef(0);
  const ctrlC = useRef(new DoublePress(1500));
  const hintTimer = useRef<NodeJS.Timeout | null>(null);
  const groupRef = useRef<ToolCall[]>([]);

  const push = useCallback((...it: Item[]) => setItems((xs) => [...xs, ...it]), []);
  const notice = useCallback((text: string, level: "info" | "warn" | "error" = "info") => push({ kind: "notice", level, text }), [push]);

  /** Show a footer hint that clears itself. */
  const flashHint = useCallback((text: string, ms = 1500) => {
    if (hintTimer.current) clearTimeout(hintTimer.current);
    setHint(text);
    hintTimer.current = setTimeout(() => setHint((h) => (h === text ? null : h)), ms);
  }, []);
  useEffect(() => () => void (hintTimer.current && clearTimeout(hintTimer.current)), []);

  const flushGroup = useCallback(() => {
    if (groupRef.current.length) {
      const calls = groupRef.current;
      groupRef.current = [];
      setGroup([]);
      push({ kind: "tools", calls });
    }
  }, [push]);

  // Spinner + elapsed clock while working.
  useEffect(() => {
    if (status === "idle") return;
    const t = setInterval(() => setFrame((f) => f + 1), 100);
    return () => clearInterval(t);
  }, [status]);

  // MCP servers connecting in the background: live status, then the summary.
  useEffect(() => {
    const mcp = ext.mcp;
    if (!mcp || mcp.starting.length === 0) return;
    const tick = setInterval(() => setMcpRev((r) => r + 1), 100);
    const off = mcp.subscribe(() => {
      setMcpRev((r) => r + 1);
      if (mcp.starting.length > 0) return;
      off();
      clearInterval(tick);
      const m = mcpSummary(mcp.status);
      if (m) push({ kind: "notice", level: m.level, text: m.text });
    });
    return () => {
      off();
      clearInterval(tick);
    };
  }, [ext, push]);

  // Agent events -> UI state.
  useEffect(() => {
    const off = agent.on((e: AgentEvent) => {
      switch (e.type) {
        case "turn_start":
          setStatus("thinking");
          setTurnStart(Date.now());
          break;
        case "model_call":
          setMcpWait(false);
          setStatus("thinking");
          break;
        case "mcp_wait":
          setMcpWait(true);
          break;
        case "thinking_delta":
          if (agent.config.show_thinking) setThinking((t) => t + e.text);
          break;
        case "text_delta":
          flushGroup();
          setStatus("writing");
          setStreaming((s) => s + e.text);
          break;
        case "text_done":
          setThinking((t) => {
            if (t.trim()) push({ kind: "thinking", text: t });
            return "";
          });
          setStreaming("");
          push({ kind: "assistant", text: e.text });
          break;
        case "tool_start":
          setThinking((t) => {
            if (t.trim()) push({ kind: "thinking", text: t });
            return "";
          });
          setStatus("running");
          setTool({ id: e.id, description: e.description, command: e.command, start: Date.now(), output: "" });
          break;
        case "tool_output":
          setTool((t) => (t && t.id === e.id ? { ...t, output: t.output + e.chunk } : t));
          break;
        case "tool_end": {
          const r = e.result;
          const failed = !r.jobId && (r.exitCode !== 0 || r.timedOut || r.aborted);
          const st = r.jobId ? `background job ${r.jobId}` : r.timedOut ? "timed out" : r.aborted ? "interrupted" : `exit ${r.exitCode}`;
          const call: ToolCall = {
            id: e.id,
            description: e.description,
            command: e.command,
            exitCode: r.exitCode,
            failed,
            status: st,
            output: r.output,
          };
          groupRef.current = [...groupRef.current, call];
          setGroup(groupRef.current);
          setLastOutput(`$ ${e.command}\n${r.output}`);
          setTool(null);
          setStatus("thinking");
          break;
        }
        case "job":
          setJobsRunning(agent.jobs.running().length);
          if (e.state === "finished") {
            flushGroup();
            notice(`job ${e.job.id} ${jobStatus(e.job)}: ${e.job.description || e.job.command}`, e.job.exitCode === 0 ? "info" : "warn");
          }
          break;
        case "context_edit":
          flushGroup();
          push({ kind: "context_edit", note: e.note });
          break;
        case "meter":
          setMeter(e.meter);
          setQueued([...agent.queued]);
          break;
        case "retry":
          notice(`connection problem, retrying (${e.attempt}): ${e.error}`, "warn");
          break;
        case "notice":
          flushGroup();
          notice(e.text, e.level);
          break;
        case "image":
          flushGroup();
          notice(`${e.by === "model" ? "the model looked at image" : "attached image"} ${e.path} (${formatBytes(e.bytes)})`);
          break;
        case "turn_end": {
          setMcpWait(false);
          flushGroup();
          setStreaming("");
          setTool(null);
          setStatus("idle");
          setQueued([...agent.queued]);
          setMeter(agent.meter());
          if (e.reason === "aborted") notice("stopped", "warn");
          setTurnStart((start) => {
            if (agent.config.notify === "bell" && start && Date.now() - start > 30_000) process.stdout.write("\x07");
            return 0;
          });
          break;
        }
      }
    });
    return () => {
      off();
    };
  }, [agent, push, notice, flushGroup]);

  // Clear only the screen. Everything on it is freehold's: the shell output
  // from before it started went to scrollback at start, and must stay there,
  // so no \x1b[3J (erase scrollback) here or on a session switch.
  const redraw = useCallback(() => {
    process.stdout.write("\x1b[2J\x1b[H");
    setStaticKey((k) => k + 1);
  }, []);

  const switchAgent = useCallback(
    (next: Agent, isResume: boolean) => {
      agent.stop();
      // The old session's jobs would report to nobody.
      const killed = agent.killJobs();
      process.stdout.write("\x1b[2J\x1b[H");
      setAgent(next);
      setRoot(gitRoot(next.meta.cwd));
      onSwitch?.(next);
      setJobsRunning(0);
      const note: Item[] = killed.length ? [{ kind: "notice", level: "warn", text: `killed ${killed.length} background job${killed.length === 1 ? "" : "s"} of the previous session` }] : [];
      setItems([banner(next.meta, next.config, isResume), ...note, ...(isResume ? transcriptToItems(next.messages) : [])]);
      setStaticKey((k) => k + 1);
      setMeter(next.meter());
      setQueued([]);
      groupRef.current = [];
      setGroup([]);
    },
    [agent, onSwitch],
  );

  const openInEditor = useCallback(
    async (file: string) => {
      await suspendTerminal(async () => {
        spawnSync(editorCmd(), [file], { stdio: "inherit", shell: process.platform === "win32" });
      });
    },
    [suspendTerminal],
  );

  const pickModel = useCallback(() => {
    const models = [...MODELS, ...providerModels(allProviders(agent.config.providers))];
    if (!models.includes(agent.config.model)) models.push(agent.config.model);
    setPicker({
      title: "Model",
      options: models.map((m) => ({ label: m, value: m, hint: m === agent.config.model ? "current" : undefined })),
      initial: Math.max(0, models.indexOf(agent.config.model)),
      onSelect: (m: string) => {
        agent.config.model = m;
        agent.meta.model = m;
        saveMeta(agent.meta);
        setMeter(agent.meter());
        setPicker(null);
        notice(`model: ${m}`);
      },
      onCancel: () => setPicker(null),
    });
  }, [agent, notice]);

  const runSlash = useCallback(
    async (line: string) => {
      const [cmd, ...rest] = line.slice(1).split(/\s+/);
      const arg = rest.join(" ").trim();
      switch (cmd) {
        case "help":
          push({ kind: "notice", level: "info", text: `${HELP}\n\n${SHORTCUTS}` });
          return;
        case "model":
          if (arg) {
            try {
              splitModel(arg, allProviders(agent.config.providers));
            } catch (err) {
              return notice((err as Error).message, "warn");
            }
            agent.config.model = arg;
            agent.meta.model = arg;
            saveMeta(agent.meta);
            setMeter(agent.meter());
            const priced = costOf(arg, { input_tokens: 0, output_tokens: 0 }, agent.config.providers) !== null;
            notice(`model: ${arg}${priced ? "" : " (not in the price table: cost will show as unknown)"}`);
          } else pickModel();
          return;
        case "effort":
          if (arg) {
            if (!EFFORTS.includes(arg as Effort)) return notice(`effort must be one of ${EFFORTS.join(", ")}`, "warn");
            agent.config.reasoning_effort = arg as Effort;
            setMeter(agent.meter());
            return notice(`effort: ${arg}`);
          }
          setPicker({
            title: "Reasoning effort",
            options: EFFORTS.map((x) => ({ label: x, value: x, hint: x === agent.config.reasoning_effort ? "current" : undefined })),
            initial: EFFORTS.indexOf(agent.config.reasoning_effort),
            onSelect: (x: Effort) => {
              agent.config.reasoning_effort = x;
              setMeter(agent.meter());
              setPicker(null);
              notice(`effort: ${x}`);
            },
            onCancel: () => setPicker(null),
          });
          return;
        case "thinking":
          agent.config.show_thinking = !agent.config.show_thinking;
          return notice(`thinking text ${agent.config.show_thinking ? "shown" : "hidden"}`);
        case "context":
          if (agent.running) return notice("wait for the turn to finish (or stop it) before editing the context", "warn");
          agent.save();
          await openInEditor(agent.paths.transcript);
          agent.syncFromDisk();
          setMeter(agent.meter());
          return;
        case "status":
        case "usage": {
          const m = agent.meter();
          const hooksConfigured = Object.values(agent.config.hooks ?? {}).reduce((n, specs) => n + (specs?.length ?? 0), 0);
          const es = extensionStatus(ext.plan, ext.mcp?.status ?? [], hooksConfigured);
          return notice(
            [
              `session  ${agent.meta.id}${agent.meta.title ? ` — ${agent.meta.title}` : ""}`,
              `folder   ${agent.meta.cwd}`,
              `model    ${agent.config.model} · effort ${agent.config.reasoning_effort}`,
              ...(agent.meta.agent ? [`agent    ${agent.meta.agent}${agent.definition ? ` (${agent.definition.path})` : " (definition not found)"}`] : []),
              `mcp      ${es.mcp}`,
              `hooks    ${es.hooks}`,
              `context  ${formatTokens(m.contextTokens)} tokens · ${agent.messages.length} messages`,
              `tokens   ${formatTokens(m.inputTokens)} in (${formatTokens(m.cachedTokens)} cached) · ${formatTokens(m.outputTokens)} out`,
              `cost     ${m.costUsd === null ? "unknown" : `$${m.costUsd.toFixed(4)}`}${m.subagentCostUsd > 0 ? ` (sub-agents $${m.subagentCostUsd.toFixed(4)} across ${childReports(agent.meta.id).length})` : ""} · active ${formatDuration(m.elapsedMs)}`,
              `files    ${agent.paths.dir}`,
            ].join("\n"),
          );
        }
        case "new":
        case "clear": {
          const meta = createSession(agent.meta.cwd, agent.config.model, { agent: agent.meta.agent });
          switchAgent(new Agent(meta, { ...agent.config }, makeClient(), { ...ext, definition: agent.definition }), false);
          return;
        }
        case "resume": {
          const build = (all: boolean): PickerProps<string> => ({
            title: all ? "Resume (all folders)" : `Resume (${agent.meta.cwd})`,
            options: listSessions(all ? null : agent.meta.cwd)
              .filter((s) => s.id !== agent.meta.id)
              .map((s) => ({
                label: s.title || "(untitled)",
                value: s.id,
                hint: `${s.updated.slice(0, 16).replace("T", " ")} · $${(s.costUsd + childCost(s.id)).toFixed(2)}${s.agent ? ` · ${s.agent}` : ""}${all ? ` · ${s.cwd}` : ""}`,
              })),
            onSelect: (id: string) => {
              setPicker(null);
              const meta = loadMeta(id);
              if (!meta) return notice(`session ${id} not found`, "error");
              // The resumed session keeps its own agent definition, not this one's.
              let definition: AgentDefinition | undefined;
              if (meta.agent) {
                try {
                  definition = resolveAgent(meta.agent, meta.cwd, gitRoot(meta.cwd));
                } catch (e) {
                  notice(`this session ran as agent "${meta.agent}", which is gone: ${(e as Error).message}`, "warn");
                }
              }
              const cfg = { ...agent.config, ...(definition ? agentOverrides(definition) : {}), model: meta.model || agent.config.model };
              switchAgent(new Agent(meta, cfg, makeClient(), { ...ext, definition }), true);
            },
            onCancel: () => setPicker(null),
            onKey: (input, _ctrl, id) => {
              if (input === "a") {
                setPicker(build(!all));
                return true;
              }
              if (input === "d") {
                const trash = path.join(path.dirname(path.dirname(sessionPaths(id).dir)), "trash");
                fs.mkdirSync(trash, { recursive: true });
                // Its sub-agent sessions (hidden from this list) go with it.
                const everything = listSessions(null, { subagents: true });
                const doomed = [id];
                for (let i = 0; i < doomed.length; i++) doomed.push(...everything.filter((m) => m.parent === doomed[i]).map((m) => m.id));
                for (const d of doomed) {
                  try {
                    fs.renameSync(sessionPaths(d).dir, path.join(trash, d));
                  } catch {
                    // already gone
                  }
                }
                setPicker(build(all));
                return true;
              }
              return false;
            },
            footer: "↑/↓ · type to filter · Enter resume · Ctrl-A all folders · Ctrl-D delete · Esc",
          });
          setPicker(build(false));
          return;
        }
        case "rename":
          if (!arg) return notice("usage: /rename <title>", "warn");
          agent.meta.title = arg;
          saveMeta(agent.meta);
          return notice(`renamed: ${arg}`);
        case "copy": {
          const last = [...items].reverse().find((i) => i.kind === "assistant");
          if (!last || last.kind !== "assistant") return notice("nothing to copy yet", "warn");
          return copyToClipboard(last.text) ? notice("copied the last reply") : notice("no clipboard tool found", "warn");
        }
        case "export": {
          const file = path.resolve(agent.meta.cwd, arg || `freehold-${agent.meta.id}.md`);
          const md = items
            .map((i) => {
              if (i.kind === "user") return `## User\n\n${i.text}\n`;
              if (i.kind === "assistant") return `## Assistant\n\n${i.text}\n`;
              if (i.kind === "tools")
                return i.calls.map((c) => `- \`${c.description}\`${c.failed ? ` (${c.status})` : ""}\n\n  \`\`\`sh\n  ${c.command}\n  \`\`\``).join("\n") + "\n";
              return "";
            })
            .filter(Boolean)
            .join("\n");
          fs.writeFileSync(file, `# ${agent.meta.title || agent.meta.id}\n\n${md}`);
          return notice(`exported to ${file}`);
        }
        case "diff": {
          const r = await runBash(arg ? `git diff --stat -- ${JSON.stringify(arg)} && git diff -- ${JSON.stringify(arg)}` : "git diff --stat", {
            cwd: agent.meta.cwd,
            timeoutS: 30,
          });
          return push({ kind: "shell", command: "git diff", output: r.output || "(no changes)", shared: false, exitCode: r.exitCode });
        }
        case "jobs": {
          const [sub, id] = rest;
          if (!sub) return notice(formatJobs(agent.jobs.list()));
          if (sub !== "kill" || !id) return notice("usage: /jobs, /jobs kill ID, /jobs kill all", "warn");
          if (id === "all") {
            const ids = agent.jobs.running().map((j) => j.id);
            for (const j of ids) agent.jobs.kill(j);
            return notice(ids.length ? `stopping job${ids.length === 1 ? "" : "s"} ${ids.join(", ")}` : "no running jobs");
          }
          const job = agent.jobs.kill(id);
          if (job) return notice(`stopping job ${id} (SIGTERM to process group ${job.pid}, SIGKILL after 3s)`);
          const known = agent.jobs.get(id);
          return notice(known ? `job ${id} already ended (${jobStatus(known)})` : `no job ${id}`, "warn");
        }
        case "quit":
        case "exit":
          agent.stop();
          exit();
          return;
        case "mcp": {
          const mcp = ext.mcp;
          const st = mcp?.status ?? [];
          if (st.length === 0 && ext.plan?.mcpWhy && Object.keys(agent.config.mcp_servers ?? {}).length) return notice(`no MCP servers started in this session (${ext.plan.mcpWhy})`);
          if (!mcp || st.length === 0) return notice('no MCP servers configured (add "mcp_servers" to ~/.freehold/config.json)');
          const nameWidth = Math.min(24, Math.max(...st.map((s) => s.name.length)));
          const now = Date.now();
          const lines = st.map((s) => mcpStatusLine(s, { nameWidth, frame: 0, now, timeoutMs: McpManager.DEFAULT_TIMEOUT_MS, color: false }).trimStart());
          for (const s of st) if (s.state === "connected" && !s.excluded && s.tools.length) lines.push(`${s.name}: ${s.tools.join(", ")}`);
          for (const s of st) for (const w of s.warnings ?? []) lines.push(`⚠ ${s.name}: ${w}`);
          if (mcp.starting.length > 0) {
            lines.push(
              mcp.frozen
                ? "The tool list is fixed for this session: servers that finish starting now are not added."
                : "Still starting. Your first message waits for them (Esc skips them), then the tool list is fixed.",
            );
          }
          return notice(lines.join("\n"), st.some((s) => s.state === "failed" || s.warnings?.length || s.excluded) ? "warn" : "info");
        }
        case "agents": {
          const defs = discoverAgents(agent.meta.cwd, gitRoot(agent.meta.cwd));
          if (defs.length === 0) return notice("no agent definitions (add NAME.md under .freehold/agents, .claude/agents or ~/.freehold/agents)");
          const head = agent.canSpawn ? "" : `(sub-agents are off at this depth: max_agent_depth ${agent.config.max_agent_depth})\n`;
          return notice(
            head +
              defs
                .map((d) => `${d.name}${d.name === agent.definition?.name ? " (this session)" : ""}  ${d.description || "(no description)"}${d.model ? ` · ${d.model}` : ""}${agentExtensionSummary(d) ? ` · ${agentExtensionSummary(d)}` : ""}\n    ${d.path}`)
                .join("\n") +
              "\nstart a session as one: freehold --agent NAME · the model starts them with freehold -p --agent NAME",
          );
        }
        case "skills": {
          const skills = discoverSkills(agent.meta.cwd, gitRoot(agent.meta.cwd));
          if (skills.length === 0) return notice("no skills found (add <name>/SKILL.md under ~/.freehold/skills or .freehold/skills)");
          return notice(skills.map((s) => `/${s.name}  ${s.description || "(no description)"}\n    ${s.path}`).join("\n"));
        }
        case "hooks": {
          const h = agent.config.hooks ?? {};
          const lines = HOOK_EVENTS.flatMap((ev) =>
            (h[ev] ?? []).flatMap((spec) =>
              [spec.command, ...(spec.hooks ?? []).map((x) => x.command)]
                .filter(Boolean)
                .map((c) => `${ev}${spec.matcher ? ` [${spec.matcher}]` : ""}  ${c}`),
            ),
          );
          if (lines.length && ext.plan && !ext.plan.hooks) lines.unshift(`hooks are off in this session (${ext.plan.hooksWhy}):`);
          return notice(lines.length ? lines.join("\n") : 'no hooks configured (add "hooks" to ~/.freehold/config.json)');
        }
        default: {
          const skill = discoverSkills(agent.meta.cwd, gitRoot(agent.meta.cwd)).find((s) => s.name === cmd);
          if (skill) {
            if (!agent.meta.title) agent.meta.title = line.slice(0, 60);
            push({ kind: "user", text: line, queued: agent.running });
            agent.send(skillInvocation(skill, arg), arg);
            setQueued([...agent.queued]);
            return;
          }
          notice(`unknown command /${cmd} (not sent to the model) — /help lists commands`, "warn");
        }
      }
    },
    [agent, items, push, notice, pickModel, openInEditor, switchAgent, makeClient, exit, ext],
  );

  /**
   * Tab: fill the input with the match the list points at, stepping on to the
   * next one on each further Tab. False when there's nothing to complete to and
   * Tab should insert a space, as it always did. Not memoised: it reads this
   * render's folder and repo root.
   */
  const completeWord = (): boolean => {
    const state = edRef.current;
    const pick = completion.current;
    // A Tab straight after the last one keeps completing the word as it was
    // typed, so the matches stay the ones that word brought up rather than the
    // ones its own completion matches. Typing a character, moving the cursor or
    // sending the line ends the cycle.
    const cycle = pick !== null && state.text.startsWith(pick.text) && state.cursor >= pick.cursor;
    // While cycling, the matches are the ones the word as typed brought up, not
    // the ones its own completion happens to match.
    const typed = cycle ? pick!.typed : completingWord(state.text, state.cursor);
    if (typed === null) return false;
    const { options } = completions(cycle ? pick!.text : state.text, cycle ? pick!.cursor : state.cursor, agent.meta.cwd, root);
    const hits = complete(typed, options);
    // Nothing to complete to — no match, or the word is already a whole name:
    // Tab is left to do what it always did.
    if (hits.length === 0 || hits[0]!.name === typed) return false;
    const at = cycle ? (pick!.index + 1) % hits.length : 0;
    const next = fill(state.text, state.cursor, typed, hits[at]!);
    if (!next) return false;
    completion.current = { typed, text: state.text, cursor: state.cursor, index: at };
    setEd(next);
    return true;
  };

  const submit = useCallback(async () => {
    const typed = edRef.current.text;
    const text = typed.trim();
    if (!text) return;
    history.current.add(typed);
    histPos.current = null;
    setEd(E.empty);
    setHint(null);
    if (text.startsWith("/")) return runSlash(text);
    if (text.startsWith("!")) {
      const shared = !text.startsWith("!!");
      const command = text.slice(shared ? 1 : 2).trim();
      if (!command) return;
      const r = await runBash(command, { cwd: agent.meta.cwd, timeoutS: agent.config.bash_timeout_s, env: agent.commandEnv() });
      push({ kind: "shell", command, output: r.output, shared, exitCode: r.exitCode });
      if (shared) {
        agent.shareContext(`The user ran \`${command}\` (exit ${r.exitCode}):\n<output>\n${lastLines(r.output, 400)}\n</output>`);
        setQueued([...agent.queued]);
      }
      return;
    }
    push({ kind: "user", text, queued: agent.running });
    agent.send(text);
    setQueued([...agent.queued]);
  }, [agent, push, runSlash, setEd]);

  usePaste(
    (text) => {
      setEd((s) => E.insert(s, text.replace(/\r\n?/g, "\n")));
    },
    { isActive: !picker },
  );

  const onKey = (input: string, key: Key) => {
    const ed = edRef.current;
    // Any key but Tab ends the cycle Tab steps through the matches with: the
    // next Tab completes the word afresh, and the list starts at its first.
    if (!key.tab) completion.current = null;
    // History search mode (Ctrl-R).
    if (search) {
      if (key.escape || (key.ctrl && input === "g") || (key.ctrl && input === "c")) return setSearch(null);
      if (key.return) {
        const hit = history.current.items[search.index];
        if (hit !== undefined) setEd(E.fromText(hit));
        return setSearch(null);
      }
      if (key.ctrl && input === "r") {
        const i = history.current.search(search.query, search.index);
        return setSearch({ ...search, index: i === -1 ? search.index : i });
      }
      if (key.backspace || key.delete) {
        const q = search.query.slice(0, -1);
        return setSearch({ query: q, index: history.current.search(q) });
      }
      if (input && !key.ctrl && !key.meta) {
        const q = search.query + input;
        return setSearch({ query: q, index: history.current.search(q) });
      }
      return;
    }

    if (overlay && (key.escape || key.return || input === "q")) return setOverlay(null);

    // Stop / clear / quit.
    if (key.ctrl && input === "c") {
      if (ctrlC.current.press()) {
        agent.stop();
        exit();
        return;
      }
      if (agent.skipMcpWait()) return flashHint("Press Ctrl-C again to quit");
      if (agent.running) agent.stop();
      else if (ed.text) setEd(E.empty);
      return flashHint("Press Ctrl-C again to quit");
    }
    if (key.escape) {
      const now = Date.now();
      if (agent.skipMcpWait()) {
        // the message goes out without the servers still starting
      } else if (agent.running) {
        agent.stop();
      } else if (now - lastEsc.current < 600) {
        setEd(E.empty);
      }
      lastEsc.current = now;
      return;
    }
    if (key.ctrl && input === "d") {
      if (ed.text) return setEd(E.del);
      const now = Date.now();
      if (agent.running && now - lastCtrlD.current > 1500) {
        lastCtrlD.current = now;
        return setHint("Ctrl-D again to stop and quit");
      }
      agent.stop();
      exit();
      return;
    }

    // Submit / newline.
    if (key.return && key.meta) return setEd((s) => E.insert(s, "\n"));
    if (input === "\n" || (key.ctrl && input === "j")) return setEd((s) => E.insert(s, "\n"));
    if (key.return) return void submit();

    // Global shortcuts.
    if (key.ctrl && input === "l") return redraw();
    if (key.ctrl && input === "o") return setShowFull((v) => !v);
    if (key.ctrl && input === "r") return setSearch({ query: "", index: history.current.items.length - 1 });
    if (key.meta && input === "p") return pickModel();
    if (key.ctrl && input === "g") {
      const tmp = path.join(os.tmpdir(), `freehold-input-${process.pid}.md`);
      fs.writeFileSync(tmp, ed.text);
      void openInEditor(tmp).then(() => {
        try {
          setEd(E.fromText(fs.readFileSync(tmp, "utf8").replace(/\n$/, "")));
        } catch {
          // editor wrote nothing
        }
      });
      return;
    }
    if (input === "?" && !ed.text) return setOverlay(SHORTCUTS);

    // History / queued message.
    if (key.upArrow) {
      if (!ed.text && agent.running) {
        const q = agent.unqueue();
        if (q !== null) {
          setQueued([...agent.queued]);
          setItems((xs) => {
            const i = [...xs].reverse().findIndex((x) => x.kind === "user" && x.queued && x.text === q);
            if (i === -1) return xs;
            const idx = xs.length - 1 - i;
            return [...xs.slice(0, idx), { kind: "notice", level: "info", text: `took back: ${q}` }, ...xs.slice(idx + 1)];
          });
          return setEd(E.fromText(q));
        }
      }
      if (!E.onFirstLine(ed)) return setEd((s) => E.vertical(s, -1));
      const h = history.current.items;
      if (h.length === 0) return;
      if (histPos.current === null) {
        draft.current = ed.text;
        histPos.current = h.length;
      }
      histPos.current = Math.max(0, histPos.current - 1);
      return setEd(E.fromText(h[histPos.current]!));
    }
    if (key.downArrow) {
      if (!E.onLastLine(ed)) return setEd((s) => E.vertical(s, 1));
      if (histPos.current === null) return;
      const h = history.current.items;
      histPos.current += 1;
      if (histPos.current >= h.length) {
        histPos.current = null;
        return setEd(E.fromText(draft.current));
      }
      return setEd(E.fromText(h[histPos.current]!));
    }

    // Editing.
    if (key.leftArrow) return setEd(key.meta || key.ctrl ? E.wordLeft : E.left);
    if (key.rightArrow) return setEd(key.meta || key.ctrl ? E.wordRight : E.right);
    if (key.home || (key.ctrl && input === "a")) return setEd(E.home);
    if (key.end || (key.ctrl && input === "e")) return setEd(E.end);
    if (key.ctrl && input === "b") {
      // While a command runs, Ctrl-B moves it to the background; otherwise it is readline's cursor-left.
      const job = agent.background();
      if (job) return flashHint(`moved to the background as job ${job.id} · /jobs`, 3000);
      return setEd(E.left);
    }
    if (key.ctrl && input === "f") return setEd(E.right);
    if (key.ctrl && input === "u") return setEd(E.killLineBack);
    if (key.ctrl && input === "k") return setEd(E.killLineFwd);
    if ((key.ctrl && input === "w") || (key.meta && (key.backspace || key.delete))) return setEd(E.killWordBack);
    if (key.meta && input === "b") return setEd(E.wordLeft);
    if (key.meta && input === "f") return setEd(E.wordRight);
    // Most terminals send DEL (0x7f) for Backspace, which Ink reports as delete.
    if (key.backspace || key.delete) return setEd(E.backspace);
    // Tab completes a slash command; anywhere else it's two spaces, as before.
    if (key.tab) return completeWord() ? undefined : setEd((s) => E.insert(s, "  "));
    if (input && !key.ctrl && !key.meta) {
      setHint(null);
      // Several keys can arrive in one read (a busy TUI, a fast typist, a
      // slow link), and Enter isn't split out of them. Paste comes through
      // usePaste, so a carriage return here is Enter: send what's before it
      // and keep typing what's after it.
      const lines = input.split(/\r\n?/);
      lines.forEach((line, i) => {
        if (i > 0) void submit();
        if (line) setEd((s) => E.insert(s, line));
      });
    }
  };
  useInput(
    (input, key) => {
      // A Ctrl key can arrive in one read with the keys after it: handle each in turn.
      for (const [i, k] of splitCtrlKeys(input, key)) onKey(i, k);
    },
    { isActive: !picker },
  );

  // ---- render -----------------------------------------------------------

  const spin = SPINNER[frame % SPINNER.length];
  const elapsed = turnStart ? formatDuration(Date.now() - turnStart) : "";
  let statusLine: React.ReactNode = null;
  const mcpLine = ext.mcp ? mcpProgress(ext.mcp.status, Date.now()) : null;
  if (status !== "idle" && mcpWait && ext.mcp) {
    const waitingFor = mcpProgress(ext.mcp.pending, Date.now())?.replace(/^MCP \S+ · /, "") ?? "";
    statusLine = (
      <Text wrap="truncate-end">
        <Text color="magenta">{spin} </Text>
        <Text>{`Waiting for MCP servers: ${waitingFor}`}</Text>
        <Text dimColor>{"  · Esc to skip them"}</Text>
      </Text>
    );
  } else if (status !== "idle") {
    const runningTool = status === "running" && tool;
    const label = runningTool
      ? tool.description
      : status === "writing"
          ? "Writing"
          : status === "thinking" && group.length
            ? "Working"
            : "Thinking";
    statusLine = (
      <Text>
        <Text color="magenta">{spin} </Text>
        <Text>{label}</Text>
        <Text dimColor>{`  ${runningTool ? formatDuration(Date.now() - tool.start) : elapsed} · Esc to stop${runningTool && agent.foregroundRunning ? " · Ctrl-B to background" : ""}`}</Text>
      </Text>
    );
  }

  const liveOutput = tool ? `$ ${tool.command}\n${tool.output}` : lastOutput;
  const width = Math.max(20, (columns ?? 80) - 2);
  const prompt = renderEditor(ed, search ? null : ed.cursor);
  // The commands and skills that match what's typed, listed under the input.
  const completing = search || picker ? null : completions(ed.text, ed.cursor, agent.meta.cwd, root);
  const matches = completing?.options ?? [];
  // The list starts at the match Tab would fill in, so it stays on screen as
  // Tab steps through them.
  const at = completing && completion.current ? Math.min(completion.current.index, Math.max(0, matches.length - 1)) : 0;
  const listed = matches.slice(at, at + LISTED);
  const m = meter;
  const ctxPct = m.contextTokens ? ` (${((m.contextTokens / 1_000_000) * 100).toFixed(1)}%)` : "";

  return (
    <Box flexDirection="column">
      <Static key={staticKey} items={items}>
        {(item, i) => (
          <Box key={i} width={width}>
            <ItemView item={item} />
          </Box>
        )}
      </Static>

      {group.length > 0 ? <ToolGroup calls={group} live /> : null}
      {thinking.trim() ? (
        <Box paddingLeft={2} marginTop={1}>
          <Text dimColor italic>
            {lastLines(thinking, 6)}
          </Text>
        </Box>
      ) : null}
      {streaming ? (
        <Box marginTop={1}>
          <Text color="magenta">{"◆ "}</Text>
          <Text>{streaming}</Text>
        </Box>
      ) : null}
      {showFull && liveOutput ? (
        <Box flexDirection="column" borderStyle="single" borderColor="gray" paddingX={1} marginTop={1}>
          <Text dimColor>{"output (Ctrl-O to hide)"}</Text>
          <Text>{lastLines(liveOutput, 30)}</Text>
        </Box>
      ) : null}
      {queued.length > 0 ? <Text dimColor>{`  ${queued.length} message${queued.length === 1 ? "" : "s"} queued for the next step (↑ to take back)`}</Text> : null}

      <Box marginTop={1}>{statusLine}</Box>
      {overlay ? (
        <Box borderStyle="round" borderColor="gray" paddingX={1} flexDirection="column">
          <Text>{overlay}</Text>
          <Text dimColor>Esc to close</Text>
        </Box>
      ) : null}
      {picker ? (
        <Picker {...picker} />
      ) : (
        <Box borderStyle="round" borderColor={agent.running ? "magenta" : "gray"} paddingX={1} flexDirection="column">
          {search ? (
            <Text>
              <Text color="yellow">{`(history search) '${search.query}': `}</Text>
              {history.current.items[search.index] ?? <Text dimColor>no match</Text>}
            </Text>
          ) : (
            prompt
          )}
        </Box>
      )}
      {listed.length > 0 ? (
        <Box flexDirection="column" paddingLeft={2}>
          {listed.map((c, i) => (
            <Text key={c.name}>
              <Text color={i === 0 ? "cyan" : undefined}>{i === 0 ? "❯ " : "  "}</Text>
              {`/${c.name}`}
              {c.skill ? <Text color="magenta">{" skill"}</Text> : null}
              {c.hint ? <Text dimColor>{`  ${c.hint}`}</Text> : null}
            </Text>
          ))}
          {matches.length - at - listed.length > 0 ? <Text dimColor>{`  ${matches.length - at - listed.length} more · Tab to fill in, /help for the rest`}</Text> : null}
        </Box>
      ) : null}
      <Box justifyContent="space-between" width={width}>
        <Text dimColor>
          {`${m.model} · ${m.effort ?? "effort n/a"} · ctx ${formatTokens(m.contextTokens)}${ctxPct} · ${m.costUsd === null ? "cost ?" : `$${m.costUsd.toFixed(3)}`}${jobsRunning ? ` · ${jobsBadge(jobsRunning)}` : ""}`}
        </Text>
        <Text dimColor>{hint ?? "? shortcuts"}</Text>
      </Box>
      {mcpLine && !mcpWait ? (
        <Box width={width}>
          <Text dimColor wrap="truncate-end">
            {mcpLine}
          </Text>
        </Box>
      ) : null}
    </Box>
  );
}

/** Draw the input with an inverse-video cursor. */
function renderEditor(s: E.EditorState, cursor: number | null): React.ReactNode {
  const placeholder = !s.text;
  const text = s.text;
  const lines = text.split("\n");
  let offset = 0;
  return (
    <Box flexDirection="column">
      {lines.map((line, li) => {
        const start = offset;
        offset += line.length + 1;
        const pre = li === 0 ? "› " : "  ";
        if (cursor === null || cursor < start || cursor > start + line.length) {
          return (
            <Text key={li}>
              <Text color="cyan">{pre}</Text>
              {line}
            </Text>
          );
        }
        const c = cursor - start;
        const at = line[c] ?? " ";
        return (
          <Text key={li}>
            <Text color="cyan">{pre}</Text>
            {line.slice(0, c)}
            <Text inverse>{at}</Text>
            {line.slice(c + 1)}
            {placeholder ? <Text dimColor>{"Ask for a change, / for commands, ! to run a shell command"}</Text> : null}
          </Text>
        );
      })}
    </Box>
  );
}
