// NO_COLOR in the TUI, driven in a pseudo-terminal. Skipped without python3.
import { test } from "node:test";
import assert from "node:assert/strict";
import { World, fakeApi, noPty as skip, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder

/** SGR sequences in `raw` that set a color (foreground, background or underline color, or reset one). */
function colorSgrs(raw: string): string[] {
  const found: string[] = [];
  for (const m of raw.matchAll(/\x1b\[([0-9;:]*)m/g)) {
    const ps = m[1]!.split(/[;:]/).map(Number);
    for (let i = 0; i < ps.length; i++) {
      const p = ps[i]!;
      if ((p >= 30 && p <= 49) || (p >= 90 && p <= 97) || (p >= 100 && p <= 107) || p === 58 || p === 59) {
        found.push(JSON.stringify(m[0]));
        break;
      }
    }
  }
  return found;
}

/**
 * Whether `screen` shows `word` as command output. The command line itself
 * (`printf '...word...'`) also contains the word, so lines with `printf` don't count.
 */
const showsOutput = (screen: string, word: string) =>
  screen.split("\n").some((l) => l.includes(word) && !l.includes("printf"));

/** A model that runs a command printing red text, then replies with some Markdown. */
const model = (req: any): Block[] => {
  const last = req.messages.at(-1);
  const afterTool = Array.isArray(last.content) && last.content.some((b: any) => b.type === "tool_result");
  return afterTool
    ? [{ type: "text", text: "All done with `inline code`:\n\n- a bullet\n\n```sh\necho hi\n```" }]
    : [{ type: "tool_use", id: "t1", name: "bash", input: { command: "printf '\\033[31mred-out\\033[0m\\n'", description: "print in red" } }];
};

/** Walk through the TUI: banner, prompt, a tool call, a reply, a shell command, the model picker. Returns everything drawn. */
async function tour(env: Record<string, string>): Promise<string> {
  const api = await fakeApi(model);
  const w = new World();
  const t = w.term([], { env: { ...env, ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));
    await t.submit("go");
    await t.waitFor("the reply", () => t.text().includes("a bullet") && t.frame().includes(PROMPT));
    t.send("\x0f"); // Ctrl-O: the command's full output
    await t.waitFor("the tool output", () => showsOutput(t.frame(), "red-out"));
    t.send("\x0f");
    await t.waitFor("the output to hide", () => !showsOutput(t.frame(), "red-out"));
    await t.submit("!printf '\\033[32mgreen-out\\033[0m\\n'");
    // Wait for the command to have run and the input to be empty again, so the
    // next keys aren't read together with this Enter (that would be a paste).
    await t.waitFor("the shell output", () => showsOutput(t.text(), "green-out") && t.frame().includes(PROMPT));
    await t.submit("/model");
    await t.waitFor("the model picker", () => t.frame().includes("Enter select"));
    t.send("\x1b");
    await t.waitFor("the picker to close", () => !t.frame().includes("Enter select") && t.frame().includes(PROMPT));
    assert.equal(await t.quit(), 0);
    return t.raw;
  } finally {
    await t.kill();
    await api.close();
  }
}

test("no-color: with NO_COLOR=1 the TUI draws no color anywhere, but keeps the inverse cursor", { skip, timeout: 90_000 }, async () => {
  const raw = await tour({ NO_COLOR: "1" });
  assert.deepEqual(colorSgrs(raw), [], "no SGR color sequences should be drawn with NO_COLOR=1");
  assert.match(raw, /\x1b\[(?:[0-9;]*;)?7(?:;[0-9;]*)?m/, "the cursor should still be drawn in inverse video");
});

for (const [why, env] of [["unset", {}], ["empty", { NO_COLOR: "" }]] as const) {
  test(`no-color: with NO_COLOR ${why} the TUI draws in color`, { skip, timeout: 90_000 }, async () => {
    const raw = await tour(env);
    assert.ok(colorSgrs(raw).length > 0, "the TUI should draw in color");
  });
}
