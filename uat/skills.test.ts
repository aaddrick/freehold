// Skills: folders with a SKILL.md, offered to the model in its first message
// and run directly as /NAME in a session.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { World, fakeApi, noPty, sleep, type Block } from "./harness/index.js";

const PROMPT = "Ask for a change"; // the input placeholder
const text = (t: string): Block[] => [{ type: "text", text: t }];
/** All the text the model was sent in a request. */
const sentText = (req: any) => JSON.stringify(req.messages);
/** The text of a request's first message. */
const firstMessage = (req: any): string => {
  const c = req.messages[0].content;
  return typeof c === "string" ? c : c.map((b: any) => b.text ?? "").join("\n");
};

/** Write `<dir>/<folder>/SKILL.md` with front matter. */
function skill(w: World, dir: string, folder: string, description: string, body = "Do the thing.", name = folder): string {
  return w.write(path.join(dir, folder, "SKILL.md"), `---\nname: ${name}\ndescription: ${description}\n---\n${body}\n`);
}

/** The skill lines `- name: description (path)` in a first message, by name. */
function offered(first: string): Map<string, { description: string; path: string }> {
  const out = new Map<string, { description: string; path: string }>();
  for (const m of first.matchAll(/^- (\S+): (.*) \((\/.*SKILL\.md)\)$/gm)) out.set(m[1]!, { description: m[2]!, path: m[3]! });
  return out;
}

const samePath = (a: string, b: string) => fs.realpathSync(a) === fs.realpathSync(b);

test("skills-offered: skills from ~ and from the repo root down to the current folder are in the first message; later folders win", { timeout: 60_000 }, async () => {
  const api = await fakeApi(() => text("ok"));
  const w = new World();
  try {
    execFileSync("git", ["init", "-q"], { cwd: w.cwd });
    const sub = path.join(w.cwd, "pkg", "app");
    fs.mkdirSync(sub, { recursive: true });
    const homeClaude = path.join(w.home, ".claude", "skills");
    const homeFreehold = path.join(w.freeholdHome, "skills");
    const where: [string, string, string][] = [
      ["home-claude", homeClaude, "from ~/.claude"],
      ["home-freehold", homeFreehold, "from ~/.freehold"],
      ["root-claude", path.join(w.cwd, ".claude", "skills"), "from the repo root .claude"],
      ["root-freehold", path.join(w.cwd, ".freehold", "skills"), "from the repo root .freehold"],
      ["mid-claude", path.join(w.cwd, "pkg", ".claude", "skills"), "from a folder in between"],
      ["here-freehold", path.join(sub, ".freehold", "skills"), "from the current folder"],
    ];
    const files = where.map(([name, dir, description]) => ({ name, description, file: skill(w, dir, name, description) }));
    // Name clashes: the later folder wins.
    skill(w, homeClaude, "clash-a", "clash-a from ~/.claude");
    const clashA = skill(w, path.join(sub, ".claude", "skills"), "clash-a", "clash-a from the current folder");
    skill(w, homeFreehold, "clash-b", "clash-b from ~/.freehold");
    skill(w, path.join(w.cwd, ".claude", "skills"), "clash-b", "clash-b from the repo root .claude");
    const clashB = skill(w, path.join(w.cwd, "pkg", ".freehold", "skills"), "clash-b", "clash-b from pkg .freehold");
    // Above the repo root: not read.
    skill(w, path.join(path.dirname(w.cwd), ".claude", "skills"), "above-root", "from above the repo root");

    const r = await w.run(["-p", "-C", sub, "hello"], { env: { ANTHROPIC_BASE_URL: api.url } });
    assert.equal(r.code, 0, r.stderr);
    const first = firstMessage(api.requests[0]);
    const skills = offered(first);
    for (const { name, description, file } of files) {
      const s = skills.get(name);
      assert.ok(s, `${name} is offered:\n${first}`);
      assert.equal(s.description, description);
      assert.ok(samePath(s.path, file), `${name}'s path ${s.path} is ${file}`);
    }
    assert.equal(skills.get("clash-a")?.description, "clash-a from the current folder");
    assert.ok(samePath(skills.get("clash-a")!.path, clashA));
    assert.equal(skills.get("clash-b")?.description, "clash-b from pkg .freehold");
    assert.ok(samePath(skills.get("clash-b")!.path, clashB));
    assert.equal([...first.matchAll(/^- clash-[ab]:/gm)].length, 2, "each clashing name is offered once");
    assert.ok(!skills.has("above-root"), `a skill above the repo root isn't offered:\n${first}`);
  } finally {
    await api.close();
  }
});

test("skill-command: /NAME args sends the skill with $ARGUMENTS and ${SKILL_DIR} filled in; /skills lists them; built-ins win", { skip: noPty, timeout: 90_000 }, async () => {
  const api = await fakeApi((req) => (sentText(req).includes("Greet them") ? text("greeted as asked") : text("plain reply")));
  const w = new World();
  const greet = skill(w, ".freehold/skills", "greet", "Greets someone warmly", "Greet them: $ARGUMENTS. Read ${SKILL_DIR}/names.txt first.");
  skill(w, ".freehold/skills", "rename", "A skill shadowed by a built-in", "SHADOWED SKILL BODY");
  const t = w.term([], { env: { ANTHROPIC_BASE_URL: api.url } });
  try {
    await t.waitFor("the prompt", () => t.frame().includes(PROMPT));

    let mark = t.raw.length;
    await t.submit("/skills");
    await t.waitFor("the skill list", () => /\/greet\s+Greets someone warmly/.test(t.text(mark)) && /\/rename\s+A skill shadowed by a built-in/.test(t.text(mark)));

    mark = t.raw.length;
    await t.submit("/rename my new title");
    await t.waitFor("the built-in /rename", () => t.text(mark).includes("renamed: my new title"));
    await sleep(500);
    assert.equal(api.requests.length, 0, "the built-in ran; nothing went to the model");

    mark = t.raw.length;
    await t.submit("/greet the whole team");
    await t.waitFor("the reply", () => t.text(mark).includes("greeted as asked"));
    assert.equal(api.requests.length, 1);
    const sent = sentText(api.requests[0]);
    const dir = path.dirname(greet);
    assert.ok(sent.includes(`Greet them: the whole team. Read ${dir}/names.txt first.`), `the skill's instructions with the args and its folder:\n${sent}`);
    assert.ok(!sent.includes("$ARGUMENTS") && !sent.includes("${SKILL_DIR}"), "no placeholders left");
    assert.ok(!sent.includes("SHADOWED SKILL BODY"), "the shadowed skill never ran");

    assert.equal(await t.quit(), 0);
  } finally {
    await t.kill();
    await api.close();
  }
});
