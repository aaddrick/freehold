// Writes `steps` growing reports as one sub-agent of `parent` (or, with
// child "-", rewrites the parent's own meta), as fast as it can.
import { loadMeta, saveMeta } from "../../src/session.js";
import { reportToParent } from "../../src/subagent.js";

const [parent, child, steps] = process.argv.slice(2) as [string, string, string];
for (let i = 1; i <= Number(steps); i++) {
  const usd = i / 1000;
  if (child === "-") saveMeta({ ...loadMeta(parent)!, costUsd: usd });
  else reportToParent(parent, child, { ownUsd: usd });
}
