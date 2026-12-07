import fs from "node:fs";

/** The running freehold's version, from the package.json next to the build (or the source). */
export const VERSION: string = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
