// The npm package: pack a fresh checkout the way a release would, then install
// it the way a user would and run it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { World } from "./harness/index.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
// The runner's npm cache, so installing doesn't download everything again.
const cache = execFileSync(npm, ["config", "get", "cache"], { encoding: "utf8" }).trim();

/** npm with a user's environment: none of the npm_* settings `npm run` passes down. */
function runNpm(w: World, args: string[], cwd: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(w.env({ npm_config_cache: cache })).filter(([k]) => !/^npm_(?!config_cache$)/i.test(k)));
  return new Promise((resolve, reject) =>
    execFile(npm, args, { cwd, env, maxBuffer: 64 * 1024 * 1024, timeout: 240_000 }, (err, stdout, stderr) =>
      err ? reject(new Error(`npm ${args.join(" ")} failed\n${stdout}\n${stderr}`)) : resolve(stdout),
    ),
  );
}

type Packed = { w: World; tarball: string; files: string[]; pkg: any };
let packed: Promise<Packed> | undefined;

/** Copy the checkout without any build output, pack it, and read the tarball. */
function pack(): Promise<Packed> {
  return (packed ??= (async () => {
    const w = new World();
    const checkout = path.join(w.freeholdHome, "checkout");
    const tracked = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" }).split("\0").filter(Boolean);
    for (const f of tracked) {
      if (!fs.existsSync(path.join(root, f))) continue; // deleted but not yet committed
      fs.mkdirSync(path.dirname(path.join(checkout, f)), { recursive: true });
      fs.copyFileSync(path.join(root, f), path.join(checkout, f));
    }
    assert.ok(!fs.existsSync(path.join(checkout, "dist")), "the copy has no build output");
    fs.symlinkSync(path.join(root, "node_modules"), path.join(checkout, "node_modules"), "dir");
    const out = path.join(w.freeholdHome, "out");
    fs.mkdirSync(out);
    await runNpm(w, ["pack", "--pack-destination", out], checkout);
    const [name] = fs.readdirSync(out).filter((f) => f.endsWith(".tgz"));
    assert.ok(name, "npm pack wrote a tarball");
    const tarball = path.join(out, name);
    const files = execFileSync("tar", ["-tzf", tarball], { encoding: "utf8" }).split("\n").filter((f) => f && !f.endsWith("/")).map((f) => f.replace(/^package\//, ""));
    const pkg = JSON.parse(execFileSync("tar", ["-xzOf", tarball, "package/package.json"], { encoding: "utf8" }));
    return { w, tarball, files, pkg };
  })());
}

test("npm-package: packing a fresh checkout builds the CLI and holds only what it needs to run", { timeout: 300_000 }, async () => {
  const { files } = await pack();
  for (const f of ["package.json", "README.md", "LICENSE", "dist/cli.js"]) assert.ok(files.includes(f), `the package holds ${f}\n${files.join("\n")}`);
  const extra = files.filter((f) => !["package.json", "README.md", "LICENSE"].includes(f) && !f.startsWith("dist/"));
  assert.deepEqual(extra, [], "nothing but the built CLI, package.json, README and LICENSE");
});

test("npm-package: package.json names the public package and links to the repo", { timeout: 300_000 }, async () => {
  const { pkg } = await pack();
  assert.equal(pkg.name, "@aaddrick/freehold");
  assert.equal(pkg.publishConfig?.access, "public");
  assert.equal(pkg.bin?.freehold, "dist/cli.js");
  const repo = typeof pkg.repository === "string" ? pkg.repository : pkg.repository?.url;
  assert.match(repo ?? "", /github\.com[/:]aaddrick\/freehold(\.git)?$/);
  assert.match(pkg.bugs?.url ?? pkg.bugs ?? "", /github\.com\/aaddrick\/freehold\/issues/);
  assert.match(pkg.homepage ?? "", /github\.com\/aaddrick\/freehold/);
  assert.equal(pkg.engines?.node, ">=22");
});

test("npm-package: npm install -g gives a freehold command that runs", { timeout: 300_000 }, async () => {
  const { w, tarball } = await pack();
  const prefix = path.join(w.freeholdHome, "global");
  await runNpm(w, ["install", "-g", "--prefix", prefix, "--prefer-offline", "--no-audit", "--no-fund", tarball], w.cwd);
  const bin = process.platform === "win32" ? path.join(prefix, "freehold.cmd") : path.join(prefix, "bin", "freehold");
  const r = await new Promise<{ code: number; stdout: string; stderr: string }>((resolve) =>
    execFile(bin, ["--help"], { cwd: w.cwd, env: w.env(), timeout: 60_000 }, (err: any, stdout, stderr) => resolve({ code: err ? (err.code ?? 1) : 0, stdout, stderr })),
  );
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Usage/);
});
