// Dev-only: run the TUI against a scripted fake model (no API calls).
import React from "react";
import { render } from "ink";
import { Agent } from "../src/agent.js";
import { DEFAULT_CONFIG } from "../src/config.js";
import { createSession } from "../src/session.js";
import { App } from "../src/ui/App.js";
import { bash, fakeClient, text } from "./helpers.js";

const make = () =>
  fakeClient([
    () => ({ content: [text("Let me look around."), bash("t1", "ls -1 | head -3", "List files"), bash("t2", "cat nope.txt", "Read nope.txt")] }),
    () => ({ content: [text("## Result\n\nFound **3 files**. The `nope.txt` read failed:\n\n- one\n- two\n\n```ts\nconst x = 1;\n```")], delayMs: 300 }),
  ]).client;
const meta = createSession(process.cwd(), DEFAULT_CONFIG.model);
const agent = new Agent(meta, { ...DEFAULT_CONFIG }, make());
const app = render(<App initial={agent} resumed={false} makeClient={make} />, { exitOnCtrlC: false });
await app.waitUntilExit();
process.exit(0);
